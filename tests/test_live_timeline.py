"""Live polls are incremental. Keep the full API and the paged views consistent."""
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib import request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
from server import Handler, Monitor, ThreadingHTTPServer, extract_html
from worker_wait import wait_for_worker


class LiveTimelineTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.monitor = Monitor(self.folder.name)

    def seed(self, started, status="passed", svg="", library=False):
        with self.monitor.db() as db:
            rid = db.execute("""INSERT INTO runs
                (started,finished,status,source,model,base_url,effort,protocol,scene,nonce,prompt,
                 output,svg,group_id,account_label)
                VALUES (?,?,?,'manual','model','codex://local','low','codex','','','prompt',
                        ?,?,1,'private account')""",
                (started, started + .1, status, "<html>" + "x"*32000 + "</html>", svg)).lastrowid
            if library:
                db.execute("INSERT INTO image_library(run_id,svg,created) VALUES (?,'<svg/>',?)", (rid, started))
        return rid

    def test_http_poll_never_parses_documents_or_exposes_account(self):
        rid = self.seed(time.time()-10, library=True)
        http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(http.server_close)
        http.monitor = self.monitor
        thread = threading.Thread(target=http.serve_forever, args=(.02,))
        thread.start()
        self.addCleanup(thread.join, 3)
        self.addCleanup(http.shutdown)
        client = request.build_opener(request.ProxyHandler({}))

        def poll(tag=None):
            headers = {} if tag is None else {"X-Pelican-Timeline": tag}
            req = request.Request(f"http://127.0.0.1:{http.server_port}/api/state", headers=headers)
            with client.open(req, timeout=3) as response:
                self.assertEqual(response.headers["Cache-Control"], "no-store")
                return json.load(response)

        full = poll()["timeline"][0]
        self.assertTrue(full["has_html"] and full["has_svg"])
        with patch("server.extract_html", side_effect=AssertionError("poll read a document")):
            first = poll("initial")
            item = first["timeline"][0]
            self.assertEqual(item["id"], rid)
            self.assertEqual(item["status"], "success")
            self.assertIn("local_times", item)
            for key in ("output", "prompt", "svg", "account_label", "base_url", "account_fingerprint"):
                self.assertNotIn(key, item)
            unchanged = poll(first["timeline_tag"])
            self.assertNotIn("timeline", unchanged)
            self.assertEqual(unchanged["timeline_tag"], first["timeline_tag"])
            self.assertIn("server_time", unchanged)
            self.assertEqual(unchanged["stats"], first["stats"])
            self.assertEqual(poll("unrecognized")["timeline"], first["timeline"])

    def test_invalidate_after_commit_rollback_delete_and_restart(self):
        poll = self.monitor.state
        tag = poll("initial")["timeline_tag"]
        rid = self.seed(time.time()-10, "running")
        running = poll(tag)
        self.assertEqual(running["running"], rid)
        tag = running["timeline_tag"]
        with self.monitor.db() as db:
            db.execute("UPDATE runs SET status='success'")
            db.rollback()
        self.assertNotIn("timeline", poll(tag))
        with self.monitor.db() as db:
            db.execute("UPDATE runs SET status='invalid'")
        done = poll(tag)
        self.assertEqual(done["timeline"][0]["status"], "success")
        self.monitor.set_favorite(rid, True)
        favorite = poll(done["timeline_tag"])
        self.assertTrue(favorite["timeline"][0]["favorite"])
        self.monitor.set_favorite(rid, False)
        self.monitor.delete_runs([rid])
        removed = poll(favorite["timeline_tag"])
        self.assertEqual(removed["timeline"], [])
        self.assertEqual(removed["stats"]["success"], 1)
        restarted = Monitor(self.folder.name)
        self.assertIn("timeline", restarted.state(removed["timeline_tag"]))

    def test_failed_upgrade_rolls_back_schema_and_in_progress_record(self):
        rid = self.seed(time.time()-10, "running")
        with self.monitor.db() as db:
            db.execute("ALTER TABLE runs DROP COLUMN favorite")
        with patch("server.install_run_indexes", side_effect=RuntimeError("interrupted")):
            with self.assertRaisesRegex(RuntimeError, "interrupted"):
                Monitor(self.folder.name)
        with self.monitor.db() as db:
            self.assertNotIn("favorite", {r[1] for r in db.execute("PRAGMA table_info(runs)")})
            self.assertEqual(db.execute("SELECT status FROM runs WHERE id=?", (rid,)).fetchone()[0], "running")
        restarted = Monitor(self.folder.name)
        self.assertEqual(restarted.stats()["failed"], 1)
        self.assertFalse(restarted.gallery()["items"][0]["favorite"])

    def test_window_rolls_without_any_writes(self):
        now = 1800000000
        self.seed(now-86400)
        self.seed(now-10, "cancelled")
        with patch("server.time.time", return_value=now) as clock:
            first = self.monitor.state("initial")
            self.assertEqual(first["stats"]["total"], 1)
            self.assertEqual(len(first["timeline"]), 2)
            clock.return_value += .01
            later = self.monitor.state(first["timeline_tag"])
            self.assertEqual(later["stats"]["total"], 0)
            self.assertEqual([r["status"] for r in later["timeline"]], ["cancelled"])

    def test_state_uses_one_read_transaction_per_poll(self):
        self.seed(time.time()-1)
        with patch.object(self.monitor, "db", wraps=self.monitor.db) as connect:
            first = self.monitor.state("initial", include_prompts=True)
            self.assertEqual(connect.call_count, 1)
            unchanged = self.monitor.state(first["timeline_tag"], include_prompts=True)
            self.assertEqual(connect.call_count, 2)
        self.assertEqual(first["stats"], unchanged["stats"])
        self.assertEqual(first["groups"], unchanged["groups"])
        self.assertNotIn("timeline", unchanged)
        self.assertNotIn("api_key", json.dumps(unchanged))

    def test_list_pages_skip_documents_after_upgrade_and_after_generation(self):
        rid = self.seed(time.time()-1, library=True)
        legacy = self.seed(time.time()-2)
        with self.monitor.db() as db:
            db.execute("UPDATE runs SET output='', tests=? WHERE id=?",
                       (json.dumps({"old": {"output": "<html>legacy</html>"}}), legacy))
        m = Monitor(self.folder.name, model_call=lambda *_: ("<html>new</html>", {}, "fixture"))
        m.save(dict(protocol="chat", base_url="https://example.com/v1", api_key="fixture", model="test"))
        new = m.run_once()
        wait_for_worker(m)
        with patch("server.run_output", side_effect=AssertionError("read an indexed document")):
            m.set_favorite(rid, True)
            for rows in (m.runs(), m.state()["timeline"], m.gallery(group_by="date")["items"], m.history()["items"]):
                self.assertEqual([row["id"] for row in rows], [new, legacy, rid])
                self.assertTrue(all(row["has_html"] for row in rows))
                self.assertTrue(rows[-1]["has_svg"])
                self.assertFalse(any({"output", "tests", "svg", "prompt", "indexed_html"} & row.keys() for row in rows))
            self.assertEqual(m.cleanup_empty_runs()["deleted"], 0)
            Monitor(self.folder.name)
        with m.db() as db:
            db.execute("UPDATE runs SET output='changed', tests='{}' WHERE id=?", (legacy,))
        self.assertFalse(m.history()["items"][1]["has_html"])
        self.assertEqual(m.cleanup_empty_runs()["ids"], [legacy])
        m.delete_runs([new])
        with m.db() as db:
            self.assertEqual([row[0] for row in db.execute("SELECT run_id FROM run_previews")], [rid])

    def test_html_extraction_keeps_the_first_document_intact(self):
        first = "<!DOCTYPE HTML>\n<HTML lang='zh'><body>one</body></HTML >"
        self.assertEqual(extract_html("prefix " + first + "<html>two</html>"), first)
        self.assertEqual(extract_html("<html>" * 10000), "")
        self.assertEqual(extract_html("<htmlish>other</html>"), "")

    def test_unreadable_legacy_output_does_not_block_startup_or_get_cleaned(self):
        rid = self.seed(time.time()-1)
        with self.monitor.db() as db:
            db.execute("UPDATE runs SET output='',tests='{',usage='{' WHERE id=?", (rid,))
        m = Monitor(self.folder.name)
        self.assertEqual(m.history()["items"][0]["usage"], {})
        self.assertEqual(m.cleanup_empty_runs()["deleted"], 0)
        self.assertEqual(m.gallery()["total"], 1)

    def test_gallery_svg_selection_and_paging_consider_legacy_and_library_assets(self):
        ids = [self.seed(time.time()-i, svg="<svg/>" if i%2 else "", library=i%2==0) for i in range(15)]
        blank = self.seed(time.time())
        self.seed(time.time(), "cancelled", library=True)
        self.monitor.set_favorite(ids[1], True)
        gallery = self.monitor.gallery
        self.assertEqual(gallery(has_svg="no", selection_only=True)["ids"], [blank])
        self.assertEqual(gallery(has_svg="yes", selection_only=True)["ids"], [i for i in reversed(ids) if i != ids[1]])
        for group in ("none", "model", "loop_group", "node"):
            pages = [gallery(page=p, group_by=group, has_svg="yes") for p in (1, 2)]
            self.assertEqual([r["id"] for p in pages for r in p["items"] if r["has_svg"]], ids[::-1])
            self.assertEqual([p["total"] for p in pages], [15, 15])


if __name__ == "__main__":
    unittest.main()
