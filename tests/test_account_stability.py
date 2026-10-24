"""Account transport faults must not freeze state, fake logout, or loop failures."""
import contextlib
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib import request, error

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import codex_runner as runner
from server import Monitor, Handler, ThreadingHTTPServer
from worker_wait import wait_for_worker

ACCOUNT = runner.account_status({'type':'chatgpt', 'email':'fixture@example.com'})


class AccountTransportTests(unittest.TestCase):
    def test_transient_failure_retries_fresh_and_reports_new_identity(self):
        attempts = []
        @contextlib.contextmanager
        def client(*args, **kwargs):
            attempts.append(1)
            if len(attempts) == 1:
                raise runner.CodexAccountError('account/read timeout', 'account_timeout')
            yield lambda *args: {'account':{'type':'chatgpt', 'email':'new@example.com'}}
        with patch.object(runner, 'codex_command', return_value=['fixture']), patch.object(runner, 'account_client', client):
            result = runner.login_status()
        self.assertTrue(result['logged_in'])
        self.assertEqual(result['read_attempts'], 2)
        self.assertEqual(result['account_email_masked'], 'ne***@example.com')

    def test_real_logout_does_not_retry(self):
        @contextlib.contextmanager
        def client(*args, **kwargs):
            yield lambda *args: {'account':None}
        with patch.object(runner, 'codex_command', return_value=['fixture']), patch.object(runner, 'account_client', side_effect=client) as mocked:
            result = runner.login_status()
        self.assertEqual(result['error_code'], 'not_logged_in')
        self.assertEqual(mocked.call_count, 1)

    def test_exhausted_transport_error_keeps_reason_and_never_old_identity(self):
        with patch.object(runner, 'codex_command', return_value=['fixture']), patch.object(runner, 'account_client', side_effect=runner.CodexAccountError('account/read 读取超时', 'account_timeout')) as mocked:
            result = runner.login_status()
        self.assertEqual(mocked.call_count, 2)
        self.assertEqual(result['account_fingerprint'], '')
        with patch.object(runner, 'login_status', return_value=result):
            with self.assertRaisesRegex(runner.CodexAccountError, '读取超时') as exc:
                runner.verify_account({})
        self.assertEqual(exc.exception.code, 'account_timeout')

    def test_silent_cli_is_bounded_and_process_is_cleaned_up(self):
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / 'silent.py'
            script.write_text('import time\ntime.sleep(60)\n')
            started = time.monotonic()
            with patch.object(runner, 'auth_options', return_value=[]):
                with self.assertRaisesRegex(runner.CodexAccountError, 'initialize.*超时'):
                    with runner.account_client([sys.executable, str(script)], timeout=.2):
                        self.fail('Silent CLI must not initialize')
            self.assertLess(time.monotonic() - started, 5)

    def test_completed_metadata_read_does_not_use_windows_tree_kill(self):
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / 'clean_exit.py'
            script.write_text('''import json,sys
for line in sys.stdin:
    message=json.loads(line)
    if 'id' not in message: continue
    method=message['method']
    result={} if method == 'initialize' else {'account':{'type':'chatgpt','email':'fixture@example.com'}}
    print(json.dumps({'id':message['id'],'result':result}),flush=True)
''')
            with patch.object(runner, 'auth_options', return_value=[]), \
                 patch.object(runner, 'stop_process', side_effect=AssertionError('metadata cleanup used tree kill')):
                with runner.account_client([sys.executable, str(script)], timeout=2) as call:
                    result = call('account/read', {'refreshToken':False})
            self.assertEqual(result['account']['email'], 'fixture@example.com')

    def test_busy_catalog_cannot_block_account_refresh(self):
        with patch.object(runner, '_catalog_lock', threading.Lock()):
            runner._catalog_lock.acquire()
            try:
                with self.assertRaisesRegex(ValueError, '正在读取'):
                    runner.available_models(ACCOUNT['account_fingerprint'])
            finally:
                runner._catalog_lock.release()


class AccountSchedulingTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.calls = []
        def model(config, prompt):
            self.calls.append(config)
            return '<svg/>', {}, 'fixture'
        self.monitor = Monitor(self.folder.name, model_call=model)

    def wait_worker(self):
        wait_for_worker(self.monitor)

    def sync(self, account=ACCOUNT):
        with patch('server.login_status', return_value=account):
            return self.monitor.sync_codex_account()

    def test_sync_updates_only_matching_personal_account_history_labels(self):
        old_label = 'fi***@example.com · ' + ACCOUNT['account_fingerprint'][5:]
        other = runner.account_status({'type':'chatgpt', 'email':'second@example.com'})
        records = [
            ('codex', ACCOUNT['account_fingerprint'], old_label),
            ('codex', other['account_fingerprint'], other['account_label']),
            ('codex', 'acct-aaaaaaaaaaaa', '旧工作区 aaaaaaaaaaaa（未区分个人账号）'),
            ('responses', ACCOUNT['account_fingerprint'], 'API 节点'),
        ]
        with self.monitor.db() as db:
            for protocol, fingerprint, label in records:
                db.execute("INSERT INTO runs(started,finished,status,source,model,base_url,effort,protocol,scene,nonce,prompt,account_fingerprint,account_label) VALUES (1,2,'success','manual','fixture','codex://local','low',?,'','','prompt',?,?)",
                           (protocol, fingerprint, label))
        before = self.monitor.stats()
        def stored_labels():
            with self.monitor.db() as db:
                return [row[0] for row in db.execute('SELECT account_label FROM runs ORDER BY id')]
        original = [record[2] for record in records]
        self.sync(dict(ACCOUNT, logged_in=False))
        self.assertEqual(stored_labels(), original)
        self.sync(dict(ACCOUNT, identity_version=1))
        self.assertEqual(stored_labels(), original)
        self.sync()
        self.assertEqual(stored_labels(), [ACCOUNT['account_label'], *original[1:]])
        self.assertTrue(stored_labels()[0].startswith('fixtu***@example.com'))
        self.assertEqual(self.monitor.stats(), before)
        self.assertNotIn('account_label', self.monitor.runs()[0])

    def test_manual_and_scheduled_generation_use_snapshot_without_queries(self):
        self.sync()
        with patch('server.login_status', side_effect=AssertionError('unexpected account read')), \
             patch('server.available_models', side_effect=AssertionError('unexpected model read')):
            for _ in range(2):
                self.monitor.run_once()
                self.wait_worker()
            self.monitor.start_testing()
            self.monitor.schedule_once(time.time()+1)
            self.wait_worker()
            self.monitor.stop_testing()
        self.assertEqual(len(self.calls), 3)
        for config in self.calls:
            self.assertEqual(config['_codex_account']['account_fingerprint'], ACCOUNT['account_fingerprint'])
            self.assertEqual(config['_codex_account']['identity_source'], 'manual_sync')
        self.assertEqual(self.monitor.stats()['total'], 3)

    def test_manual_sync_does_not_block_state_stop_or_use_previous_identity(self):
        self.sync()
        entered, release = threading.Event(), threading.Event()
        def delayed():
            entered.set()
            release.wait(4)
            return ACCOUNT
        with patch('server.login_status', side_effect=delayed):
            worker = threading.Thread(target=self.monitor.sync_codex_account)
            worker.start()
            try:
                self.assertTrue(entered.wait(2))
                observed = []
                def state_and_stop():
                    observed.append(self.monitor.state())
                    self.monitor.stop_testing()
                control = threading.Thread(target=state_and_stop)
                control.start(); control.join(1)
                self.assertFalse(control.is_alive(), 'Account I/O held the state lock')
                self.assertEqual(observed[0]['stats']['total'], 0)
                with self.assertRaisesRegex(ValueError, '正在.*同步'):
                    self.monitor.run_once()
                with self.assertRaisesRegex(ValueError, '正在同步'):
                    self.monitor.sync_codex_account()
            finally:
                release.set(); worker.join(5)
            self.assertFalse(worker.is_alive())
        self.assertEqual(self.monitor.history()['total'], 0)
        self.assertEqual(self.calls, [])

    def test_unsynced_and_failed_sync_never_create_request_or_retry_automatically(self):
        with patch('server.login_status', side_effect=AssertionError('unexpected account read')):
            with self.assertRaisesRegex(runner.CodexAccountError, '尚未同步'):
                self.monitor.run_once()
        self.sync()
        unavailable = dict(ACCOUNT, logged_in=False, account_fingerprint='', message='account/read 读取超时', error_code='account_timeout')
        self.sync(unavailable)
        with self.assertRaisesRegex(runner.CodexAccountError,'读取超时'):
            self.monitor.start_testing()
        with patch('server.login_status', side_effect=AssertionError('unexpected account read')):
            self.monitor.schedule_once(time.time()+1)
            self.monitor.schedule_once(time.time()+1000)
        self.assertEqual(self.monitor.stats()['total'], 0)
        self.assertFalse(self.monitor.settings()['enabled'])
        self.assertIn('读取超时', self.monitor.codex_snapshot()['message'])
        self.assertFalse(self.monitor.codex_snapshot()['logged_in'])
        self.assertEqual(self.monitor.codex_snapshot()['models'], [])

    def test_worker_login_failure_pauses_without_rewriting_outcome(self):
        self.sync()
        def fail(config, prompt):
            raise runner.CodexAccountError('登录失效', 'not_logged_in')
        self.monitor.model_call = fail
        self.monitor.start_testing()
        with patch('server.login_status', side_effect=AssertionError('unexpected account read')):
            self.monitor.schedule_once(time.time()+1)
            self.wait_worker()
        self.assertEqual(self.monitor.stats()['total'], 1)
        self.assertEqual(self.monitor.stats()['failed'], 1)
        self.assertFalse(self.monitor.settings()['enabled'])
        self.assertIn('手动同步', Monitor(self.folder.name).settings()['pause_reason'])

    def test_restart_requires_new_manual_sync_and_only_stores_masked_metadata(self):
        self.sync(dict(ACCOUNT, access_token='secret-token', email='fixture@example.com'))
        with patch('server.available_models', return_value=[{'model':'fixture', 'efforts':['low']}]) as models:
            self.monitor.codex_models(ACCOUNT['account_fingerprint'], sync=True)
            models.assert_called_once_with(ACCOUNT['account_fingerprint'], force_refresh=True)
        with self.monitor.db() as db:
            stored = db.execute('SELECT account FROM codex_sync').fetchone()[0]
        self.assertNotIn('secret-token', stored)
        self.assertNotIn('fixture@example.com', stored)
        with patch('server.login_status', side_effect=AssertionError('unexpected account read')), \
             patch('server.available_models', side_effect=AssertionError('unexpected model read')):
            restarted = Monitor(self.folder.name)
            snapshot = restarted.codex_snapshot()
            self.assertFalse(snapshot['logged_in'])
            self.assertEqual(snapshot['account_fingerprint'],'')
            self.assertIsNone(snapshot['checked_at'])
            self.assertEqual(snapshot['models'],[])
            self.assertFalse(restarted.settings()['enabled'])

    def test_switch_during_worker_keeps_original_label_and_rejects_duplicate(self):
        self.sync()
        entered, release = threading.Event(), threading.Event()
        def model(config, prompt):
            self.calls.append(config)
            entered.set(); release.wait(4)
            return '<svg/>', {}, 'fixture'
        self.monitor.model_call = model
        first = self.monitor.run_once()
        try:
            self.assertTrue(entered.wait(2))
            second_account = runner.account_status({'type':'chatgpt', 'email':'second@example.com'})
            self.sync(second_account)
            with self.assertRaisesRegex(ValueError, '已有生成任务'):
                self.monitor.run_once()
            self.assertEqual(self.calls[0]['_codex_account']['account_fingerprint'], ACCOUNT['account_fingerprint'])
        finally:
            release.set(); self.wait_worker()
        second = self.monitor.run_once()
        self.wait_worker()
        rows = {row['id']: row for row in self.monitor.history()['items']}
        self.assertEqual(rows[first]['account_fingerprint'], ACCOUNT['account_fingerprint'])
        self.assertEqual(rows[second]['account_fingerprint'], second_account['account_fingerprint'])

    def test_model_account_mismatch_invalidates_snapshot(self):
        self.sync()
        with patch('server.available_models', side_effect=runner.CodexAccountError('changed', 'account_changed')):
            with self.assertRaises(runner.CodexAccountError):
                self.monitor.codex_models(ACCOUNT['account_fingerprint'], sync=True)
        self.assertFalse(self.monitor.codex_snapshot()['logged_in'])
        with self.assertRaises(runner.CodexAccountError): self.monitor.run_once()

    def test_only_authenticated_explicit_posts_read_account_and_models(self):
        self.monitor.setup_password('fixture-password')
        token = self.monitor.login('fixture-password')
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        server.monitor = self.monitor
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        def call(path, body=None, authenticated=True):
            headers = {'Authorization':f'Bearer {token}'} if authenticated else {}
            if body is not None: headers['Content-Type'] = 'application/json'
            data = json.dumps(body).encode() if body is not None else None
            return json.load(request.urlopen(request.Request(f'http://127.0.0.1:{server.server_port}'+path, headers=headers, data=data)))
        try:
            with patch('server.login_status', return_value=ACCOUNT) as accounts, patch('server.available_models', return_value=[]) as models:
                for _ in range(3):
                    for path in ('/api/state','/api/auth/status','/api/admin/nodes','/api/admin/groups',
                                 '/api/admin/codex/account','/api/admin/codex?refresh=1'):
                        call(path)
                accounts.assert_not_called(); models.assert_not_called()
                self.assertFalse(call('/api/admin/codex/account')['logged_in'])
                call('/api/admin/codex/sync', {})
                accounts.assert_called_once_with(); models.assert_not_called()
                call('/api/admin/codex/models', {'account':ACCOUNT['account_fingerprint']})
                models.assert_called_once_with(ACCOUNT['account_fingerprint'], force_refresh=True)
                for _ in range(3):
                    call('/api/admin/codex/account')
                    call('/api/admin/codex/models?account='+ACCOUNT['account_fingerprint']+'&refresh=1')
                self.assertEqual(accounts.call_count, 1); self.assertEqual(models.call_count, 1)
                with self.assertRaises(error.HTTPError) as exc:
                    call('/api/admin/codex/models?account=invalid')
                self.assertEqual(exc.exception.code, 400)
                for path,body in [('/api/admin/codex/account', None),('/api/admin/codex/sync',{}),
                                  ('/api/admin/codex/models', {'account':ACCOUNT['account_fingerprint']})]:
                    with self.assertRaises(error.HTTPError) as exc: call(path, body, False)
                    self.assertEqual(exc.exception.code, 401)
        finally:
            server.shutdown(); server.server_close(); thread.join()


if __name__ == '__main__':
    unittest.main()
