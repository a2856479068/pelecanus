"""Automatic failure stops use temporary databases and fake requests, never quota."""
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from server import Monitor, CodexAccountError
from worker_wait import wait_for_worker


class FailurePauseTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.calls = []
        self.result = ValueError('fixture request failed')
        self.monitor = Monitor(self.folder.name, model_call=self.model)
        self.monitor.save(dict(protocol='chat',base_url='https://example.com/v1',api_key='fixture',model='A',interval_seconds=3))
        self.group = self.monitor.settings()['active_group_id']

    def model(self, config, prompt):
        self.calls.append(config['model'])
        if isinstance(self.result, Exception):
            raise self.result
        # Request success without SVG is still success and must reset the streak.
        return 'fixture response', {}, config['model']

    def wait_worker(self):
        wait_for_worker(self.monitor, timeout=5)

    def schedule(self):
        next_run = self.monitor.settings()['next_run']
        run_id = self.monitor.schedule_once(now=next_run if next_run is not None else time.time() + 10000)
        self.wait_worker()
        return run_id

    def assert_paused(self):
        settings = self.monitor.settings()
        self.assertFalse(settings['enabled'])
        self.assertIsNone(settings['next_run'])
        self.assertEqual(settings['consecutive_failures'], 2)
        self.assertIn('连续请求失败 2 次', settings['pause_reason'])
        self.assertFalse(self.monitor.scheduled_queue)
        state = self.monitor.state()
        self.assertEqual(state['settings']['pause_reason'], settings['pause_reason'])
        self.assertFalse(state['running'])
        self.assertEqual(state['queued_runs'], 0)
        before = len(self.calls)
        self.assertIsNone(self.schedule())
        self.assertEqual(len(self.calls), before)

    def test_two_failed_requests_stop_even_across_single_member_rounds(self):
        self.monitor.start_testing()
        self.assertIsNotNone(self.schedule())
        self.assertTrue(self.monitor.settings()['enabled'])
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 1)
        self.assertIsNotNone(self.monitor.settings()['next_run'])
        self.result = TimeoutError('fixture timeout')
        self.assertIsNotNone(self.schedule())
        self.assert_paused()
        self.assertEqual(self.calls, ['A','A'])
        self.assertEqual([r['status'] for r in self.monitor.runs()], ['error','error'])
        self.assertEqual(self.monitor.stats()['failed'], 2)

    def test_failures_across_models_clear_remaining_repeat_queue(self):
        self.monitor.save_group(dict(name='mixed', pairs=[dict(model='A',effort='low'),
            dict(model='B',effort='low',repeat_count=3)]), self.group)
        with self.monitor.db() as db:
            db.execute("UPDATE nodes SET protocol='chat',api_key='fixture',base_url='https://example.com/v1' WHERE group_id=?", (self.group,))
        self.monitor.start_testing(); self.schedule()
        self.assertEqual(len(self.monitor.scheduled_queue), 3)
        self.schedule()
        self.assertEqual(self.calls, ['A','B'])
        self.assert_paused()

    def test_success_resets_streak_but_saving_or_idempotent_start_does_not(self):
        self.monitor.start_testing(); self.schedule()
        self.result = None
        self.schedule()
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 0)
        self.result = ValueError('fixture failed again')
        self.schedule()
        self.assertTrue(self.monitor.settings()['enabled'])
        self.monitor.save({'task_prompt':'edited prompt','consecutive_failures':0})
        self.monitor.start_testing()  # Duplicate start while enabled is not a new loop.
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 1)
        self.schedule()
        self.assert_paused()
        self.assertEqual(len(self.calls), 4)

    def test_retry_attempts_count_once_and_recovery_counts_as_success(self):
        self.monitor.save({'retry_count':1})
        self.monitor.start_testing()
        self.result = TimeoutError('retryable fixture error')
        self.schedule()
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 1)
        attempt = 0
        def recover(config, prompt):
            nonlocal attempt
            attempt += 1
            if attempt == 1: raise TimeoutError('transient failure')
            return 'fixture response', {}, 'A'
        self.monitor.model_call = recover
        self.schedule()
        self.assertEqual(attempt, 2)
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 0)
        self.assertTrue(self.monitor.settings()['enabled'])
        self.monitor.model_call = self.model
        self.schedule(); self.schedule()
        self.assert_paused()
        self.assertEqual(len(self.monitor.runs()), 4)

    def test_cancelled_request_neither_increments_nor_clears_streak(self):
        self.monitor.start_testing(); self.schedule()
        entered = threading.Event()
        release = threading.Event()
        def slow(config, prompt):
            entered.set(); release.wait(4)
            raise TimeoutError('late failure after cancellation')
        self.monitor.model_call = slow
        run_id = self.monitor.schedule_once(now=self.monitor.settings()['next_run'])
        try:
            self.assertTrue(entered.wait(2))
            self.monitor.stop_run(run_id)
        finally:
            release.set(); self.wait_worker()
        self.assertTrue(self.monitor.settings()['enabled'])
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 1)
        self.assertEqual(self.monitor.runs()[0]['status'], 'cancelled')
        self.monitor.model_call = self.model
        self.schedule()
        self.assert_paused()
        self.assertEqual(self.monitor.stats()['failed'], 2)

    def test_deleting_first_failure_does_not_erase_streak(self):
        self.monitor.start_testing()
        run_id = self.schedule()
        self.monitor.delete_runs([run_id])
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 1)
        self.schedule()
        self.assert_paused()
        self.assertEqual(len(self.monitor.runs()), 1)

    def test_manual_resume_resets_and_repeated_failures_stop_again(self):
        self.monitor.start_testing(); self.schedule(); self.schedule()
        self.assert_paused()
        self.monitor.start_testing()
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 0)
        self.assertEqual(self.monitor.settings()['pause_reason'], '')
        self.schedule()
        self.assertTrue(self.monitor.settings()['enabled'])
        self.schedule()
        self.assert_paused()
        self.assertEqual(len(self.calls), 4)
        # Compatibility path for older clients which explicitly enable scheduling.
        self.monitor.save({'enabled':True})
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 0)
        self.assertEqual(self.monitor.settings()['pause_reason'], '')

    def test_group_switch_and_restart_begin_with_clean_streak_and_remain_paused(self):
        self.monitor.start_testing(); self.schedule()
        self.monitor.stop_testing()
        self.monitor.select_group(self.group)
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 0)
        self.assertFalse(self.monitor.settings()['enabled'])
        self.monitor.start_testing(); self.schedule(); self.schedule()
        restarted = Monitor(self.folder.name, model_call=self.model)
        self.assertEqual(restarted.settings()['consecutive_failures'], 0)
        self.assertFalse(restarted.settings()['enabled'])
        self.assertIsNone(restarted.settings()['next_run'])
        self.assertEqual(len(restarted.runs()), 3)

    def test_manual_and_guest_requests_do_not_contaminate_loop_count(self):
        self.monitor.run_once(); self.wait_worker()
        self.monitor.run_once(); self.wait_worker()
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 0)
        self.monitor.start_testing(); self.schedule()
        self.monitor.save({'guest_enabled':True})
        for result in (ValueError('guest failed'), None):
            self.result = result
            config, published = self.monitor.prepare_guest(dict(protocol='chat',base_url='https://example.com/v1',api_key='fixture',model='guest'))
            self.monitor.execute_guest(config, published)
            self.assertEqual(self.monitor.settings()['consecutive_failures'], 1)
        self.result = ValueError('loop failed')
        self.schedule()
        self.assert_paused()

    def test_account_failure_still_pauses_on_first_request(self):
        self.result = CodexAccountError('fixture account expired')
        self.monitor.start_testing(); self.schedule()
        self.assertFalse(self.monitor.settings()['enabled'])
        self.assertIn('账号', self.monitor.settings()['pause_reason'])
        self.assertIsNone(self.monitor.settings()['next_run'])
        self.assertFalse(self.monitor.scheduled_queue)

    def test_terminal_outcome_is_counted_only_once(self):
        self.monitor.start_testing()
        run_id = self.schedule()
        self.monitor.execute(run_id, self.monitor.settings(), 'fixture')
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 1)
        self.assertTrue(self.monitor.settings()['enabled'])

    def test_old_settings_without_counter_default_to_zero(self):
        with self.monitor.db() as db:
            config = json.loads(db.execute('SELECT value FROM settings WHERE id=1').fetchone()[0])
            config.pop('consecutive_failures')
            db.execute('UPDATE settings SET value=? WHERE id=1', (json.dumps(config),))
        restarted = Monitor(self.folder.name, model_call=self.model)
        self.assertEqual(restarted.settings()['consecutive_failures'], 0)
        self.assertFalse(restarted.settings()['enabled'])


if __name__ == '__main__':
    unittest.main()
