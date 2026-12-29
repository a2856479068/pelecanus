"""Prompt library and immutable run snapshots in the monitor database."""
import json
import sqlite3
import time

BUILTIN = "默认鹈鹕骑行"
HISTORICAL = "历史提示词"


class PromptConflict(ValueError):
    pass


def validate_content(content):
    if (not isinstance(content, str) or not content.strip() or len(content) > 4000
            or "\x00" in content or any(0xD800 <= ord(c) <= 0xDFFF for c in content)):
        raise ValueError("提示词必须为 1–4000 个字符，且不能全为空白")
    return content


def validate_name(name):
    if not isinstance(name, str) or not 1 <= len(name.strip()) <= 60 or any(
            ord(c) < 32 or 0xD800 <= ord(c) <= 0xDFFF for c in name):
        raise ValueError("请输入 1–60 字符的预设名称")
    if name.strip() == HISTORICAL:
        raise ValueError("请使用其他名称，“历史提示词”用于旧记录")
    return name.strip()


def _insert(db, name, content, builtin=False):
    now = time.time()
    return db.execute(
        "INSERT INTO prompt_presets(name,content,is_builtin,created,updated) VALUES (?,?,?,?,?)",
        (name, content, int(builtin), now, now)).lastrowid


def migrate(db, config, default):
    db.execute("""CREATE TABLE IF NOT EXISTS prompt_presets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE CHECK(length(trim(name)) BETWEEN 1 AND 60),
        content TEXT NOT NULL CHECK(length(trim(content)) > 0 AND length(content) <= 4000),
        is_builtin INTEGER NOT NULL DEFAULT 0 CHECK(is_builtin IN (0,1)),
        created REAL NOT NULL, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
        updated REAL NOT NULL)""")
    db.execute("CREATE UNIQUE INDEX IF NOT EXISTS one_builtin_prompt ON prompt_presets(is_builtin) WHERE is_builtin=1")
    for table in ("runs", "node_groups"):
        columns = {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
        if "prompt_id" not in columns:
            db.execute(f"ALTER TABLE {table} ADD COLUMN prompt_id INTEGER REFERENCES prompt_presets(id) ON DELETE SET NULL")
        if table == "runs" and "prompt_name" not in columns:
            db.execute("ALTER TABLE runs ADD COLUMN prompt_name TEXT NOT NULL DEFAULT ''")
    db.execute("CREATE INDEX IF NOT EXISTS runs_prompt ON runs(prompt_id)")
    db.execute("CREATE INDEX IF NOT EXISTS runs_prompt_name ON runs(prompt_name,id)")
    if not db.execute("SELECT 1 FROM prompt_presets WHERE is_builtin=1").fetchone():
        _insert(db, BUILTIN, default, True)
    active = config.get("active_prompt_id")
    if type(active) is int and 0 < active < 2**63:
        row = db.execute("SELECT content FROM prompt_presets WHERE id=?", (active,)).fetchone()
        if row:
            config["task_prompt"] = row[0]
            return
    saved = validate_content(config["task_prompt"])
    match = db.execute("SELECT id FROM prompt_presets WHERE content=? ORDER BY is_builtin DESC,id LIMIT 1",
                       (saved,)).fetchone()
    if match:
        config["active_prompt_id"] = match[0]
    else:
        name, suffix = "原自定义提示词", 2
        while db.execute("SELECT 1 FROM prompt_presets WHERE name=?", (name,)).fetchone():
            name, suffix = f"原自定义提示词 {suffix}", suffix + 1
        config["active_prompt_id"] = _insert(db, name, saved)


def _record(row, active_id):
    return dict(row, is_builtin=bool(row["is_builtin"]), active=row["id"] == active_id)


def presets(db, active_id, *, summary=False):
    fields = "id,name,is_builtin,revision" if summary else "*"
    return [_record(row, active_id) for row in db.execute(
        f"SELECT {fields} FROM prompt_presets ORDER BY is_builtin DESC,id")]


def save_legacy(db, config, *, http):
    active = config["active_prompt_id"]
    row = db.execute("SELECT * FROM prompt_presets WHERE id=?", (active,)).fetchone()
    if config["task_prompt"] == row["content"]:
        return
    if http and (not row["is_builtin"] or row["revision"] != 1
                 or db.execute("SELECT seq FROM sqlite_sequence WHERE name='prompt_presets'").fetchone()[0] != 1):
        raise PromptConflict("请刷新页面，在提示词预设中保存正文")
    db.execute("UPDATE prompt_presets SET content=?,updated=?,revision=revision+1 WHERE id=?",
               (config["task_prompt"], time.time(), active))


def _apply(db, values, prompt_id, action, active_id, default):
    if prompt_id is None:
        if set(values) - {"name", "content", "activate"} or type(values.get("activate", False)) is not bool:
            raise ValueError("新建预设字段不正确")
        return _insert(db, validate_name(values.get("name")), validate_content(values.get("content")))
    row = db.execute("SELECT * FROM prompt_presets WHERE id=?", (prompt_id,)).fetchone()
    if not row:
        raise PromptConflict("该预设已被删除，请重新选择或另存副本")
    if action == "select":
        if values:
            raise ValueError("切换预设无需额外参数")
        return prompt_id
    if type(values.get("revision")) is not int or values["revision"] != row["revision"]:
        raise PromptConflict("预设已更改，请重新载入或将草稿另存副本")
    if action in ("reset", "delete") and set(values) != {"revision"}:
        raise ValueError("预设操作字段不正确")
    if action == "delete":
        if row["is_builtin"] or active_id == prompt_id:
            raise ValueError("内置预设和当前预设不能删除")
        db.execute("DELETE FROM prompt_presets WHERE id=?", (prompt_id,))
        return None
    if action == "reset":
        if not row["is_builtin"]:
            raise ValueError("仅内置预设可恢复默认")
        name, content = BUILTIN, default
    else:
        if set(values) != {"name", "content", "revision"}:
            raise ValueError("预设字段不正确")
        name, content = validate_name(values["name"]), validate_content(values["content"])
        if row["is_builtin"] and name != BUILTIN:
            raise ValueError("内置预设名称不能修改")
    db.execute("UPDATE prompt_presets SET name=?,content=?,updated=?,revision=revision+1 WHERE id=?",
               (name, content, time.time(), prompt_id))
    return prompt_id


def change(monitor, values, default, prompt_id=None, action=None):
    with monitor.lock, monitor.db() as db:
        db.execute("BEGIN IMMEDIATE")
        config = json.loads(db.execute("SELECT value FROM settings WHERE id=1").fetchone()[0])
        active_id = config["active_prompt_id"]
        try:
            changed = _apply(db, values, prompt_id, action, active_id, default)
        except sqlite3.IntegrityError as exc:
            if exc.sqlite_errorcode == sqlite3.SQLITE_CONSTRAINT_UNIQUE:
                raise ValueError("预设名称已存在，请使用其他名称") from None
            raise
        if changed is None:
            return {"deleted": 1}
        row = db.execute("SELECT * FROM prompt_presets WHERE id=?", (changed,)).fetchone()
        if action == "select" or values.get("activate") or active_id == changed:
            active_id = changed
            config.update(active_prompt_id=changed, task_prompt=row["content"])
            monitor.store_settings(db, config)
        return _record(row, active_id)
