"""Group membership, per-round progress and edits to pending rows."""
from collections import Counter
import hashlib
import json
import sqlite3
import time


def read_groups(db):
    groups = db.execute("SELECT id,name,enabled,created,interval_seconds FROM node_groups ORDER BY id").fetchall()
    members = db.execute("""SELECT id,group_id,name,model,effort,protocol,repeat_count FROM nodes
        WHERE group_id IS NOT NULL AND enabled=1 ORDER BY group_id,group_position,id""")
    result = {row["id"]: dict(row, enabled=bool(row["enabled"]), members=[]) for row in groups}
    for row in members:
        member = dict(row, enabled=True)
        result[member.pop("group_id")]["members"].append(member)
    for group in result.values():
        group["revision"] = hashlib.sha256(json.dumps(group, sort_keys=True).encode()).hexdigest()[:24]
    return result


class Round:
    """A submitted repeat stays consumed even when its run is cancelled or deleted."""
    def __init__(self):
        self.pending = []
        self.submitted = Counter()

    def clear(self):
        self.pending.clear()
        self.submitted.clear()

    def remaining(self, rows):
        return [row["id"] for row in rows
                for _ in range(row["repeat_count"] - self.submitted[row["id"]])]

    def advance(self, node_id):
        if not self.pending or self.pending[0] != node_id:
            raise ValueError("待执行模型已更新")
        self.pending.pop(0)
        self.submitted[node_id] += 1


def edit_state(monitor, config, running):
    if not (config["enabled"] or monitor.preparing or monitor.run_cancellations or running):
        return None
    current = monitor.preparing_node_id if monitor.preparing else running["node_id"] if running else None
    locked = list(monitor.schedule_round.submitted) if config["enabled"] else []
    if current is not None and current not in locked:
        locked.append(current)
    stopping = (bool(monitor.preparing and monitor.preparing.is_set())
                or any(event.is_set() for event in monitor.run_cancellations.values()))
    return dict(group_id=config["active_group_id"], locked_ids=locked, current_node_id=current,
                preparing=bool(monitor.preparing), stopping=stopping)


def validate_live_edit(policy, old, name, enabled, interval, pairs, submitted_count):
    if policy["stopping"]:
        raise ValueError("正在停止生成，请等待任务结束后再保存")
    if name != old["name"] or enabled != old["enabled"] or interval != old["interval_seconds"]:
        raise ValueError("请先暂停生成，再修改组名、启用状态或生成间隔")
    if len(pairs) != submitted_count:
        raise ValueError("生成期间请勿添加重复的模型与强度组合")
    for position, member in enumerate(old["members"]):
        if member["id"] not in policy["locked_ids"]:
            continue
        if position < len(pairs):
            model, effort, count = pairs[position]
            if ((model, effort) == (member["model"], member["effort"])
                    and count in (None, member["repeat_count"])):
                continue
        raise ValueError("该行已开始执行，请重新载入待执行模型，或暂停后修改已执行行")


def store_members(db, group_id, name, pairs, locked_ids):
    existing = {}
    for row in db.execute("""SELECT id,model,effort,enabled,repeat_count FROM nodes
                             WHERE group_id=? ORDER BY enabled DESC,group_position,id""", (group_id,)):
        key = (row["model"], row["effort"])
        if key in existing and row["enabled"]:
            raise ValueError("组内存在重复的模型与强度，请先检查节点配置")
        existing.setdefault(key, row)
    for position, (model, effort, count) in enumerate(pairs):
        row = existing.pop((model, effort), None)
        if row:
            if row["id"] not in locked_ids:
                db.execute("UPDATE nodes SET enabled=1,group_position=?,repeat_count=? WHERE id=?",
                           (position, count if count is not None else row["repeat_count"], row["id"]))
            continue
        base = f"{name} · {model} · {effort}"
        candidate, suffix = base[:60], 2
        while db.execute("SELECT 1 FROM nodes WHERE name=?", (candidate,)).fetchone():
            tail = f" {suffix}"
            candidate, suffix = f"{base[:60-len(tail)]}{tail}", suffix + 1
        db.execute("""INSERT INTO nodes(name,base_url,api_key,model,effort,protocol,active,
                   enabled,group_id,group_position,repeat_count)
                   VALUES (?,'codex://local','',?,?,'codex',0,1,?,?,?)""",
                   (candidate, model, effort, group_id, position, count or 1))
    db.executemany("UPDATE nodes SET enabled=0 WHERE id=?",
                   [(row["id"],) for row in existing.values() if row["enabled"]])


def save_group(monitor, values, group_id):
    if not isinstance(values, dict) or set(values) - {"name", "enabled", "pairs", "interval_seconds", "revision"}:
        raise ValueError("循环组字段不正确")
    name = values.get("name", "")
    if not isinstance(name, str) or not 1 <= len(name.strip()) <= 60 or any(ord(c) < 32 for c in name):
        raise ValueError("请输入 1–60 字符的循环组名称")
    name = name.strip()
    pairs = monitor._group_pairs(values)
    enabled = values.get("enabled", True)
    if not isinstance(enabled, bool):
        raise ValueError("循环组启用状态必须为布尔值")
    with monitor.lock:
        pending = None
        with monitor.db() as db:
            db.execute("BEGIN IMMEDIATE")
            old = read_groups(db).get(group_id) if group_id is not None else None
            if group_id is not None and not old:
                raise ValueError("循环组不存在")
            if old and "revision" in values and old["revision"] != values["revision"]:
                raise ValueError("此组已在其他页面更改，请重新载入后编辑")
            config = monitor.settings()
            interval = values.get("interval_seconds", old["interval_seconds"] if old else 1800)
            if type(interval) is not int or not 1 <= interval <= 86400:
                raise ValueError("组间隔必须为 1–86400 的整数秒")
            policy = None
            if old and config["active_group_id"] == group_id:
                running = db.execute("SELECT node_id FROM runs WHERE status='running'").fetchone()
                policy = edit_state(monitor, config, running)
            if policy:
                validate_live_edit(policy, old, name, enabled, interval, pairs, len(values["pairs"]))
            try:
                if old:
                    db.execute("UPDATE node_groups SET name=?,enabled=?,interval_seconds=? WHERE id=?",
                               (name, int(enabled), interval, group_id))
                else:
                    group_id = db.execute("""INSERT INTO node_groups(name,enabled,created,interval_seconds)
                                           VALUES (?,?,?,?)""", (name, int(enabled), time.time(), interval)).lastrowid
            except sqlite3.IntegrityError:
                raise ValueError("循环组名称已存在，请使用其他名称") from None
            store_members(db, group_id, name, pairs, policy["locked_ids"] if policy else ())
            if policy and config["enabled"]:
                pending = monitor.schedule_round.remaining(monitor._selected_nodes(db, config))
            if config["active_group_id"] is None and enabled:
                config.update(active_group_id=group_id, interval_seconds=interval)
                monitor.store_settings(db, config)
            saved = read_groups(db)[group_id]
        # No scheduler can enter between the successful commit and this swap.
        if pending is not None:
            monitor.schedule_round.pending = pending
        return saved
