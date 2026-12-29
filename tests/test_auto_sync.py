import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import codex_runner
from server import Monitor, CodexAccountError


ACCOUNT = codex_runner.account_status({'type':'chatgpt', 'email':'sample@example.com'})
MODELS = [{'model':'fixture', 'name':'Fixture', 'efforts':['low','high']}]
PAGE = 'auto-sync-first-page'


class AutomaticSyncTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.generate = Mock(side_effect=AssertionError('unexpected generation'))
        self.monitor = Monitor(folder.name, model_call=self.generate)
        self.addCleanup(self.monitor.shutdown)
        self.auto = self.monitor.account_sync
        self.account = Mock(return_value=dict(ACCOUNT, email='sample@example.com', extra='discard-me'))
        self.models = Mock(return_value=MODELS)

    def finish(self):
        self.auto.worker.join(timeout=3)
        self.assertFalse(self.auto.worker.is_alive())

    def test_startup_reads_once_without_page_and_does_not_generate(self):
        self.auto.enable(self.account, self.models)
        self.finish()
        self.monitor.page_presence(PAGE,1)
        self.monitor.page_presence(PAGE,2,leaving=True)
        self.monitor.page_presence('auto-sync-next-page',1)
        self.monitor.page_presence('auto-sync-third-page',1)
        self.auto.enable(self.account,self.models)
        for _ in range(3):
            state = self.monitor.state()
            self.assertEqual(state['auto_sync'], 'ready')
            self.assertFalse(state['account_sync_required'])
            self.assertFalse(state['settings']['enabled'])
            self.assertNotIn(ACCOUNT['account_fingerprint'], json.dumps(state))
            self.assertIsNone(self.monitor.schedule_once())
        self.account.assert_called_once()
        self.models.assert_called_once_with(ACCOUNT['account_fingerprint'], force_refresh=True, cancel_event=self.auto.cancel)
        snap = self.monitor.codex_snapshot()
        self.assertEqual(snap['identity_source'], 'auto_sync')
        self.assertEqual(snap['models'], MODELS)
        self.assertEqual(len(snap['combinations']), 2)
        with self.monitor.db() as db:
            raw = db.execute('SELECT account FROM codex_sync').fetchone()[0]
        self.assertNotIn('sample@example.com', raw)
        self.assertNotIn('discard-me', raw)
        self.assertEqual(self.monitor.history()['total'], 0)
        self.generate.assert_not_called()

    def test_model_read_is_nonblocking_but_account_is_not_published_halfway(self):
        entered, release = threading.Event(), threading.Event()
        def delayed(*args, **kwargs):
            entered.set()
            release.wait(5)
            return MODELS
        self.models.side_effect = delayed
        self.auto.enable(self.account, self.models)
        try:
            self.assertTrue(entered.wait(2))
            self.assertEqual(self.monitor.state()['auto_sync'], 'pending')
            self.assertTrue(self.monitor.state()['account_sync_required'])
            self.monitor.page_presence(PAGE,1)
            with self.assertRaisesRegex(ValueError,'同步'):
                self.monitor.sync_codex_account()
            with self.assertRaisesRegex(CodexAccountError,'同步'):
                self.monitor.run_once()
            with self.assertRaisesRegex(CodexAccountError,'同步'):
                self.monitor.start_testing()
            self.monitor.stop_testing()
        finally:
            release.set()
            self.finish()
        self.models.assert_called_once()
        self.assertFalse(self.monitor.settings()['enabled'])
        self.generate.assert_not_called()

    def test_no_login_never_polls_or_fetches_models_and_allows_manual_retry(self):
        self.account.return_value = dict(logged_in=False, error_code='not_logged_in', message='请登录 Codex')
        self.auto.enable(self.account, self.models)
        self.finish()
        for seq in range(1,5):
            self.monitor.page_presence(PAGE,seq)
            self.assertEqual(self.monitor.state()['auto_sync'],'failed')
        self.account.assert_called_once()
        self.models.assert_not_called()
        with patch('server.login_status', return_value=ACCOUNT), patch('server.available_models', return_value=MODELS):
            account = self.monitor.sync_codex_account()
            self.monitor.codex_models(account['account_fingerprint'], sync=True)
        self.assertIsNone(self.monitor.state()['auto_sync'])
        self.assertEqual(self.monitor.codex_snapshot()['identity_source'],'manual_sync')
        self.assertEqual(self.monitor.codex_snapshot()['models'],MODELS)
        self.monitor.page_presence(PAGE,5)
        self.account.assert_called_once()
        self.generate.assert_not_called()

    def test_failed_catalog_is_distinct_from_switched_identity(self):
        self.models.side_effect = ValueError('private diagnostics')
        self.auto.enable(self.account, self.models)
        self.finish()
        snap = self.monitor.codex_snapshot()
        self.assertTrue(snap['logged_in'])
        self.assertEqual(snap['models'],[])
        self.assertNotIn('private diagnostics',json.dumps(snap))
        self.assertEqual(snap['error_code'],'models_unavailable')
        self.assertEqual(self.monitor.state()['auto_sync'],'failed')
        self.monitor.pause_for_exit('关闭')
        self.models.side_effect = CodexAccountError('changed','account_changed')
        self.monitor.page_presence(PAGE,1)
        self.finish()
        self.assertFalse(self.monitor.codex_snapshot()['logged_in'])
        self.assertTrue(self.monitor.state()['account_sync_required'])
        self.assertEqual(self.monitor.codex_snapshot()['error_code'],'account_changed')

    def test_close_then_reopen_rejects_late_catalog_and_resyncs_once(self):
        entered, release = threading.Event(), threading.Event()
        def delayed(*args, **kwargs):
            entered.set()
            release.wait(5)
            return [{'model':'old-model'}]
        self.models.side_effect = delayed
        self.auto.enable(self.account, self.models)
        old = self.auto.worker
        try:
            self.assertTrue(entered.wait(2))
            self.monitor.page_presence(PAGE,1)
            self.monitor.page_presence(PAGE,2,leaving=True)
            self.monitor.page_watch_deadline = 0
            self.monitor.check_page_presence()
            self.assertTrue(self.auto.cancel.is_set())
            self.assertFalse(self.monitor.codex_snapshot()['logged_in'])
            self.models.side_effect = None
            self.monitor.page_presence('auto-sync-next-page',1)
            self.monitor.page_presence('auto-sync-next-page',2)
        finally:
            release.set()
            old.join(3)
        self.finish()
        self.assertEqual(self.models.call_count,2)
        self.assertEqual(self.monitor.codex_snapshot()['models'],MODELS)
        self.assertFalse(self.monitor.settings()['enabled'])

    def test_shutdown_cancels_read_and_never_restores_identity(self):
        entered = threading.Event()
        def slow(cancel_event):
            entered.set()
            cancel_event.wait(5)
            return ACCOUNT
        self.account.side_effect = slow
        self.auto.enable(self.account, self.models)
        self.assertTrue(entered.wait(2))
        self.monitor.shutdown()
        self.finish()
        self.models.assert_not_called()
        self.assertFalse(self.monitor.codex_snapshot()['logged_in'])
        self.assertIsNone(self.monitor.state()['auto_sync'])
