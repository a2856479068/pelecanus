"""Minimal accounting for ephemeral CLI calls, independent of gallery deletion."""
import contextlib
import json
import logging
import os
from pathlib import Path
import sqlite3
import time
import uuid

TOKEN_FIELDS = ('input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
                'output_tokens', 'reasoning_output_tokens', 'total_tokens')


class UsageAttempt:
    """One exec invocation, including each retry; never store prompts or credentials."""
    def __init__(self, config, account, events):
        default = Path(os.environ.get('DATA_DIR', str(Path(__file__).resolve().parent / 'data')))
        self.path = Path(config.get('_usage_ledger_path', default / 'codex-usage.sqlite3'))
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.id, self.events = uuid.uuid4().hex, events
        self.launched, self.verified = False, False
        self.account = account['account_fingerprint']
        with self.connect() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS attempts (
                    id TEXT PRIMARY KEY, run_id INTEGER, run_started REAL, account_id TEXT NOT NULL,
                    plan TEXT, model TEXT NOT NULL, effort TEXT, started REAL NOT NULL,
                    finished REAL, state TEXT NOT NULL, identity_verified INTEGER NOT NULL DEFAULT 0,
                    thread_id TEXT, usage TEXT NOT NULL DEFAULT '{}');
                CREATE INDEX IF NOT EXISTS attempts_account_time ON attempts(account_id, started);
            ''')
            columns = {row[1] for row in db.execute('PRAGMA table_info(attempts)')}
            if 'identity_source' not in columns:
                db.execute("ALTER TABLE attempts ADD COLUMN identity_source TEXT NOT NULL DEFAULT 'legacy'")
            if 'account_synced_at' not in columns:
                db.execute('ALTER TABLE attempts ADD COLUMN account_synced_at REAL')
            db.execute('INSERT INTO attempts(id,run_id,run_started,account_id,plan,model,effort,started,state,identity_source,account_synced_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                       (self.id, config.get('_usage_run_id'), config.get('_usage_run_started'), self.account, account.get('plan_type'),
                        config['model'], config.get('effort'), time.time(), 'pending',
                        account.get('identity_source', 'unknown'), account.get('checked_at')))

    @contextlib.contextmanager
    def connect(self):
        with contextlib.closing(sqlite3.connect(self.path, timeout=2)) as db, db:
            yield db

    def __enter__(self):
        return self

    def confirm(self, account):
        self.verified = account.get('account_fingerprint') == self.account

    def __exit__(self, exc_type, exc, traceback):
        # Runs before the temp directory and event stream are closed, even when
        # cancellation/timeout interrupts exec. Unknown usage is never zero cost.
        try:
            # An exception means the caller did not receive a completed
            # request, even if a late event was flushed while the process was
            # being terminated. Keep that usage as unknown rather than turning
            # a timeout/cancel into a falsely completed attempt.
            thread_id, usage, completed = None, {}, False
            self.events.seek(0)
            for line in self.events:
                if len(line) > 4 * 1024 * 1024:
                    continue
                try:
                    event = json.loads(line)
                except (ValueError, UnicodeDecodeError):
                    continue
                if not isinstance(event, dict):
                    continue
                if event.get('type') == 'thread.started' and isinstance(event.get('thread_id'), str):
                    thread_id = event['thread_id'][:128]
                if event.get('type') == 'turn.completed' and exc_type is None:
                    # exec submits exactly one turn; repeated final notifications
                    # replace its total instead of multiplying the cost.
                    raw = event.get('usage')
                    if isinstance(raw, dict):
                        usage = {key: raw[key] if type(raw[key]) is int and raw[key] >= 0 else None
                                 for key in TOKEN_FIELDS if key in raw}
                    completed = True
            state = 'completed' if completed else 'unknown' if self.launched else 'not_started'
            with self.connect() as db:
                db.execute('UPDATE attempts SET finished=?,state=?,identity_verified=?,thread_id=?,usage=? WHERE id=?',
                           (time.time(), state, int(self.verified), thread_id, json.dumps(usage), self.id))
        except (OSError, sqlite3.Error, ValueError):
            # Keep the pending row as an accounting gap; a bookkeeping fault must
            # not turn a successful model request into a request failure/retry.
            logging.error('Codex usage ledger could not finalize attempt %s', self.id)
        return False
