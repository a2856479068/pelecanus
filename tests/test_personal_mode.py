"""Exercise personal and hosted startup without touching the user's instance."""
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib import error, request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import server


class PersonalModeTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.directory = Path(folder.name)
        self.http = server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        self.http.monitor = server.Monitor(self.directory)
        self.http.personal_mode = True
        self.base = f'http://127.0.0.1:{self.http.server_port}'
        self.client = request.build_opener(request.ProxyHandler({}))
        self.worker = threading.Thread(target=self.http.serve_forever, args=(0.03,))
        self.worker.start()
        self.addCleanup(self.http.server_close)
        self.addCleanup(self.worker.join, 3)
        self.addCleanup(self.http.shutdown)

    def call(self, path, data=None, headers=None):
        options = dict(headers or {})
        if data is not None:
            options['Content-Type'] = 'application/json'
            data = json.dumps(data).encode()
        with self.client.open(request.Request(self.base + path, data, options), timeout=4) as result:
            self.assertIsNone(result.headers.get('Set-Cookie'))
            return json.load(result)

    def test_personal_access_needs_neither_setup_nor_session(self):
        with patch('server.login_status', side_effect=AssertionError('unexpected CLI read')):
            status = self.call('/api/auth/status')
            self.assertEqual(status, dict(authenticated=True, personal_mode=True, configured=False, setup_allowed=False))
            state = self.call('/api/state')
            self.assertTrue(state['personal_mode'] and state['authenticated'])
            self.assertTrue(state['account_sync_required'])
            self.assertFalse(state['settings']['enabled'])
            self.assertIn('accounts', self.call('/api/runs?page=1'))
            self.assertIn('items', self.call('/api/admin/runs?page=1'))
            self.call('/api/admin/settings', {'task_prompt':'单页示例'}, {'Origin':self.base})
            self.assertEqual(self.call('/api/admin/settings')['task_prompt'], '单页示例')
            self.assertTrue(self.call('/api/admin/page/presence', {'page_id':'personal-mode-page', 'sequence':1})['ok'])
            with self.http.monitor.db() as db:
                self.assertEqual(db.execute("SELECT count(*) FROM admin_sessions").fetchone()[0], 0)
            self.assertFalse(self.http.monitor.password_configured())

    def test_personal_mode_keeps_existing_password_and_rejects_login_changes(self):
        self.http.monitor.setup_password(secrets.token_hex(16))
        self.assertTrue(self.call('/api/auth/status')['authenticated'])
        for action in ('setup', 'login', 'logout'):
            with self.assertRaises(error.HTTPError) as denied:
                self.call('/api/auth/' + action, {})
            self.assertEqual(denied.exception.code, 404)
            denied.exception.close()
        self.assertTrue(self.http.monitor.password_configured())
        self.http.personal_mode = False
        self.assertFalse(self.call('/api/state')['authenticated'])
        with self.assertRaises(error.HTTPError) as denied:
            self.call('/api/admin/settings')
        self.assertEqual(denied.exception.code, 401)
        denied.exception.close()

    def test_direct_loopback_only(self):
        local_host = {'Host':f'localhost:{self.http.server_port}'}
        self.assertTrue(self.call('/api/state', headers=local_host)['authenticated'])
        for headers in ({'Host':'not-local.example'}, {'Host':'localhost:1'}, {'Origin':'https://another.example'},
                        {'Origin':'null'}, {'Sec-Fetch-Site':'cross-site'}, {'Forwarded':'proto=https'},
                        {'X-Forwarded-Host':'localhost'}, {'X-Real-IP':'127.0.0.1'}):
            with self.subTest(headers=headers):
                self.assertFalse(self.call('/api/state', headers=headers)['authenticated'])
                self.assertNotIn('accounts',self.call('/api/runs?page=1',headers=headers))

    def test_startup_selects_personal_mode_only_for_local_bind_without_token(self):
        self.http.monitor.setup_password(secrets.token_hex(16))
        for host, explicit_password, personal in [('localhost',False,True), ('127.0.0.1',False,True),
                                                   ('127.0.0.1',True,False), ('0.0.0.0',False,False)]:
            env = dict(HOST=host, DATA_DIR=str(self.directory), PORT='0',
                       ADMIN_TOKEN=secrets.token_hex(12) if explicit_password else '')
            with self.subTest(host=host, explicit_password=explicit_password), patch.object(os, 'environ', {**os.environ, **env}), \
                    patch.object(server, 'ThreadingHTTPServer') as http, patch('server.threading.Thread'), \
                    patch('server.signal.signal'), patch('server.os.umask'), patch('builtins.print'):
                server.main()
                self.assertIs(http.return_value.personal_mode, personal)
                self.assertEqual(http.return_value.monitor.account_sync.readers is not None, personal)
