"""Group migration, timing and concurrency use temporary DBs and fake models only."""
from http.cookiejar import CookieJar
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib import error, request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from server import Monitor, Handler, ThreadingHTTPServer, CodexAccountError
from worker_wait import wait_for_worker

HTML = '<!doctype html><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle r="20"/></svg>'
ACCOUNT = dict(logged_in=True, account_fingerprint='acct-aaaaaaaaaaaa', account_label='fixture')


class GroupScheduleTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.calls = []
        self.monitor = Monitor(self.folder.name, model_call=self.fake_model)
        self.monitor.save(dict(protocol='chat', api_key='fixture', base_url='https://example.com/v1', model='first'))
        self.first = self.monitor.settings()['active_group_id']

    def fake_model(self, config, prompt):
        self.calls.append((config['group_id'], config['model']))
        return HTML, {}, config['model']

    def group(self, name, interval, models=('second',), codex=False):
        group = self.monitor.save_group(dict(name=name, interval_seconds=interval,
            pairs=[dict(model=model, effort='low') for model in models]))
        if not codex:
            with self.monitor.db() as db:
                db.execute("UPDATE nodes SET protocol='chat',api_key='fixture',base_url='https://example.com/v1' WHERE group_id=?", (group['id'],))
        return group['id']

    def wait_worker(self):
        wait_for_worker(self.monitor)

    def test_only_selected_group_runs_with_its_interval_and_wraps(self):
        self.monitor.save({'interval_seconds':7})
        second = self.group('two', 19, ('second', 'third'))
        with patch('server.time.time', return_value=1000) as clock:
            self.monitor.start_testing()
            self.monitor.schedule_once(); self.wait_worker()
            self.assertEqual(self.calls, [(self.first, 'first')])
            self.assertEqual(self.monitor.settings()['next_run'], 1007)
            self.assertIsNone(self.monitor.schedule_once(1006.9))
            self.monitor.stop_testing()
            switched = self.monitor.select_group(second)
            self.assertFalse(switched['enabled'])
            self.assertEqual(switched['interval_seconds'], 19)
            self.assertIsNone(switched['next_run'])
            self.monitor.start_testing()
            for when, model in [(1000, 'second'), (1019, 'third'), (1038, 'second')]:
                clock.return_value = when
                self.monitor.schedule_once(); self.wait_worker()
                self.assertEqual(self.calls[-1], (second, model))
                self.assertEqual(self.monitor.settings()['next_run'], when + 19)
                self.assertIsNone(self.monitor.schedule_once(when + 18.9))
        self.assertEqual([g['interval_seconds'] for g in self.monitor.groups()], [7, 19])

    def test_single_member_and_manual_once_share_group_provenance(self):
        second = self.group('one model', 5)
        self.monitor.save_group(dict(name='one model', pairs=[dict(model='second', effort='low', repeat_count=4)]), second)
        self.monitor.select_group(second)
        self.monitor.run_once(); self.wait_worker()
        record = self.monitor.runs()[0]
        self.assertEqual((record['group_id'], record['group_name']), (second, 'one model'))
        self.assertEqual(self.calls, [(second, 'second')])
        self.assertFalse(self.monitor.settings()['enabled'])
        self.assertIsNone(self.monitor.schedule_once(time.time() + 50000))

    def test_member_counts_repeat_in_order_with_completion_intervals_and_failures(self):
        second = self.group('repeat', 7, ('A', 'B'))
        self.monitor.save_group(dict(name='repeat', pairs=[dict(model='A',effort='low',repeat_count=2),
                                                         dict(model='B',effort='low',repeat_count=3)]), second)
        self.monitor.select_group(second)
        calls = []
        def model(config, prompt):
            calls.append(config['model'])
            clock.return_value += 10  # Interval must begin at completion, not submission.
            if len(calls) == 2: raise ValueError('fixture failure')
            return HTML, {}, config['model']
        self.monitor.model_call = model
        with patch('server.time.time', return_value=1000) as clock:
            self.monitor.start_testing()
            for index, expected in enumerate(['A','A','B','B','B','A']):
                when = 1000 + index * 17
                clock.return_value = when
                self.monitor.schedule_once(); self.wait_worker()
                self.assertEqual(calls[-1], expected)
                self.assertEqual(self.monitor.settings()['next_run'], when + 17)
                self.assertIsNone(self.monitor.schedule_once(when + 16.99))
                if index == 0:
                    snapshot = self.monitor.state()
                    self.assertEqual(snapshot['queued_runs'], 4)
                    self.assertEqual(snapshot['queued_nodes'], ['A · low ×1', 'B · low ×3'])
            self.assertEqual([r['status'] for r in reversed(self.monitor.runs())],
                             ['success','error','success','success','success','success'])

    def test_pause_and_switch_clear_all_remaining_repeats(self):
        second = self.group('repeat', 5, ('A', 'B'))
        self.monitor.save_group(dict(name='repeat', pairs=[dict(model='A',effort='low',repeat_count=3),
                                                         dict(model='B',effort='low',repeat_count=2)]), second)
        self.monitor.select_group(second)
        self.monitor.start_testing(); self.monitor.schedule_once(); self.wait_worker()
        self.assertEqual(len(self.monitor.scheduled_queue), 4)
        self.monitor.stop_testing()
        self.assertFalse(self.monitor.scheduled_queue)
        self.assertEqual(self.monitor.state()['queued_runs'], 0)
        self.monitor.select_group(self.first)
        self.monitor.start_testing(); self.monitor.schedule_once(); self.wait_worker()
        self.assertEqual(self.calls, [(second,'A'), (self.first,'first')])
        self.monitor.stop_testing(); self.monitor.select_group(second)
        self.monitor.start_testing(); self.monitor.schedule_once(); self.wait_worker()
        self.assertEqual(self.calls[-1], (second,'A'))
        self.assertEqual(len(self.monitor.scheduled_queue), 4)

    def test_repeat_counts_persist_per_group_and_omitting_field_preserves_saved_count(self):
        second = self.group('repeat', 5)
        third = self.group('other', 8)
        self.monitor.save_group(dict(name='repeat',pairs=[dict(model='second',effort='low',repeat_count=6)]), second)
        self.monitor.save_group(dict(name='renamed',pairs=[dict(model='second',effort='low')]), second)
        restarted = Monitor(self.folder.name)
        counts = {g['id']:g['members'][0]['repeat_count'] for g in restarted.groups()}
        self.assertEqual(counts, {self.first:1, second:6, third:1})

    def test_repeat_counts_migrate_to_one_without_changing_settings_or_history(self):
        second = self.group('repeat', 11, ('A','B'))
        self.monitor.run_once(); self.wait_worker()
        before = self.monitor.runs()
        with self.monitor.db() as db:
            db.execute('ALTER TABLE nodes DROP COLUMN repeat_count')
        restarted = Monitor(self.folder.name)
        self.assertTrue(all(m['repeat_count']==1 for g in restarted.groups() for m in g['members']))
        self.assertEqual(restarted.runs(), before)
        self.assertEqual(restarted.settings()['active_group_id'], self.first)
        self.assertEqual(next(g for g in restarted.groups() if g['id']==second)['interval_seconds'], 11)
        self.assertEqual(Monitor(self.folder.name).groups(), restarted.groups())

    def test_invalid_or_conflicting_repeat_counts_do_not_partially_update_group(self):
        before = self.monitor.groups()
        for count in (0, -1, 1001, 1.5, True, None, '2'):
            with self.assertRaisesRegex(ValueError, '循环次数'):
                self.monitor.save_group(dict(name='changed',interval_seconds=12,
                    pairs=[dict(model='first',effort='low',repeat_count=count)]), self.first)
            self.assertEqual(self.monitor.groups(), before)
        with self.assertRaisesRegex(ValueError, '不一致'):
            self.monitor.save_group(dict(name='conflict',pairs=[dict(model='A',effort='low',repeat_count=2),
                                                              dict(model='A',effort='low',repeat_count=3)]))
        self.assertEqual(self.monitor.groups(), before)
        group = self.monitor.save_group(dict(name='deduplicated',pairs=[dict(model='A',effort='low',repeat_count=2)]*2))
        self.assertEqual(len(group['members']), 1)
        self.assertEqual(group['members'][0]['repeat_count'], 2)

    def test_large_repeat_queue_publishes_compact_exact_totals(self):
        second = self.group('repeat', 5)
        self.monitor.save_group(dict(name='repeat',pairs=[dict(model='second',effort='low',repeat_count=1000)]), second)
        self.monitor.select_group(second)
        self.monitor.start_testing(); self.monitor.schedule_once(); self.wait_worker()
        state = self.monitor.state()
        self.assertEqual(state['queued_runs'], 999)
        self.assertEqual(state['queued_nodes'], ['second · low ×999'])
        self.monitor.stop_testing()
        self.assertFalse(self.monitor.scheduled_queue)

    def test_switch_waits_for_cancellation_cleanup_and_late_output_is_ignored(self):
        second = self.group('two', 15)
        entered, release = threading.Event(), threading.Event()
        def slow(config, prompt):
            entered.set(); release.wait(4)
            return HTML, {}, 'first'
        self.monitor.model_call = slow
        self.monitor.start_testing()
        self.monitor.schedule_once()
        try:
            self.assertTrue(entered.wait(2))
            with self.assertRaisesRegex(ValueError, '暂停'):
                self.monitor.select_group(second)
            self.monitor.stop_testing()
            with self.assertRaisesRegex(ValueError, '任务结束'):
                self.monitor.select_group(second)
        finally:
            release.set(); self.wait_worker()
        self.monitor.select_group(second)
        record = self.monitor.runs()[0]
        self.assertEqual(record['status'], 'cancelled')
        self.assertFalse(record['has_html'])
        self.assertFalse(self.monitor.scheduled_queue)
        self.assertIsNone(self.monitor.settings()['next_run'])
        self.assertIsNone(self.monitor.schedule_once(time.time() + 50000))
        self.monitor.model_call = self.fake_model
        self.monitor.start_testing(); self.monitor.schedule_once(); self.wait_worker()
        self.assertEqual(self.calls, [(second, 'second')])

    def test_intermission_still_requires_pause_and_other_group_edits_are_isolated(self):
        second = self.group('two', 15)
        self.monitor.start_testing(); self.monitor.schedule_once(); self.wait_worker()
        for action in (lambda:self.monitor.select_group(second),
                       lambda:self.monitor.save_group(dict(name='edit', interval_seconds=4, pairs=[dict(model='first',effort='low')]), self.first),
                       lambda:self.monitor.set_group_enabled(self.first, False),
                       lambda:self.monitor.delete_group(self.first)):
            with self.assertRaisesRegex(ValueError, '暂停'):
                action()
        before = self.monitor.settings()
        self.monitor.save_group(dict(name='two', interval_seconds=21, pairs=[dict(model='second',effort='low')]), second)
        self.assertEqual(self.monitor.settings(), before)

    def test_group_validation_is_atomic_and_one_model_is_valid(self):
        before = self.monitor.groups()
        for interval in (0, 86401, True, '5', 1.5, None):
            with self.assertRaises(ValueError):
                self.group('bad', interval)
            self.assertEqual(self.monitor.groups(), before)
        for group_id in (None, True, '1', -1, 999):
            with self.assertRaises(ValueError):
                self.monitor.select_group(group_id)
        with self.assertRaises(ValueError):
            self.monitor.save_group(dict(name='empty', pairs=[]))
        second = self.group('valid', 86400)
        self.monitor.select_group(second)
        self.assertEqual(self.monitor.settings()['interval_seconds'], 86400)

    def test_edit_selection_and_restart_preserve_each_interval_but_stay_paused(self):
        second = self.group('two', 15)
        self.monitor.select_group(second)
        self.monitor.save_group(dict(name='renamed', interval_seconds=22, pairs=[dict(model='second',effort='low')]), second)
        self.monitor.start_testing()
        reopened = Monitor(self.folder.name)
        self.assertEqual(reopened.settings()['active_group_id'], second)
        self.assertEqual(reopened.settings()['active_group_name'], 'renamed')
        self.assertEqual(reopened.settings()['interval_seconds'], 22)
        self.assertFalse(reopened.settings()['enabled'])
        self.assertIsNone(reopened.settings()['next_run'])
        self.assertEqual(len(reopened.groups()), 2)
        self.assertEqual(reopened.groups()[0]['interval_seconds'], 1800)

    def test_disabled_or_deleted_selected_group_does_not_fall_back_to_legacy_node(self):
        self.monitor.set_group_enabled(self.first, False)
        self.assertFalse(self.monitor.settings()['group_ready'])
        for action in (self.monitor.start_testing, self.monitor.run_once):
            with self.assertRaises(ValueError): action()
        self.monitor.delete_group(self.first)
        reopened = Monitor(self.folder.name)
        self.assertIsNone(reopened.settings()['active_group_id'])
        self.assertFalse(reopened.groups())
        self.assertFalse(reopened.settings()['group_ready'])
        second = self.group('new', 10)
        self.assertEqual(self.monitor.settings()['active_group_id'], second)
        self.assertFalse(self.monitor.settings()['enabled'])

    def test_account_sync_is_only_required_for_selected_group_and_not_read_on_switch(self):
        second = self.group('Codex', 15, codex=True)
        with patch('server.login_status', side_effect=AssertionError('unexpected account read')):
            self.monitor.start_testing(); self.monitor.stop_testing()
            self.monitor.select_group(second)
            with self.assertRaises(CodexAccountError): self.monitor.start_testing()
            self.monitor.select_group(self.first)
            self.assertFalse(self.monitor.settings()['group_requires_codex'])
            self.monitor.run_once(); self.wait_worker()

    def test_preparing_once_can_be_stopped_without_holding_group_lock(self):
        second = self.group('Codex', 15, codex=True)
        self.monitor.select_group(second)
        entered, release, stopped = threading.Event(), threading.Event(), threading.Event()
        errors = []
        def snapshot():
            entered.set(); release.wait(4)
            return ACCOUNT
        def run():
            try: self.monitor.run_once()
            except ValueError as exc: errors.append(str(exc))
        def stop():
            self.monitor.stop_testing(); stopped.set()
        with patch.object(self.monitor, 'codex_snapshot', side_effect=snapshot):
            worker = threading.Thread(target=run); worker.start()
            stopper = None
            try:
                self.assertTrue(entered.wait(2))
                with self.assertRaises(ValueError): self.monitor.select_group(self.first)
                stopper = threading.Thread(target=stop); stopper.start()
                self.assertTrue(stopped.wait(1), 'pause must not wait for preflight')
            finally:
                release.set(); worker.join(3)
                if stopper: stopper.join(3)
        self.assertEqual(len(errors), 1)
        self.assertFalse(self.monitor.runs())
        self.monitor.select_group(self.first)

    def test_legacy_single_and_group_migrations_preserve_history_and_are_idempotent(self):
        for old_mode in ('single', 'groups'):
            with self.subTest(mode=old_mode), tempfile.TemporaryDirectory() as folder:
                old = Monitor(folder, model_call=self.fake_model)
                old.save(dict(protocol='chat', api_key='fixture', base_url='https://example.com/v1', model='original'))
                old.run_once()
                wait_for_worker(old)
                with old.db() as db:
                    db.execute('UPDATE nodes SET group_id=NULL')
                    db.execute('UPDATE runs SET group_id=NULL,group_name=""')
                    db.execute('DELETE FROM node_groups')
                    db.execute('ALTER TABLE node_groups DROP COLUMN interval_seconds')
                    existing = db.execute("INSERT INTO node_groups(name,enabled,created) VALUES ('existing',1,0)").lastrowid
                    db.execute("INSERT INTO nodes(name,base_url,api_key,model,effort,protocol,group_id) VALUES ('saved','codex://local','','saved','low','codex',?)", (existing,))
                    config = json.loads(db.execute('SELECT value FROM settings WHERE id=1').fetchone()[0])
                    config.pop('active_group_id', None)
                    config.update(schedule_mode=old_mode, interval_seconds=3, enabled=True)
                    db.execute('UPDATE settings SET value=? WHERE id=1', (json.dumps(config),))
                    before = [tuple(row) for row in db.execute('SELECT * FROM runs')]
                migrated = Monitor(folder)
                groups = migrated.groups()
                self.assertEqual(len(groups), 2)
                self.assertEqual([g['interval_seconds'] for g in groups], [3, 3])
                self.assertEqual(migrated.settings()['active_group_id'], existing if old_mode == 'groups' else groups[-1]['id'])
                self.assertFalse(migrated.settings()['enabled'])
                with migrated.db() as db:
                    self.assertEqual([tuple(row) for row in db.execute('SELECT * FROM runs')], before)
                reopened = Monitor(folder)
                self.assertEqual(reopened.groups(), groups)
                self.assertEqual(reopened.settings()['active_group_id'], migrated.settings()['active_group_id'])

    def test_http_group_selection_is_authenticated_shared_and_never_starts(self):
        second = self.group('two', 8)
        self.monitor.setup_password('fixture-password')
        http = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        http.monitor = self.monitor
        worker = threading.Thread(target=http.serve_forever); worker.start()
        base = f'http://127.0.0.1:{http.server_port}'
        client = request.build_opener(request.ProxyHandler({}), request.HTTPCookieProcessor(CookieJar()))
        def post(path, data):
            return client.open(request.Request(base + path, json.dumps(data).encode(), {'Content-Type':'application/json'}))
        try:
            with self.assertRaises(error.HTTPError) as denied:
                post(f'/api/admin/groups/{second}/select', {})
            self.assertEqual(denied.exception.code, 401); denied.exception.close()
            with post('/api/auth/login', {'password':'fixture-password'}): pass
            with post(f'/api/admin/groups/{second}/select', {}) as response:
                self.assertEqual(json.load(response)['active_group_id'], second)
            with client.open(base + '/api/state') as response:
                state = json.load(response)
            self.assertEqual(state['settings']['active_group_id'], second)
            self.assertEqual(state['settings']['interval_seconds'], 8)
            self.assertFalse(state['settings']['enabled'])
            self.assertEqual(len(state['groups']), 2)
            self.assertNotIn('api_key', json.dumps(state['groups']))
            self.assertFalse(self.calls)
        finally:
            http.shutdown(); worker.join(3); http.server_close()


if __name__ == '__main__':
    unittest.main()
