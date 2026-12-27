"""Public-page management uses fixture records, never real account requests."""
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from http.cookiejar import CookieJar
from urllib import error, request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from server import Handler, Monitor, ThreadingHTTPServer

HTML = '<html><body><canvas></canvas></body></html>'
SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>'
ACCOUNT = 'acct-aaaaaaaaaaaa'


class PublicCleanupTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.monitor = Monitor(folder.name)

    def seed(self, status='error', output='', svg='', library='', favorite=False,
             tests=None, account=ACCOUNT):
        with self.monitor.db() as db:
            rid = db.execute('''INSERT INTO runs
                (started,status,source,model,base_url,effort,protocol,scene,nonce,prompt,
                 output,svg,favorite,tests,account_fingerprint)
                VALUES (?,?,'scheduled','fixture','','low','codex','','','',?,?,?,?,?)''',
                (time.time(), status, output, svg, int(favorite), json.dumps(tests or {}), account)).lastrowid
            if library:
                db.execute('INSERT INTO image_library(run_id,svg,created) VALUES (?,?,?)', (rid, library, time.time()))
            return rid

    def test_only_finished_previewless_records_removed_and_stats_unchanged(self):
        removed = {self.seed(status=status, output='no image') for status in ('error','cancelled','success','passed','invalid')}
        removed.add(self.seed(favorite=True))
        kept = {self.seed(status='running'), self.seed(status='queued'),
                self.seed(output=HTML, favorite=True), self.seed(svg=SVG), self.seed(library=SVG, favorite=True),
                self.seed(tests={'legacy':{'output':HTML}})}
        with self.monitor.db() as db:
            config = json.loads(db.execute('SELECT value FROM settings WHERE id=1').fetchone()[0])
            config['consecutive_failures'] = 1
            self.monitor.store_settings(db, config)
        before = self.monitor.stats()
        result = self.monitor.cleanup_empty_runs()
        self.assertEqual(set(result['ids']), removed)
        self.assertEqual(result['deleted'], len(removed))
        with self.monitor.db() as db:
            self.assertEqual({r[0] for r in db.execute('SELECT id FROM runs')}, kept)
        self.assertEqual(self.monitor.stats(), before)
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 1)
        self.assertEqual(self.monitor.cleanup_empty_runs(), {'ids':[], 'deleted':0})

    def test_cleanup_covers_all_accounts_including_unattributed_history(self):
        a = self.seed()
        b = self.seed(account='acct-bbbbbbbbbbbb')
        legacy = self.seed(account='')
        self.assertEqual(set(self.monitor.cleanup_empty_runs()['ids']), {a, b, legacy})
        with self.monitor.db() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM runs').fetchone()[0], 0)

    def test_final_server_check_preserves_active_and_newly_completed_output(self):
        active, complete = self.seed(), self.seed()
        with self.monitor.db() as db:
            db.execute("UPDATE runs SET status='running' WHERE id=?", (active,))
            db.execute('UPDATE runs SET output=? WHERE id=?', (HTML, complete))
        self.assertEqual(self.monitor.cleanup_empty_runs()['deleted'], 0)

    def test_large_cleanup_does_not_limit_to_one_page_or_sql_parameter_batch(self):
        with self.monitor.db() as db:
            db.executemany('''INSERT INTO runs (started,status,source,model,base_url,effort,protocol,scene,nonce,prompt)
                VALUES (?,'error','scheduled','fixture','','low','codex','','','')''', [(time.time(),)] * 1105)
        before = self.monitor.stats()
        self.assertEqual(self.monitor.cleanup_empty_runs()['deleted'], 1105)
        self.assertEqual(self.monitor.stats(), before)

    def test_failed_cleanup_rechecks_count_and_keeps_other_outcomes_and_favorites(self):
        cleanup = self.monitor.cleanup_failed_runs
        kept = {self.seed(status=status) for status in ('success','passed','invalid','cancelled','running','queued')}
        protected = self.seed()
        kept.add(protected)
        failed = {self.seed(), self.seed(account=''), self.seed(account='acct-bbbbbbbbbbbb')}
        count = cleanup(preview=True)['count']
        self.assertEqual(count, 4)
        self.monitor.set_favorite(protected, True)
        for stale in (count, None, True, 0):
            with self.assertRaises(ValueError):
                cleanup(expected=stale)
        self.assertEqual(self.monitor.history()['total'], len(failed | kept))
        with self.monitor.db() as db:
            config = json.loads(db.execute('SELECT value FROM settings WHERE id=1').fetchone()[0])
            config['consecutive_failures'] = 1
            self.monitor.store_settings(db, config)
        before = self.monitor.stats()
        self.assertEqual(set(cleanup(expected=3)['ids']), failed)
        self.assertEqual(cleanup(preview=True)['count'], 0)
        self.assertEqual({r['id'] for r in self.monitor.history()['items']}, kept)
        self.assertEqual(self.monitor.stats(), before)
        self.assertEqual(self.monitor.settings()['consecutive_failures'], 1)

    def test_cleanup_http_requires_auth_and_same_origin(self):
        self.monitor.setup_password('test-password')
        rid = self.seed()
        other = self.seed(account='acct-bbbbbbbbbbbb')
        http = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        http.monitor = self.monitor
        thread = threading.Thread(target=http.serve_forever)
        thread.start()
        client = request.build_opener(request.ProxyHandler({}), request.HTTPCookieProcessor(CookieJar()))
        base = f'http://127.0.0.1:{http.server_port}'
        def post(path, values, origin=None):
            headers = {'Content-Type':'application/json'}
            if origin:
                headers['Origin'] = origin
            return client.open(request.Request(base + path, json.dumps(values).encode(), headers), timeout=3)
        try:
            failed = '/api/admin/runs/cleanup-failed'
            with self.assertRaises(error.HTTPError) as denied:
                client.open(base + failed, timeout=3)
            self.assertEqual(denied.exception.code, 401)
            with self.assertRaises(error.HTTPError) as denied:
                post(failed, {'expected':2})
            self.assertEqual(denied.exception.code, 401)
            with self.assertRaises(error.HTTPError) as denied:
                post('/api/admin/runs/cleanup', {})
            self.assertEqual(denied.exception.code, 401)
            with post('/api/auth/login', {'password':'test-password'}):
                pass
            with self.assertRaises(error.HTTPError) as denied:
                post('/api/admin/runs/cleanup', {}, 'https://other.example')
            self.assertEqual(denied.exception.code, 403)
            with self.assertRaises(error.HTTPError) as denied:
                post(failed, {'expected':2}, 'https://other.example')
            self.assertEqual(denied.exception.code, 403)
            with client.open(base + failed, timeout=3) as response:
                self.assertEqual(json.load(response), {'count':2})
            with self.assertRaises(error.HTTPError) as denied:
                post(failed, {'expected':1})
            self.assertEqual(denied.exception.code, 400)
            with post('/api/admin/runs/cleanup', {'account':ACCOUNT}) as response:
                result = json.load(response)
                self.assertEqual(set(result['ids']), {rid, other})
                self.assertEqual(result['deleted'], 2, 'Old-page account filters cannot limit cleanup')
            rid = self.seed()
            with post(failed, {'expected':1}) as response:
                self.assertEqual(json.load(response), {'deleted':1, 'ids':[rid]})
        finally:
            http.shutdown()
            thread.join(3)
            http.server_close()


if __name__ == '__main__':
    unittest.main()
