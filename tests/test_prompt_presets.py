"""Exercise the prompt library with isolated storage and local stub generation."""
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib import error, request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
from server import Handler, Monitor, PROMPT, ThreadingHTTPServer
from worker_wait import wait_for_worker
import prompt_store


class PromptTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)
        self.calls = []

    def model(self, config, prompt):
        self.calls.append(prompt)
        return "<svg/>", {}, config["model"]

    def change(self, values, preset=None, action=None):
        return prompt_store.change(self.monitor, values, PROMPT, preset and preset["id"], action)

    def test_old_database_import_rollback_reopen_and_repair(self):
        custom = "  自定义\n保留空格  "
        db = sqlite3.connect(self.path / "monitor.sqlite3")
        self.addCleanup(db.close)
        with db:
            db.execute("CREATE TABLE settings (id INTEGER PRIMARY KEY,value TEXT NOT NULL)")
            db.execute("INSERT INTO settings VALUES(1,?)", (json.dumps({"task_prompt": custom}),))
        with patch("server.install_run_indexes", side_effect=RuntimeError("interrupted")):
            with self.assertRaises(RuntimeError):
                Monitor(self.path)
        self.assertFalse(db.execute("PRAGMA table_info(prompt_presets)").fetchall())
        self.assertEqual(json.loads(db.execute("SELECT value FROM settings").fetchone()[0]), {"task_prompt": custom})
        self.monitor = Monitor(self.path)
        builtin, imported = self.monitor.prompts()
        self.assertTrue(builtin["is_builtin"] and imported["active"])
        self.assertEqual(imported["content"], custom)
        self.assertEqual(Monitor(self.path).prompts(), [builtin, imported])
        other = self.change(dict(name="另一条", content=custom, activate=True))
        self.assertEqual(Monitor(self.path).state()["active_prompt_id"], other["id"])
        with db:
            db.execute("UPDATE settings SET value=json_set(value,'$.active_prompt_id',-1,'$.task_prompt','恢复正文')")
        restored = Monitor(self.path)
        self.assertEqual(restored.state()["task_prompt"], "恢复正文")
        self.assertEqual(len(restored.prompts()), 4)
        self.assertEqual(Monitor(self.path).prompts(), restored.prompts())

    def test_validation_reset_delete_and_stale_edits_are_atomic(self):
        self.monitor = Monitor(self.path)
        builtin, = self.monitor.prompts()
        self.assertEqual(builtin["content"], PROMPT)
        for name, content in [(" ", "x"), ("x"*61, "x"), ("a\nb", "a"), ("x", " \t\n"),
                              ("x", "a"*4001), ("x", "a\0b"), ("x", "\ud800"),
                              (builtin["name"], "x"), (prompt_store.HISTORICAL, "x")]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.change(dict(name=name, content=content, activate=True))
        with self.assertRaises(ValueError):
            self.change(dict(name="不能改名", content="x", revision=1), builtin)
        first = self.change(dict(name=builtin["name"], content="已改", revision=1), builtin)
        self.assertEqual(self.monitor.settings()["task_prompt"], "已改")
        with self.assertRaises(prompt_store.PromptConflict):
            self.change(dict(name=builtin["name"], content="过期", revision=1), builtin)
        with self.assertRaises(prompt_store.PromptConflict):
            self.change(dict(revision=1), builtin, "reset")
        self.change(dict(revision=first["revision"]), builtin, "reset")
        self.assertEqual(self.monitor.settings()["task_prompt"], PROMPT)
        custom = self.change(dict(name=" 范例 ", content="测"*4000, activate=True))
        self.assertEqual(custom["name"], "范例")
        for item, action in [(builtin, "delete"), (custom, "delete"), (custom, "reset")]:
            with self.assertRaises(ValueError):
                self.change(dict(revision=3 if item is builtin else 1), item, action)
        self.assertEqual(self.monitor.state()["task_prompt"], custom["content"])
        self.change({}, builtin, "select")
        updated = self.change(dict(name="新名称", content="新正文", revision=1), custom)
        with self.assertRaises(prompt_store.PromptConflict):
            self.change(dict(revision=1), custom, "delete")
        self.assertFalse(updated["active"])
        self.assertEqual(self.monitor.state()["task_prompt"], PROMPT)
        self.change(dict(revision=2), updated, "delete")
        self.assertEqual(len(self.monitor.prompts()), 1)

    def test_switch_during_preparation_retains_repeat_and_running_snapshot(self):
        entered, release, running, finish = [threading.Event() for _ in range(4)]
        def snapshot():
            entered.set()
            release.wait(4)
            return dict(logged_in=True, account_fingerprint="acct-aaaaaaaaaaaa")
        def generate(config, prompt):
            running.set()
            finish.wait(4)
            return self.model(config, prompt)
        self.monitor = m = Monitor(self.path, model_call=generate)
        builtin, = m.prompts()
        other = self.change(dict(name="第二项", content="下一张"))
        with m.db() as db:
            db.execute("UPDATE nodes SET repeat_count=2")
        with patch.object(m, "codex_snapshot", return_value=dict(logged_in=True)):
            m.start_testing()
        with patch.object(m, "codex_snapshot", side_effect=snapshot):
            worker = threading.Thread(target=m.schedule_once, args=(time.time()+1,))
            worker.start()
            try:
                self.assertTrue(entered.wait(2))
                self.change({}, other, "select")
                release.set()
                self.assertTrue(running.wait(2))
                self.change({}, builtin, "select")
                self.change(dict(revision=1), other, "delete")
            finally:
                release.set()
                finish.set()
                worker.join(4)
                wait_for_worker(m)
            self.assertEqual(len(m.scheduled_queue), 1)
            self.assertTrue(m.settings()["enabled"])
            self.assertTrue(m.schedule_once(m.settings()["next_run"] + 1))
            wait_for_worker(m)
        self.assertEqual(self.calls, ["下一张", PROMPT])
        self.assertFalse(m.scheduled_queue)
        with m.db() as db:
            row = db.execute("SELECT prompt_id,prompt_name,prompt FROM runs ORDER BY id LIMIT 1").fetchone()
            self.assertEqual(tuple(row), (None, "第二项", "下一张"))

    def test_history_search_grouping_and_guest_keep_submission_snapshot(self):
        self.monitor = m = Monitor(self.path, model_call=self.model)
        m.save(dict(protocol="chat", base_url="https://example.org/v1", api_key="fixture", guest_enabled=True))
        a = self.change(dict(name="A 作品", content="第一稿", activate=True))
        run_id = m.run_once()
        wait_for_worker(m)
        config, published = m.prepare_guest(dict(protocol="chat", model="test", base_url="https://example.org", api_key="fixture"))
        self.change(dict(name="B 作品", content="第二稿", revision=1), a)
        m.execute_guest(config, published)
        self.assertEqual(self.calls, ["第一稿", "第一稿"])
        with m.db() as db:
            db.executemany("""INSERT INTO runs(started,status,source,model,base_url,effort,protocol,scene,nonce,prompt,prompt_name)
                VALUES (1,'success','manual','test','codex://local','low','codex','','','old',?)""",
                           [("B 作品",)] * 13 + [("",)])
        pages = [m.gallery(group_by="prompt", page=page) for page in (1, 2)]
        self.assertEqual([row["group_key"] for page in pages for row in page["items"]],
                         ["A 作品"] + ["B 作品"] * 13 + [prompt_store.HISTORICAL])
        self.assertEqual(m.history(search="A 作品", selection_only=True)["ids"], [run_id])
        self.assertEqual(m.history(prompt="A 作品")["total"], 1)
        self.assertEqual(m.history(prompt=prompt_store.HISTORICAL)["total"], 1)
        self.assertEqual(m.history(prompt="B 作品", selection_only=True)["total"], 13)
        self.assertEqual(m.history(prompt="' OR 1=1 --")["total"], 0)
        m.reset_generation_data()
        self.assertEqual(m.state()["active_prompt_name"], "B 作品")
        self.assertEqual(m.state()["task_prompt"], "第二稿")

    def test_http_authorization_and_legacy_settings_cannot_overwrite_selection(self):
        http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        http.monitor = Monitor(self.path, model_call=self.model)
        http.personal_mode = True
        worker = threading.Thread(target=http.serve_forever, args=(.02,))
        worker.start()
        self.addCleanup(http.server_close)
        self.addCleanup(worker.join, 3)
        self.addCleanup(http.shutdown)
        client = request.build_opener(request.ProxyHandler({}))
        def call(path, body=None, status=200):
            data = None if body is None else json.dumps(body).encode()
            req = request.Request(f"http://127.0.0.1:{http.server_port}/api/{path}", data,
                                  {"Content-Type":"application/json"})
            try:
                response = client.open(req, timeout=4)
            except error.HTTPError as exc:
                response = exc
            with response:
                self.assertEqual(response.status, status, path)
                return json.load(response)
        route = "admin/prompts"
        old = call("state")["task_prompt"]
        custom = call(route, dict(name="选中", content="另一条", activate=True), 201)
        call(route, dict(name="未发布", content="私有草稿"), 201)
        self.assertEqual(len(call(route)), 3)
        self.assertNotIn("content", call("state")["prompts"][1])
        call("admin/settings", dict(task_prompt=old, timeout_seconds=180), 409)
        self.assertNotEqual(call("admin/settings")["timeout_seconds"], 180)
        call("admin/settings", dict(timeout_seconds=180))
        call("admin/settings", dict(active_prompt_id=1), 400)
        path = f"{route}/{custom['id']}"
        call(path, dict(name="更名", content="新版", revision=1))
        call(path, dict(name="过期", content="旧版", revision=1), 409)
        self.assertEqual(call("state")["task_prompt"], "新版")
        call(route + "/1/select", {})
        call(path + "/delete", dict(revision=2))
        call(route + "/3/delete", dict(revision=1))
        call("admin/settings", dict(task_prompt="已删除的旧草稿"), 409)
        large = call(route, dict(name="未发布", content="🚲"*4000), 201)
        self.assertEqual(len(large["content"]), 4000)
        self.assertEqual(call("state")["task_prompt"], old)
        http.personal_mode = False
        public = call("state")
        self.assertNotIn("prompts", public)
        self.assertNotIn("未发布", str(public))
        self.assertNotIn("🚲", str(public))
        call(route, status=401)
        call(route, {"name":"匿名", "content":"x"}, 401)
        call(route + "/1/select", {}, 401)
