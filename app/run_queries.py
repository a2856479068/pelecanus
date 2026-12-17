"""Metadata queries shared by the gallery, history and live status pages."""
import re

from prompt_store import HISTORICAL


LIST_FROM = " FROM runs r LEFT JOIN image_library i ON i.run_id=r.id"
LIST_SELECT = "SELECT r.*, i.id AS library_image_id" + LIST_FROM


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


def gallery_page(db, where, args, group_expression, page):
    order = f"{group_expression} ASC, r.id DESC" if group_expression else "r.id DESC"
    # Sort only IDs and grouping keys. Sorting entire HTML and SVG documents
    # before applying LIMIT can spill many megabytes to a temporary file.
    ids = "SELECT r.id FROM runs r" + where + f" ORDER BY {order} LIMIT 12 OFFSET ?"
    select = f"SELECT r.*, i.id AS library_image_id, {group_expression or 'NULL'} AS group_key" + LIST_FROM
    return db.execute(select + f" WHERE r.id IN ({ids}) ORDER BY {order}",
                      [*args, (page - 1) * 12]).fetchall()
