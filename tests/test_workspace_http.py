"""Load the actual workspace and guest assets from a temporary local server."""
from html.parser import HTMLParser
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from urllib import request


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app"))
from server import Handler, Monitor, ThreadingHTTPServer
from local_runtime import discard_post_body


class WorkspaceAssets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = set()

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag in ("link", "script", "img"):
            location = attributes.get("src") or attributes.get("href")
            if location:
                self.paths.add(location)


class EarlyResponseTests(unittest.TestCase):
    def test_rejections_reply_before_discarding_a_small_unparsed_body(self):
        for authenticated, content_type, origin, expected in (
                (False, "application/json", None, 401),
                (True, "text/plain", None, 415),
                (True, "application/json", "http://example.invalid", 403)):
            with self.subTest(status=expected):
                handler = object.__new__(Handler)
                handler.path = "/api/admin/prompts/1/select"
                handler.authorized = lambda: authenticated
                handler.headers = {"Content-Length":"2", "Content-Type":content_type, "Origin":origin}
                handler.rfile = io.BytesIO(b"{}")
                handler.connection = Mock()
                handler.send = Mock(side_effect=lambda *a, **kw: self.assertEqual(handler.rfile.tell(), 0))
                handler.do_POST()
                self.assertEqual(handler.send.call_args.kwargs["status"], expected)
                self.assertEqual(handler.rfile.tell(), 2)
                self.assertTrue(handler.close_connection)

    def test_discard_is_bounded_by_both_time_and_declared_length(self):
        connection, stream = Mock(), Mock()
        for length in (None, "bad", "-1", "50000"):
            discard_post_body(connection, stream, length)
        stream.read1.assert_not_called()
        stream.read1.return_value = b"{"
        with patch("local_runtime.time.monotonic", side_effect=[1, 1.25, 1.51]):
            discard_post_body(connection, stream, "2")
        stream.read1.assert_called_once_with(2)
        connection.settimeout.assert_called_once_with(.25)


class WorkspaceHTTPTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.monitor = Monitor(folder.name, model_call=lambda *_: self.fail("unexpected generation"))
        http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        http.monitor = self.monitor
        self.addCleanup(http.server_close)
        worker = threading.Thread(target=http.serve_forever, args=(.02,))
        worker.start()
        self.addCleanup(worker.join, 3)
        self.addCleanup(http.shutdown)
        self.origin = f"http://127.0.0.1:{http.server_port}"
        self.client = request.build_opener(request.ProxyHandler({}))

    def get(self, path):
        return self.client.open(self.origin + path, timeout=3)

    def test_all_workspace_assets_resolve_from_the_explicit_allowlist(self):
        assets = WorkspaceAssets()
        with self.get("/") as response:
            assets.feed(response.read().decode())
        self.assertTrue({"/app.js", "/details.js", "/guests.js", "/ui.css"} <= assets.paths)
        types = {".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml"}
        for path in sorted(assets.paths):
            with self.subTest(path=path), self.get(path) as response:
                source = ROOT / "app" / "web" / path.lstrip("/")
                self.assertEqual(response.headers.get_content_type(), types[source.suffix])
                self.assertEqual(response.read(), source.read_bytes())

    def test_guest_summary_omits_bodies_and_keeps_individual_reads_compatible(self):
        now = time.time()
        html = "<html><body>" + "text" * 16000 + "</body></html>"
        item = dict(id="a"*24, status="success", submitted=now, finished=now, model="fixture",
                    prompt="sample prompt", output=html, svg="<svg/>")
        queued = dict(id="b"*24, status="queued", submitted=now-2, model="test")
        with self.monitor.db() as db:
            db.executemany("INSERT INTO guest_results VALUES (?,?,?)",
                           [(job["id"], job["submitted"], json.dumps(job)) for job in (item, queued)])
        path = "/api/guest/results"
        with self.get(path + "?summary=1") as response:
            self.assertLess(int(response.headers["Content-Length"]), 2048)
            summary, pending = json.load(response)
        self.assertTrue(summary["has_html"] and summary["has_svg"])
        self.assertEqual(pending["queue_position"], 1)
        self.assertFalse({"output", "prompt", "svg", "tests"} & summary.keys())
        with self.get(path + "/" + item["id"] + "?summary=1") as response:
            self.assertEqual(json.load(response), summary)
        with self.get(path + "/" + item["id"]) as response:
            detail = json.load(response)
        with self.get(path) as response:
            self.assertEqual(json.load(response)[0], detail)
        self.assertEqual((detail["output"], detail["prompt"]), (html, item["prompt"]))
        self.assertEqual(self.monitor.stats()["total"], 0)


if __name__ == "__main__":
    unittest.main()
