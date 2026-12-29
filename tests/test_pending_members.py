"""Simulated Codex rounds with real SQLite transactions, without external calls."""
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from server import Monitor
from worker_wait import wait_for_worker


def pair(model, effort='ultra', count=1):
    return dict(model=model, effort=effort, repeat_count=count)


class PendingMemberTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.entered, self.release = threading.Event(), threading.Event()
        self.calls = []
        def model(config, prompt):
            self.calls.append((config['model'], config['effort']))
            self.entered.set()
            self.release.wait(5)
            return '<svg/>', {}, config['model']
        self.monitor = Monitor(folder.name, model_call=model)
        self.addCleanup(wait_for_worker, self.monitor)
        self.addCleanup(self.release.set)
        with self.monitor.db() as db:
            db.execute('UPDATE codex_sync SET account=?',
                       (json.dumps(dict(logged_in=True, account_fingerprint='acct-aaaaaaaaaaaa')),))
        self.group_id = self.monitor.settings()['active_group_id']
        self.a = pair('gpt-6.3-astra', count=2)
        self.b = pair('gpt-6.2-astra')
        self.c = pair('gpt-6.2-sol', 'high', 3)
        self.original = self.save([self.a, self.b])

    def save(self, pairs, **overrides):
        return self.monitor.save_group(dict(dict(name='scheduled', pairs=pairs, interval_seconds=7),
                                            **overrides), self.group_id)

    def start(self):
        self.monitor.start_testing()
        run_id = self.monitor.schedule_once()
        self.assertTrue(self.entered.wait(2))
        return run_id

    def next(self):
        when = self.monitor.settings()['next_run']
        self.assertIsNone(self.monitor.schedule_once(when - .01))
        self.assertIsNotNone(self.monitor.schedule_once(when))
        wait_for_worker(self.monitor)

    def test_running_snapshot_and_repeats_survive_multiple_saves_and_wrap(self):
        m = self.monitor
        run = self.start()
        first_id = self.original['members'][0]['id']
        cancel = m.run_cancellations[run]
        before = m.runs()[0]
        self.assertEqual(m.state()['group_edit']['locked_ids'], [first_id])
        self.save([self.a, self.c, self.b])
        saved = self.save([self.a, pair('gpt-6.2-sol', 'high', 2)])
        self.assertEqual(saved['members'][0]['id'], first_id)
        for bad in ([self.c], [self.b, self.a], [pair('gpt-6.3-astra'), self.b],
                    [self.a, self.a, self.b], [pair('gpt-6.3-astra', 'high', 2), self.c]):
            with self.assertRaises(ValueError):
                self.save(bad)
        for options in (dict(interval_seconds=3), dict(enabled=False), dict(name='other'),
                        dict(revision=self.original['revision'])):
            with self.assertRaises(ValueError):
                self.save([self.a, self.b], **options)
        with self.assertRaises(ValueError):
            m.save({'effort':'low'})
        with self.assertRaises(ValueError):
            m.copy_node(first_id)
        self.assertEqual(m.groups()[0], saved)
        self.assertFalse(cancel.is_set())
        self.assertEqual(m.runs()[0], before)
        state = m.state()
        self.assertEqual(state['running'], run)
        self.assertEqual(state['queued_nodes'], ['gpt-6.3-astra · ultra ×1', 'gpt-6.2-sol · high ×2'])
        self.assertIsNone(state['settings']['next_run'])
        self.release.set()
        wait_for_worker(m)
        self.assertEqual(m.runs()[0]['status'], 'success')
        self.assertAlmostEqual(m.settings()['next_run'], m.runs()[0]['finished'] + 7)
        for _ in range(4):
            self.next()
        a, c = ('gpt-6.3-astra','ultra'), ('gpt-6.2-sol','high')
        self.assertEqual(self.calls, [a,a,c,c,a])
        self.assertEqual(m.state()['group_edit']['locked_ids'], [first_id])

    def test_interval_edits_do_not_replay_completed_rows_or_change_deadline(self):
        m = self.monitor
        self.release.set()
        self.start()
        wait_for_worker(m)
        self.next()
        due = m.settings()['next_run']
        self.save([self.a, self.c, self.b])
        self.assertEqual(m.settings()['next_run'], due)
        self.assertEqual(m.state()['queued_nodes'], ['gpt-6.2-sol · high ×3', 'gpt-6.2-astra · ultra ×1'])
        self.next()
        with self.assertRaises(ValueError):
            self.save([self.a, self.b])
        self.save([self.a, self.c])
        self.assertEqual(m.state()['queued_nodes'], ['gpt-6.2-sol · high ×2'])
        m.stop_testing()
        self.assertIsNone(m.state()['group_edit'])
        self.assertFalse(m.scheduled_queue)
        self.save([self.b])
        m.start_testing()
        m.schedule_once()
        wait_for_worker(m)
        self.assertEqual(self.calls[-1], ('gpt-6.2-astra','ultra'))

    def test_preparing_head_is_protected_and_only_consumed_once(self):
        m = self.monitor
        m.start_testing()
        started, proceed = threading.Event(), threading.Event()
        original = m.codex_snapshot
        def snapshot():
            started.set()
            proceed.wait(4)
            return original()
        with patch.object(m, 'codex_snapshot', side_effect=snapshot):
            worker = threading.Thread(target=m.schedule_once)
            worker.start()
            try:
                self.assertTrue(started.wait(2))
                self.save([self.a, self.c])
                with self.assertRaises(ValueError):
                    self.save([self.b, self.c])
                self.assertEqual(len(m.scheduled_queue), 5)
            finally:
                proceed.set()
                worker.join(3)
        self.assertTrue(self.entered.wait(2))
        self.assertEqual(m.state()['queued_runs'], 4)
        m.stop_testing()
        with self.assertRaisesRegex(ValueError, '停止'):
            self.save([self.a, self.b])
        self.assertFalse(m.scheduled_queue)

    def test_manual_save_never_starts_loop_and_rollback_does_not_touch_queue(self):
        m = self.monitor
        m.run_once()
        self.assertTrue(self.entered.wait(2))
        self.save([self.a, self.c])
        self.assertFalse(m.settings()['enabled'])
        self.assertFalse(m.scheduled_queue)
        self.release.set()
        wait_for_worker(m)
        self.start()
        wait_for_worker(m)
        saved, queue = m.groups(), list(m.scheduled_queue)
        with patch('group_schedule.Round.remaining', side_effect=RuntimeError('injected')):
            with self.assertRaises(RuntimeError):
                self.save([self.a, self.b])
        self.assertEqual(m.groups(), saved)
        self.assertEqual(m.scheduled_queue, queue)

    def test_change_after_scheduler_picks_head_does_not_skip_or_delay_replacement(self):
        m = self.monitor
        self.release.set()
        self.start()
        wait_for_worker(m)
        self.next()
        due = m.settings()['next_run']
        start_run = m.start_run
        def replace(*args, **kwargs):
            self.save([self.a, self.c, self.b])
            return start_run(*args, **kwargs)
        with patch.object(m, 'start_run', side_effect=replace):
            self.assertIsNone(m.schedule_once(due))
        self.assertEqual(m.settings()['next_run'], due)
        self.next()
        self.assertEqual(self.calls[-1], ('gpt-6.2-sol','high'))
        self.assertEqual(len(self.calls), 3)
