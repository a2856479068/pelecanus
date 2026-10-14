from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch, Mock
from urllib import request, error

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import gif_export
from server import Monitor, Handler, ThreadingHTTPServer

SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><rect width="400" height="200" fill="white"/><circle id="dot" cx="50" cy="100" r="30" fill="red"/></svg>'
HTML = '<!doctype html><html><body style="margin:0">' + SVG + '</body></html>'


class GIFExportTests(unittest.TestCase):
    def test_parallel_export_is_rejected_without_starting_another_browser(self):
        with patch.object(gif_export, '_export_slot', threading.BoundedSemaphore(1)):
            gif_export._export_slot.acquire()
            with patch.object(gif_export.subprocess, 'Popen') as process:
                with self.assertRaises(gif_export.GIFExportBusy):
                    gif_export.export_gif(HTML)
                process.assert_not_called()

    def test_timed_out_worker_is_stopped_and_slot_and_files_are_released(self):
        process = Mock()
        process.wait.side_effect = subprocess.TimeoutExpired('fixture', 1)
        paths = []
        def launch(args, **kwargs):
            paths.append(Path(kwargs['cwd']))
            self.assertTrue(Path(args[2]).is_file())
            return process
        with patch.object(gif_export.subprocess, 'Popen', side_effect=launch), patch.object(gif_export, 'stop_process') as stop:
            with self.assertRaisesRegex(gif_export.GIFExportError, '超时'):
                gif_export.export_gif(HTML)
            stop.assert_called_once_with(process)
        self.assertTrue(all(not path.exists() for path in paths))
        self.assertTrue(gif_export._export_slot.acquire(blocking=False))
        gif_export._export_slot.release()

    def test_worker_start_failure_is_actionable_and_releases_slot(self):
        with patch.object(gif_export.subprocess, 'Popen', side_effect=OSError('private/path')):
            with self.assertRaisesRegex(gif_export.GIFExportError, 'Python 环境') as exc:
                gif_export.export_gif(HTML)
            self.assertNotIn('private/path', str(exc.exception))
        self.assertTrue(gif_export._export_slot.acquire(blocking=False))
        gif_export._export_slot.release()

    def test_http_export_requires_login_and_preserves_source_and_statistics(self):
        with tempfile.TemporaryDirectory() as folder:
            monitor = Monitor(folder)
            monitor.setup_password('fixture-password')
            token = monitor.login('fixture-password')
            with monitor.db() as db:
                row = db.execute("""INSERT INTO runs (started,finished,status,source,model,base_url,effort,protocol,scene,nonce,prompt,output,svg)
                    VALUES (1,2,'success','manual','fixture','codex://local','low','codex','','','fixture',?,?)""", (HTML, SVG))
                rid = row.lastrowid
            before = monitor.stats()
            server = ThreadingHTTPServer(('127.0.0.1',0),Handler)
            server.monitor = monitor
            thread = threading.Thread(target=server.serve_forever,daemon=True)
            thread.start()
            def export(auth=True, identifier=rid):
                headers = {'Content-Type':'application/json'}
                if auth:
                    headers['Authorization'] = 'Bearer ' + token
                return request.urlopen(request.Request(f'http://127.0.0.1:{server.server_port}/api/admin/runs/{identifier}/gif', b'{}', headers))
            try:
                with patch('server.export_gif', return_value=b'GIF89a-fixture') as render:
                    with self.assertRaises(error.HTTPError) as denied:
                        export(False)
                    self.assertEqual(denied.exception.code, 401)
                    denied.exception.close()
                    render.assert_not_called()
                    with export() as response:
                        self.assertEqual(response.headers.get_content_type(), 'image/gif')
                        self.assertIn('attachment;', response.headers['Content-Disposition'])
                        self.assertIn('.gif"', response.headers['Content-Disposition'])
                        self.assertEqual(response.read(), b'GIF89a-fixture')
                    render.assert_called_once_with(HTML)
                    with self.assertRaises(error.HTTPError) as missing:
                        export(identifier=rid+1)
                    self.assertEqual(missing.exception.code, 404)
                    missing.exception.close()
                with patch('server.export_gif', side_effect=gif_export.GIFExportBusy('busy')):
                    with self.assertRaises(error.HTTPError) as busy:
                        export()
                    self.assertEqual(busy.exception.code, 409)
                    busy.exception.close()
                self.assertEqual(monitor.stats(),before)
                with monitor.db() as db:
                    self.assertEqual(db.execute('SELECT output FROM runs WHERE id=?',(rid,)).fetchone()[0],HTML)
            finally:
                server.shutdown(); server.server_close(); thread.join()


if __name__ == '__main__':
    unittest.main()
