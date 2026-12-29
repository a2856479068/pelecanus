"""Run storage and queries shared by the gallery, history and live status pages."""
import hashlib
import json
import math
import re
import time

import codex_probe
from prompt_store import HISTORICAL


LIST_FROM = """ FROM runs r LEFT JOIN image_library i ON i.run_id=r.id
                LEFT JOIN run_previews p ON p.run_id=r.id"""
# Only older writers can leave a completed record without a preview index.
# Keep that fallback accurate without loading documents on the normal path.
LIST_COLUMNS = """r.id, r.started, r.finished, r.status, r.source, r.model, r.base_url,
    r.effort, r.protocol, r.error, r.usage, r.returned_model, r.group_id, r.group_name,
    r.favorite, r.node_id, r.node_name, r.account_fingerprint, r.account_label, r.codex_probe,
    r.prompt_id, r.prompt_name, i.id AS library_image_id, p.has_html AS indexed_html,
    CASE WHEN i.id IS NULL THEN COALESCE(r.svg,'')!='' END AS svg,
    CASE WHEN p.run_id IS NULL THEN r.output END AS output,
    CASE WHEN p.run_id IS NULL THEN r.tests END AS tests"""
LIST_SELECT = "SELECT " + LIST_COLUMNS + LIST_FROM


def install_preview_index(db, has_html):
    db.execute("""CREATE TABLE IF NOT EXISTS run_previews (
        run_id INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        has_html INTEGER NOT NULL CHECK(has_html IN (0,1)))""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS runs_invalidate_preview
        AFTER UPDATE OF output, tests, base_url ON runs BEGIN
            DELETE FROM run_previews WHERE run_id=OLD.id;
        END""")
    # Stream the first upgrade one document at a time. Read only missing rows
    # on restart, including work saved by an older copy of the application.
    def missing_previews():
        rows = db.execute("""SELECT id,output,tests,base_url FROM runs r WHERE NOT EXISTS
                             (SELECT 1 FROM run_previews WHERE run_id=r.id)""")
        for row in rows:
            try:
                available = has_html(row)
            except (ValueError, TypeError, RecursionError):
                # A damaged legacy document must not block startup or be
                # classified as empty during the upgrade.
                continue
            yield row["id"], available

    db.executemany("INSERT INTO run_previews(run_id,has_html) VALUES (?,?)", missing_previews())


def request_status(status):
    """Expose only request outcomes while normalizing records from older runs."""
    if status in ("passed", "invalid", "success"):
        return "success"
    if status in ("running", "queued", "error", "cancelled"):
        return status
    return "error"


def account_filter(account):
    if account == "all":
        return "", []
    if account == "unknown":
        return "r.protocol='codex' AND r.account_fingerprint=''", []
    if account == "api":
        return "r.protocol!='codex'", []
    if isinstance(account, str) and re.fullmatch(r"acct-[0-9a-f]{12}", account):
        return "r.protocol='codex' AND r.account_fingerprint=?", [account]
    raise ValueError("账号筛选参数无效")


def account_options(db):
    return [dict(value=row[0], label=row[1] or f"账号 {row[0][5:]}", count=row[2]) for row in db.execute(
        "SELECT account_fingerprint,MAX(account_label),count(*) FROM runs "
        "WHERE protocol='codex' AND account_fingerprint!='' GROUP BY account_fingerprint ORDER BY MAX(id) DESC")]


def install_outcome_triggers(db):
    # Keep only the final verdict after artwork deletion. Pending work belongs
    # to the live queue and disappears when the work is cancelled or deleted.
    def verdict(value):
        return f"CASE WHEN json_valid({value}) THEN json_extract({value}, '$.overall') END"

    if "probe_status" not in {row[1] for row in db.execute("PRAGMA table_info(run_outcomes)")}:
        db.execute("ALTER TABLE run_outcomes ADD COLUMN probe_status TEXT")
        db.execute("DROP TRIGGER IF EXISTS runs_outcome_insert")
    # Reconcile the ledger with the same verdict shown on the artwork. A
    # deleted artwork has no remaining measurement to re-evaluate.
    updates = []
    for row in db.execute("""SELECT o.id, o.probe_status, r.codex_probe FROM runs r JOIN run_outcomes o
                             ON o.run_id=r.id AND o.started=r.started
                             WHERE r.codex_probe IS NOT NULL AND r.codex_probe!='pending'"""):
        resolved = codex_probe.decode(row["codex_probe"])["overall"]
        if row["probe_status"] != resolved:
            updates.append((resolved, row["id"]))
    db.executemany("UPDATE run_outcomes SET probe_status=? WHERE id=?", updates)
    status = """CASE WHEN NEW.status IN ('passed','invalid','success') THEN 'success'
                     WHEN NEW.status IN ('running','queued','cancelled') THEN NEW.status ELSE 'error' END"""
    db.execute(f"""CREATE TRIGGER IF NOT EXISTS runs_outcome_insert AFTER INSERT ON runs BEGIN
                       INSERT OR IGNORE INTO run_outcomes(run_id,started,status,probe_status) VALUES
                       (NEW.id,NEW.started,{status},{verdict('NEW.codex_probe')});
                   END""")
    db.execute(f"""CREATE TRIGGER IF NOT EXISTS runs_outcome_status AFTER UPDATE OF status ON runs BEGIN
                       UPDATE run_outcomes SET status={status} WHERE run_id=NEW.id AND started=NEW.started;
                   END""")
    db.execute(f"""CREATE TRIGGER IF NOT EXISTS runs_probe_outcome AFTER UPDATE OF codex_probe ON runs BEGIN
                       UPDATE run_outcomes SET probe_status={verdict('NEW.codex_probe')}
                       WHERE run_id=NEW.id AND started=NEW.started;
                   END""")


def request_stats(db, since, include_probe):
    extra = {"probe": probe_stats(db, since)} if include_probe else {}
    counts = dict(db.execute("SELECT status,count(*) FROM run_outcomes WHERE started>=? GROUP BY status", (since,)))
    success, failed = counts.get("success", 0), counts.get("error", 0)
    completed = success + failed
    # The displayed total and success-rate denominator use the same outcomes.
    # Cancelled and unfinished requests remain separate diagnostic counts.
    return dict(window_hours=24, total=completed, success=success,
                completed=completed, failed=failed, cancelled=counts.get("cancelled", 0),
                running=counts.get("running", 0) + counts.get("queued", 0),
                rate=round(success / completed * 100, 1) if completed else None,
                **extra)


def probe_stats(db, since):
    counts = dict(db.execute("""SELECT probe_status, count(*) FROM run_outcomes
                                WHERE started>=? AND status='success' AND probe_status IS NOT NULL
                                GROUP BY probe_status""", (since,)))
    pending = db.execute("SELECT count(*) FROM runs WHERE codex_probe='pending' AND started>=?", (since,)).fetchone()[0]
    ok, degraded = counts.get("ok", 0), counts.get("degraded", 0)
    valid = ok + degraded
    return dict(ok=ok, degraded=degraded, error=counts.get("error", 0), pending=pending,
                rate=round(ok / valid * 100, 1) if valid else None)


def install_run_indexes(db):
    # Count, select across pages and find active work without reading artwork.
    db.execute("CREATE INDEX IF NOT EXISTS runs_status ON runs(status)")
    db.execute("""CREATE INDEX IF NOT EXISTS runs_gallery ON runs(id, status, started)
                  WHERE status != 'cancelled'""")
    db.execute("""CREATE INDEX IF NOT EXISTS runs_known_accounts ON runs(account_fingerprint, account_label)
                  WHERE protocol='codex' AND account_fingerprint!=''""")
    db.execute("""CREATE TABLE IF NOT EXISTS run_revision (
                  id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL)""")
    db.execute("INSERT OR IGNORE INTO run_revision VALUES (1, 0)")
    # An old bookmark or pending selection must never refer to a new work.
    # The outcome ledger includes deleted runs, but is itself cleared on reset.
    db.execute("""CREATE TABLE IF NOT EXISTS run_sequence (
                  id INTEGER PRIMARY KEY CHECK(id=1), last_id INTEGER NOT NULL)""")
    db.execute("""INSERT OR IGNORE INTO run_sequence
                  SELECT 1, COALESCE(MAX(run_id),0) FROM run_outcomes""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS runs_allocate_id AFTER INSERT ON runs BEGIN
                      UPDATE run_sequence SET last_id=MAX(last_id,NEW.id) WHERE id=1;
                  END""")
    # Revision changes commit or roll back with the associated records, including
    # old records outside the timeline that may be visible on a paged list.
    for operation in ("INSERT", "UPDATE", "DELETE"):
        db.execute(f"""CREATE TRIGGER IF NOT EXISTS runs_changed_{operation}
                       AFTER {operation} ON runs BEGIN
                           UPDATE run_revision SET revision=revision+1 WHERE id=1;
                       END""")


def live_timeline(db, since, epoch, previous, redact):
    # The oldest timestamp changes as the window slides, even without any writes.
    # A process-specific prefix prevents reuse across restarts or a replaced DB.
    revision = db.execute("SELECT revision FROM run_revision WHERE id=1").fetchone()[0]
    oldest = db.execute("SELECT min(started) FROM runs WHERE started>=?", (since,)).fetchone()[0]
    tag = f"{epoch}-{revision}-{oldest}"
    if previous == tag:
        return dict(timeline_tag=tag)
    items = []
    for row in db.execute("""SELECT id,started,finished,status,source,model,base_url,effort,group_id,favorite
                             FROM runs WHERE started>=? ORDER BY id DESC""", (since,)):
        item = dict(row)
        item["status"] = request_status(item["status"])
        item["model"] = redact(item["model"], {"base_url": item.pop("base_url")})
        item["favorite"] = bool(item["favorite"])
        items.append(item)
    return dict(timeline=items, timeline_tag=tag)


GALLERY_GROUPS = {
    "none": None,
    "node": "COALESCE(NULLIF(r.node_name, ''), '历史节点')",
    "loop_group": "COALESCE(NULLIF(r.group_name, ''), '单个模型 / 历史记录')",
    "prompt": f"COALESCE(NULLIF(r.prompt_name, ''), '{HISTORICAL}')",
    "model": "r.model",
    "date": "strftime('%Y-%m-%d', r.started, 'unixepoch', 'localtime')",
}


def gallery_page(db, where, args, group_expression, offset, size):
    order = f"{group_expression} ASC, r.id DESC" if group_expression else "r.id DESC"
    # Sort only IDs and grouping keys. Sorting entire HTML and SVG documents
    # before applying LIMIT can spill many megabytes to a temporary file.
    ids = "SELECT r.id FROM runs r" + where + f" ORDER BY {order} LIMIT ? OFFSET ?"
    select = f"SELECT {LIST_COLUMNS}, {group_expression or 'NULL'} AS group_key" + LIST_FROM
    return db.execute(select + f" WHERE r.id IN ({ids}) ORDER BY {order}",
                      [*args, size, offset]).fetchall()


def common_filters(status, account, favorite):
    if status not in ("all", "success", "error", "running", "cancelled") or favorite not in ("all", "yes", "no"):
        raise ValueError("请求状态或收藏筛选无效")
    clause, args = account_filter(account)
    clauses = [clause] if clause else []
    if favorite != "all":
        clauses.append("r.favorite=?")
        args.append(int(favorite == "yes"))
    if status == "success":
        clauses.append("r.status IN ('success','passed','invalid')")
    elif status != "all":
        clauses.append("r.status=?")
        args.append(status)
    return clauses, args


def history_filters(status, account, model, group, search, period, favorite, prompt):
    if (period not in ("all", "24h", "7d")
            or any(not isinstance(v, str) or len(v) > 160 for v in (account, model, group, search, prompt))):
        raise ValueError("生成记录筛选参数无效")
    clauses, args = common_filters(status, account, favorite)
    if model != "all":
        clauses.append("r.model=?")
        args.append(model)
    if group != "all":
        clauses.append("r.group_name=?")
        args.append("" if group == "single" else group)
    if prompt:
        clauses.append("r.prompt_name=?")
        args.append("" if prompt == HISTORICAL else prompt)
    if period != "all":
        clauses.append("r.started>=?")
        args.append(time.time() - (86400 if period == "24h" else 7 * 86400))
    term = search.strip()
    if term:
        text = (f"r.model || ' ' || r.node_name || ' ' || r.group_name || ' ' || {GALLERY_GROUPS['prompt']}"
                " || ' ' || r.account_label || ' ' || r.account_fingerprint")
        clauses.append(f"(CAST(r.id AS TEXT)=? OR instr(lower({text}), lower(?))>0)")
        args.extend((term.lstrip("#"), term))
    return clauses, args


def gallery_filters(status, account, protocol, source, effort, has_svg, favorite, group_by):
    if (protocol not in ("all", "responses", "chat", "codex")
            or source not in ("all", "manual", "scheduled", "retry")
            or effort not in ("all", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")
            or has_svg not in ("all", "yes", "no") or group_by not in GALLERY_GROUPS):
        raise ValueError("画廊分页或筛选参数无效")
    clauses, args = common_filters(status, account, favorite)
    clauses.append("r.status != 'cancelled'")
    for column, value in (("protocol", protocol), ("source", source), ("effort", effort)):
        if value != "all":
            clauses.append(f"r.{column}=?")
            args.append(value)
    if has_svg != "all":
        svg = "(EXISTS (SELECT 1 FROM image_library i WHERE i.run_id=r.id) OR COALESCE(r.svg,'')!='')"
        clauses.append(svg if has_svg == "yes" else "NOT " + svg)
    return clauses, args


def read_page(db, page, filters, selection_only, include_account, group_by):
    if type(page) is not int or not 1 <= page <= 1000000:
        raise ValueError("分页参数无效")
    clauses, args = filters
    if selection_only:
        clauses = [*clauses, "r.status NOT IN ('running','queued')", "r.favorite=0"]
    where = " WHERE " + " AND ".join(clauses) if clauses else ""
    if selection_only:
        ids = [row[0] for row in db.execute("SELECT r.id FROM runs r" + where + " ORDER BY r.id DESC", args)]
        return dict(ids=ids, total=len(ids))

    history = group_by is None
    size = 20 if history else 12
    total = db.execute("SELECT COUNT(*) FROM runs r" + where, args).fetchone()[0]
    pages = max(1, math.ceil(total / size))
    page = min(page, pages)
    offset = (page - 1) * size
    result = dict(total=total, page=page, pages=pages)
    if include_account:
        result["accounts"] = account_options(db)
    if history:
        result["items"] = db.execute(LIST_SELECT + where + " ORDER BY r.id DESC LIMIT ? OFFSET ?",
                                     [*args, size, offset]).fetchall()
        result["models"] = [row[0] for row in db.execute("SELECT DISTINCT model FROM runs ORDER BY model")]
        result["groups"] = [row[0] for row in db.execute(
            "SELECT DISTINCT group_name FROM runs WHERE group_name!='' ORDER BY group_name")]
        result["prompts"] = [row[0] or HISTORICAL for row in db.execute(
            "SELECT DISTINCT prompt_name FROM runs ORDER BY prompt_name")]
    else:
        result["items"] = gallery_page(db, where, args, GALLERY_GROUPS[group_by], offset, size)
        result["group_by"] = group_by
    return result


def cleanup_candidates(db, failed, has_html):
    if failed:
        rows = db.execute("""SELECT id,started,favorite,status FROM runs
                             WHERE status='error' AND favorite=0 ORDER BY id""")
    else:
        rows = db.execute("""SELECT r.id,r.started,r.favorite,r.status,p.has_html AS indexed_html,
                          r.base_url, CASE WHEN p.run_id IS NULL THEN r.output END AS output,
                          CASE WHEN p.run_id IS NULL THEN r.tests END AS tests""" + LIST_FROM + """
                          WHERE r.status NOT IN ('running','queued') AND i.id IS NULL
                          AND COALESCE(p.has_html,0)=0 AND COALESCE(r.svg,'')='' ORDER BY r.id""")
    ids, favorites = [], 0
    signature = hashlib.sha256(b"failed" if failed else b"empty")
    for row in rows:
        if not failed and row["indexed_html"] is None:
            try:
                if has_html(row):
                    continue
            except (ValueError, TypeError, RecursionError):
                continue
        ids.append(row["id"])
        favorites += row["favorite"]
        signature.update(f"{row['id']},{row['started']},{row['favorite']},{row['status']}\n".encode())
    return ids, dict(count=len(ids), favorites=favorites, snapshot=signature.hexdigest())


def insert_run(db, config, source, started, fingerprint, label):
    fields = dict(config, source=source, started=started, fingerprint=fingerprint, label=label)
    return db.execute("""INSERT INTO runs (
        id, started, status, source, model, base_url, effort, protocol, scene, nonce, prompt, test_version, tests,
        node_id, node_name, group_id, group_name, account_fingerprint, account_label, prompt_id, prompt_name)
        VALUES ((SELECT last_id+1 FROM run_sequence WHERE id=1), :started, 'running', :source, :model,
        :base_url, :effort, :protocol, '', '', :task_prompt, 3, '{}', :active_node_id, :node_name, :group_id,
        :group_name, :fingerprint, :label, :active_prompt_id,
        (SELECT name FROM prompt_presets WHERE id=:active_prompt_id))""", fields).lastrowid


def store_result(db, run_id, result, has_html):
    # Persist the generated asset and its request atomically. The
    # legacy runs.svg column remains populated for older databases and
    # readers; image_library is the relational gallery source.
    db.execute("DELETE FROM image_library WHERE run_id=?", (run_id,))
    if result["svg"]:
        db.execute("""INSERT INTO image_library (run_id, content_type, svg, created)
                     VALUES (?, 'image/svg+xml', ?, ?)""",
                   (run_id, result["svg"], result["finished"]))
    db.execute("""UPDATE runs SET status=?,finished=?,output=?,svg=?,checks='{}',error=?,
                  usage=?,returned_model=?,tests='{}' WHERE id=? AND status='running'""",
               (result["status"], result["finished"], result["output"], result["svg"], result["error"],
                json.dumps(result["usage"]), result["returned_model"], run_id))
    db.execute("INSERT INTO run_previews(run_id,has_html) VALUES (?,?)", (run_id, has_html))
