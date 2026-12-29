"""Page lifecycle uses fake accounts/models and temporary databases only."""
from pathlib import Path
import json
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib import error, request

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
from server import Monitor, CodexAccountError, Handler, ThreadingHTTPServer
from worker_wait import wait_for_worker

ACCOUNT=dict(logged_in=True,installed=True,account_fingerprint='acct-aaaaaaaaaaaa',
             account_label='fixture',checked_at=100,message='已同步')
PAGE_A='page-a-123456789012345'
PAGE_B='page-b-123456789012345'


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        self.folder=tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.calls=[]
        def model(config,prompt):
            self.calls.append(config)
            return '<svg/>',{},'fixture'
        self.monitor=Monitor(self.folder.name,model_call=model)
        self.clock=100.
        p=patch('server.time.monotonic',side_effect=lambda:self.clock)
        p.start();self.addCleanup(p.stop)

    def sync(self):
        with patch('server.login_status',return_value=ACCOUNT) as reader:
            self.monitor.sync_codex_account()
            reader.assert_called_once()

    def wait_worker(self):
        wait_for_worker(self.monitor, timeout=2)

    def test_initial_and_repeat_startup_pause_and_reject_every_codex_start_path(self):
        self.sync();self.monitor.start_testing()
        restarted=Monitor(self.folder.name,model_call=lambda *_:self.fail('unexpected model call'))
        with patch('server.login_status',side_effect=AssertionError('automatic account read')):
            self.assertFalse(restarted.settings()['enabled'])
            self.assertIsNone(restarted.settings()['next_run'])
            self.assertTrue(restarted.state()['account_sync_required'])
            self.assertIsNone(restarted.schedule_once(time.time()+10000))
            for action in (restarted.start_testing,restarted.run_once,restarted.start_run,lambda:restarted.save({'enabled':True})):
                with self.assertRaises(CodexAccountError):action()
        self.assertEqual(restarted.stats()['total'],0)

    def test_sync_does_not_start_generation_and_returning_page_does_not_resume(self):
        self.monitor.page_presence(PAGE_A,1)
        self.sync()
        self.assertFalse(self.monitor.settings()['enabled'])
        self.assertFalse(self.monitor.state()['account_sync_required'])
        self.monitor.start_testing()
        self.monitor.page_presence(PAGE_A,2,leaving=True)
        self.clock=108.1;self.monitor.check_page_presence()
        self.assertFalse(self.monitor.settings()['enabled'])
        self.assertTrue(self.monitor.state()['account_sync_required'])
        self.monitor.page_presence(PAGE_B,1)
        self.assertTrue(self.monitor.state()['account_sync_required'])
        with self.assertRaises(CodexAccountError):self.monitor.start_testing()
        self.sync()
        self.assertFalse(self.monitor.settings()['enabled'])
        self.monitor.start_testing()
        self.assertTrue(self.monitor.settings()['enabled'])

    def test_last_page_only_and_refresh_navigation_grace(self):
        self.monitor.page_presence(PAGE_A,1);self.monitor.page_presence(PAGE_B,1)
        self.sync();self.monitor.start_testing()
        self.monitor.page_presence(PAGE_A,2,leaving=True)
        self.clock=109;self.monitor.check_page_presence()
        self.assertTrue(self.monitor.settings()['enabled'])
        self.monitor.page_presence(PAGE_B,2,leaving=True)
        self.clock=110;self.monitor.page_presence('new-page-1234567890123',1)
        self.clock=118;self.monitor.check_page_presence()
        self.assertTrue(self.monitor.settings()['enabled'])
        self.monitor.page_presence('new-page-1234567890123',2,leaving=True)
        self.clock=126.1;self.monitor.check_page_presence()
        self.assertFalse(self.monitor.settings()['enabled'])

    def test_crash_or_no_heartbeat_pauses_after_timeout_without_account_query(self):
        self.monitor.page_presence(PAGE_A,1);self.sync();self.monitor.start_testing()
        with patch('server.login_status',side_effect=AssertionError('unexpected read')):
            self.clock=100+self.monitor.PAGE_TIMEOUT-1;self.monitor.check_page_presence()
            self.assertTrue(self.monitor.settings()['enabled'])
            self.clock+=2;self.monitor.schedule_once(time.time()+1000)
            self.assertFalse(self.monitor.settings()['enabled'])
            self.assertIn('连接已中断',self.monitor.settings()['pause_reason'])
        self.assertEqual(self.calls,[])

    def test_server_stream_keeps_background_page_alive_without_js_heartbeat(self):
        token=self.monitor.open_page_stream(PAGE_A,1)
        self.sync();self.monitor.start_testing()
        with patch('server.login_status',side_effect=AssertionError('unexpected account read')):
            for clock in (160,220,280,340,400):
                self.clock=clock
                self.assertTrue(self.monitor.renew_page_stream(PAGE_A,token))
                self.monitor.check_page_presence()
                self.assertTrue(self.monitor.settings()['enabled'])
        self.assertEqual(self.calls,[])

    def test_stream_reconnect_and_late_cleanup_cannot_undo_close_or_new_connection(self):
        old=self.monitor.open_page_stream(PAGE_A,1)
        new=self.monitor.open_page_stream(PAGE_A,1)
        self.monitor.close_page_stream(PAGE_A,old)
        self.assertTrue(self.monitor.renew_page_stream(PAGE_A,new))
        self.sync();self.monitor.start_testing()
        self.monitor.page_presence(PAGE_A,2,leaving=True)
        self.assertFalse(self.monitor.renew_page_stream(PAGE_A,new))
        with self.assertRaisesRegex(ValueError,'失效'):
            self.monitor.open_page_stream(PAGE_A,1)
        self.clock=109;self.monitor.check_page_presence()
        self.assertIn('页面已关闭',self.monitor.settings()['pause_reason'])
        restored=self.monitor.open_page_stream(PAGE_A,3)
        self.assertTrue(self.monitor.renew_page_stream(PAGE_A,restored))
        self.assertTrue(self.monitor.state()['account_sync_required'])
        self.assertFalse(self.monitor.settings()['enabled'])

    def test_late_heartbeat_cannot_undo_a_newer_close_notification(self):
        self.monitor.page_presence(PAGE_A,1);self.sync();self.monitor.start_testing()
        self.monitor.page_presence(PAGE_A,3,leaving=True)
        self.clock=106;self.monitor.page_presence(PAGE_A,2)
        self.clock=109;self.monitor.check_page_presence()
        self.assertFalse(self.monitor.settings()['enabled'])

    def test_no_new_scheduled_request_is_started_during_close_grace(self):
        self.monitor.page_presence(PAGE_A,1);self.sync();self.monitor.start_testing()
        self.monitor.page_presence(PAGE_A,2,leaving=True)
        self.clock=101
        self.assertIsNone(self.monitor.schedule_once(time.time()+1000))
        self.assertEqual(self.calls,[])
        self.assertTrue(self.monitor.settings()['enabled'])

    def test_last_page_leaving_during_preparation_does_not_consume_a_repeat(self):
        m = self.monitor
        m.page_presence(PAGE_A, 1)
        self.sync()
        m.start_testing()
        due, snapshot = m.settings()['next_run'], m.codex_snapshot

        def close_during_preparation():
            m.page_presence(PAGE_A, 2, leaving=True)
            return snapshot()

        with patch.object(m, 'codex_snapshot', side_effect=close_during_preparation):
            self.assertIsNone(m.schedule_once(due))
        self.assertFalse(m.preparing)
        self.assertFalse(m.run_cancellations)
        self.assertEqual(m.settings()['next_run'], due)
        self.assertEqual(m.state()['queued_runs'], 1)
        self.assertFalse(m.runs())
        self.assertFalse(self.calls)
        self.clock += 1
        m.page_presence(PAGE_B, 1)
        self.assertIsNotNone(m.schedule_once(due + 1))
        self.wait_worker()
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(m.state()['queued_runs'], 0)

    def test_expired_lease_is_checked_again_before_commit(self):
        m = self.monitor
        m.page_presence(PAGE_A, 1)
        self.sync()
        m.start_testing()
        snapshot = m.codex_snapshot

        def expired():
            self.clock += m.PAGE_TIMEOUT + 1
            return snapshot()

        with patch.object(m, 'codex_snapshot', side_effect=expired):
            self.assertIsNone(m.schedule_once(time.time() + 1))
        self.assertFalse(m.settings()['enabled'])
        self.assertFalse(m.runs())
        self.assertFalse(self.calls)

    def test_page_close_cancels_active_request_without_failure_or_late_resurrection(self):
        entered,release=threading.Event(),threading.Event()
        def model(config,prompt):
            entered.set();release.wait(3)
            return '<svg/>',{},'fixture'
        self.monitor.model_call=model
        self.monitor.page_presence(PAGE_A,1);self.sync()
        run=self.monitor.run_once()
        try:
            self.assertTrue(entered.wait(2))
            self.monitor.page_presence(PAGE_A,2,leaving=True)
            self.clock=109;self.monitor.check_page_presence()
            self.assertTrue(self.monitor.run_cancellations[run].is_set())
            self.assertEqual(self.monitor.stats()['total'],0)
            self.assertEqual(self.monitor.stats()['cancelled'],1)
        finally:release.set();self.wait_worker()
        self.assertEqual(self.monitor.history()['items'][0]['status'],'cancelled')
        self.assertFalse(self.monitor.history()['items'][0]['has_svg'])
        self.assertIsNone(self.monitor.settings()['next_run'])

    def test_late_account_sync_after_page_close_is_discarded(self):
        entered,release=threading.Event(),threading.Event();errors=[]
        def delayed():entered.set();release.wait(3);return ACCOUNT
        def sync():
            try:self.monitor.sync_codex_account()
            except ValueError as exc:errors.append(str(exc))
        self.monitor.page_presence(PAGE_A,1)
        with patch('server.login_status',side_effect=delayed):
            worker=threading.Thread(target=sync);worker.start()
            try:
                self.assertTrue(entered.wait(2))
                self.monitor.page_presence(PAGE_A,2,leaving=True)
                self.clock=109;self.monitor.check_page_presence()
            finally:release.set();worker.join(3)
        self.assertTrue(errors)
        self.assertFalse(self.monitor.codex_snapshot()['logged_in'])

    def test_late_model_sync_after_shutdown_cannot_restore_catalog(self):
        entered,release=threading.Event(),threading.Event();errors=[]
        self.sync()
        def delayed(*args,**kwargs):entered.set();release.wait(3);return [{'model':'fixture'}]
        def sync():
            try:self.monitor.codex_models(ACCOUNT['account_fingerprint'],sync=True)
            except ValueError as exc:errors.append(str(exc))
        with patch('server.available_models',side_effect=delayed):
            worker=threading.Thread(target=sync);worker.start()
            try:
                self.assertTrue(entered.wait(2));self.monitor.shutdown()
            finally:release.set();worker.join(3)
        self.assertTrue(errors)
        self.assertEqual(self.monitor.codex_snapshot()['models'],[])
        with self.assertRaisesRegex(ValueError,'退出'):self.monitor.start_testing()

    def test_invalid_logout_does_not_stop_other_user_and_valid_logout_pauses(self):
        self.sync();self.monitor.setup_password('fixture-password')
        token=self.monitor.login('fixture-password');self.monitor.start_testing()
        self.monitor.logout('not-a-session')
        self.assertTrue(self.monitor.settings()['enabled'])
        self.monitor.logout(token)
        self.assertFalse(self.monitor.settings()['enabled'])
        self.assertFalse(self.monitor.codex_snapshot()['logged_in'])

    def test_invalid_presence_is_rejected(self):
        for page,sequence in [('bad',1),(PAGE_A,True),(PAGE_A,0),(PAGE_A,2**60)]:
            with self.assertRaises(ValueError):self.monitor.page_presence(page,sequence)


class PresenceStreamHTTPTests(unittest.TestCase):
    def setUp(self):
        folder=tempfile.TemporaryDirectory();self.addCleanup(folder.cleanup)
        self.monitor=Monitor(folder.name,model_call=lambda *_:self.fail('unexpected generation'))
        self.monitor.PAGE_TIMEOUT=.3
        self.monitor.PAGE_CLOSE_GRACE=.06
        self.monitor.PAGE_STREAM_INTERVAL=.02
        self.monitor.setup_password('fixture-password')
        token=self.monitor.login('fixture-password')
        self.headers={'Authorization':'Bearer '+token,'Content-Type':'application/json'}
        self.http=ThreadingHTTPServer(('127.0.0.1',0),Handler)
        self.http.monitor=self.monitor
        threading.Thread(target=self.http.serve_forever,daemon=True).start()
        self.addCleanup(self.http.server_close)
        self.addCleanup(self.http.shutdown)
        self.addCleanup(self.monitor.shutdown)
        self.base=f'http://127.0.0.1:{self.http.server_port}'
        with patch('server.login_status',return_value=ACCOUNT):self.monitor.sync_codex_account()

    def stream(self, sequence=1):
        url=self.base+f'/api/admin/page/events?page_id={PAGE_A}&sequence={sequence}'
        response=request.urlopen(request.Request(url,headers=self.headers),timeout=2)
        self.addCleanup(response.close)
        self.assertEqual(response.headers.get_content_type(),'text/event-stream')
        self.assertEqual(response.readline(),b'event: presence\n')
        return response

    def test_held_connection_renews_without_state_polls_and_reconnects_before_pause(self):
        response=self.stream();self.monitor.start_testing()
        until=time.monotonic()+.5
        with patch('server.login_status',side_effect=AssertionError('unexpected account read')):
            while time.monotonic()<until:
                time.sleep(.03);self.monitor.check_page_presence()
                self.assertTrue(self.monitor.settings()['enabled'])
            response.close()
            self.stream()  # EventSource repeats the same URL on reconnect.
            self.monitor.check_page_presence()
            self.assertTrue(self.monitor.settings()['enabled'])
            payload=json.dumps({'page_id':PAGE_A,'sequence':2}).encode()
            with request.urlopen(request.Request(self.base+'/api/admin/page/leave',data=payload,
                    headers=self.headers),timeout=2) as closed:
                self.assertTrue(json.load(closed)['ok'])
            time.sleep(.09);self.monitor.check_page_presence()
            self.assertFalse(self.monitor.settings()['enabled'])
            self.assertTrue(self.monitor.state()['account_sync_required'])

    def test_stream_requires_login_and_rejects_stale_or_cross_site_connections(self):
        url=self.base+f'/api/admin/page/events?page_id={PAGE_A}&sequence=1'
        for headers,code in (({},401),(dict(self.headers,Origin='http://external.test'),403)):
            with self.assertRaises(error.HTTPError) as denied:
                request.urlopen(request.Request(url,headers=headers),timeout=2)
            self.assertEqual(denied.exception.code,code);denied.exception.close()
        self.monitor.page_presence(PAGE_A,2,leaving=True)
        with self.assertRaises(error.HTTPError) as denied:
            request.urlopen(request.Request(url,headers=self.headers),timeout=2)
        self.assertEqual(denied.exception.code,400);denied.exception.close()
