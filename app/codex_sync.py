"""Coordinate one local account/catalog read per startup or new page lifetime."""
import json
import threading
import time

from codex_runner import CodexAccountError


ACCOUNT_FIELDS = ('installed', 'logged_in', 'mode', 'checked_at', 'account_fingerprint',
                  'account_label', 'account_email_masked', 'identity_version', 'plan_type',
                  'message', 'error_code', 'read_attempts')


class AccountSync:
    def __init__(self, monitor):
        self.monitor = monitor
        self.readers = None
        self.requested = None
        self.attempted = None
        self.worker = None
        self.cancel = threading.Event()

    def enable(self, read_account, read_models):
        with self.monitor.lock:
            self.readers = read_account, read_models
            self.on_open()

    def on_open(self):
        """Called under the monitor lock, never from state polling or generation."""
        m = self.monitor
        if not self.readers or m.stopped.is_set() or self.attempted == m.account_revision:
            return
        self.requested = m.account_revision
        if not m.account_sync_lock.acquire(blocking=False):
            return
        self.cancel = threading.Event()
        try:
            self._begin(automatic=True)
            self.worker = threading.Thread(target=self._run, args=(self.attempted, self.cancel),
                                           name='pelican-account-sync', daemon=True)
            self.worker.start()
        except BaseException:
            m.account_sync_lock.release()
            raise

    def _begin(self, automatic):
        m = self.monitor
        if m.stopped.is_set():
            raise ValueError('程序正在退出')
        self.attempted = m.account_revision
        if not automatic:
            m._arm_page_watch()
        pending = dict(logged_in=False, account_fingerprint='', checked_at=None,
                       identity_source='auto_sync' if automatic else 'manual_sync',
                       message='账号与模型正在同步，请稍后生成', error_code='sync_pending')
        with m.db() as db:
            db.execute("INSERT OR REPLACE INTO codex_sync VALUES (1,?,'[]')", (json.dumps(pending),))
        return self.attempted

    def release(self):
        m = self.monitor
        with m.lock:
            m.account_sync_lock.release()
            # A new page may have opened while the previous read was cancelling.
            if self.requested == m.account_revision and self.attempted != self.requested:
                self.on_open()

    def manual(self, read_account):
        m = self.monitor
        if not m.account_sync_lock.acquire(blocking=False):
            raise ValueError('账号或模型正在同步，请稍后再试')
        try:
            with m.lock:
                revision = self._begin(automatic=False)
            return self._save(revision, read_account(), [], 'manual_sync')
        finally:
            self.release()

    def _run(self, revision, cancel):
        read_account, read_models = self.readers
        account, models = {}, []
        try:
            try:
                account = read_account(cancel_event=cancel)
                if account.get('logged_in') and not cancel.is_set():
                    models = read_models(account['account_fingerprint'], force_refresh=True, cancel_event=cancel)
                    if not models:
                        account = dict(account, error_code='models_empty', message='未读到可用模型，请重新同步')
            except Exception as error:
                if cancel.is_set():
                    return
                if isinstance(error, CodexAccountError) and error.code == 'account_changed':
                    account = dict(logged_in=False, account_fingerprint='', checked_at=time.time(),
                                   error_code='account_changed', message='同步期间账号已变化，请重新同步')
                elif account.get('logged_in'):
                    account = dict(account, error_code='models_unavailable', message='模型读取失败，请重新同步')
                else:
                    account = dict(logged_in=False, account_fingerprint='', checked_at=time.time(),
                                   error_code='account_unavailable', message='账号读取失败，请重新同步')
            if not cancel.is_set():
                self._save(revision, account, models, 'auto_sync')
        finally:
            self.release()

    def _save(self, revision, account, models, source):
        m = self.monitor
        status = {key:account[key] for key in ACCOUNT_FIELDS if key in account}
        status.setdefault('checked_at', time.time())
        status['identity_source'] = source
        with m.lock, m.db() as db:
            if m.stopped.is_set() or revision != m.account_revision:
                if source == 'auto_sync':
                    return
                raise ValueError('同步期间页面已退出，请重新同步账号')
            db.execute('UPDATE codex_sync SET account=?,models=? WHERE id=1',
                       (json.dumps(status), json.dumps(models)))
            if (status.get('logged_in') and status.get('identity_version') == 2
                    and status.get('account_fingerprint') and status.get('account_label')):
                db.execute("UPDATE runs SET account_label=? WHERE protocol='codex' AND account_fingerprint=? AND account_label<>?",
                           (status['account_label'], status['account_fingerprint'], status['account_label']))
            config = m.settings()
            if status.get('logged_in') and not config['enabled']:
                config['pause_reason'] = '账号已同步，等待开始'
                m.store_settings(db, config)
        return m.codex_snapshot()
