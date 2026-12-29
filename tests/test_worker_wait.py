"""Worker handoff, atomic publication and database close ordering."""
from contextlib import contextmanager
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from server import Monitor, RunUnavailable
from worker_wait import wait_for_worker


class WorkerHandoffTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.calls = 0
        self.monitor = Monitor(folder.name, model_call=self.generate)
        self.monitor.save(dict(protocol='chat', api_key='fixture', base_url='https://example.org/v1', model='test'))
        self.addCleanup(self.monitor.shutdown)

    def generate(self, config, prompt):
        self.calls += 1
        return '<html><svg xmlns="http://www.w3.org/2000/svg"><circle r="2"/></svg></html>', {}, 'fixture'

    def assert_clean_rollback(self):
        m = self.monitor
        self.assertFalse(m.preparing or m.run_cancellations or m.scheduled_queue)
        self.assertFalse(m.settings()['enabled'])
        self.assertEqual(m.stats()['total'], 0)
        self.assertFalse(m.runs())
        self.assertEqual(self.calls, 0)
        self.assertEqual(m.run_once(), 1)
        wait_for_worker(m)
        self.assertEqual(m.stats()['success'], 1)
        self.assertEqual(self.calls, 1)

    def test_thread_start_failure_rolls_back_instead_of_leaving_a_running_row(self):
        with patch.object(threading.Thread, 'start', side_effect=RuntimeError('fixture-only')), patch('builtins.print') as log:
            with self.assertRaisesRegex(RunUnavailable, '未发送模型请求'):
                self.monitor.run_once()
            self.assertNotIn('fixture-only', str(log.call_args_list))
        self.assert_clean_rollback()

    def test_submission_commit_failure_never_reaches_the_model(self):
        m = self.monitor
        original_db, original_start = m.db, threading.Thread.start
        threads = []

        def track_start(thread):
            threads.append(thread)
            original_start(thread)

        @contextmanager
        def interrupt_commit():
            with original_db() as db:
                yield db
                if db.in_transaction and db.execute("SELECT 1 FROM runs WHERE status='running'").fetchone():
                    raise sqlite3.OperationalError('fixture-only')

        m.start_testing()
        with patch.object(m, 'db', interrupt_commit), patch.object(threading.Thread, 'start', track_start), patch('builtins.print'):
            self.assertIsNone(m.schedule_once(m.settings()['next_run']))
        self.assertEqual(len(threads), 1)
        threads[0].join(3)
        self.assertFalse(threads[0].is_alive())
        self.assert_clean_rollback()

    def test_failed_publication_keeps_no_partial_image_and_never_retries_a_billed_request(self):
        m = self.monitor
        with m.db() as db:
            db.execute("""CREATE TRIGGER fail_artwork BEFORE INSERT ON run_previews BEGIN
                SELECT RAISE(ABORT, 'fixture-only'); END""")
        m.start_testing()
        with patch('builtins.print') as log:
            rid = m.schedule_once(m.settings()['next_run'])
            wait_for_worker(m)
            self.assertNotIn('fixture-only', str(log.call_args_list))
        self.assertFalse(m.run_cancellations or m.scheduled_queue or m.settings()['enabled'])
        self.assertIsNone(m.schedule_once(10**10))
        self.assertEqual(self.calls, 1)
        result = m.runs()[0]
        self.assertEqual((result['id'], result['status']), (rid, 'error'))
        self.assertIn('未自动重试', result['error'])
        self.assertFalse(result['has_html'] or result['has_svg'])
        self.assertEqual(m.stats()['failed'], 1)
        with m.db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM image_library").fetchone()[0], 0)
            db.execute("DROP TRIGGER fail_artwork")
        self.assertGreater(m.run_once(), rid)
        wait_for_worker(m)
        self.assertEqual(m.stats()['success'], 1)


class WorkerWaitTests(unittest.TestCase):
    def test_waits_for_database_close_after_cancellation_entry_is_removed(self):
        closing, allow_close, closed = (threading.Event() for _ in range(3))
        attempted, finished = threading.Event(), threading.Event()
        worker, errors = [], []

        def model(config, prompt):
            worker.append(threading.current_thread())
            return '<svg/>', {}, 'fixture'

        with tempfile.TemporaryDirectory() as folder:
            monitor = Monitor(folder, model_call=model)
            monitor.save(dict(protocol='chat', api_key='fixture',
                              base_url='https://example.com/v1', model='fixture'))
            original_db, original_lock = monitor.db, monitor.lock

            def await_worker():
                try:
                    wait_for_worker(monitor)
                except BaseException as exc:
                    errors.append(exc)
                finally:
                    finished.set()

            waiter = threading.Thread(target=await_worker)

            class ObservedLock:
                def acquire(self, *args, **kwargs):
                    if threading.current_thread() is waiter:
                        attempted.set()
                    return original_lock.acquire(*args, **kwargs)

                def release(self):
                    original_lock.release()

                def __enter__(self):
                    self.acquire()
                    return self

                def __exit__(self, *args):
                    self.release()

            @contextmanager
            def delayed_close():
                with original_db() as db:
                    yield db
                    if worker and threading.current_thread() is worker[0]:
                        closing.set()
                        if not allow_close.wait(3):
                            raise AssertionError('test did not release database close')
                if worker and threading.current_thread() is worker[0]:
                    closed.set()

            with patch.object(monitor, 'db', delayed_close), \
                    patch.object(monitor, 'lock', ObservedLock()):
                try:
                    monitor.run_once()
                    self.assertTrue(closing.wait(2))
                    # This is exactly where the former unlocked poll returned.
                    self.assertFalse(monitor.run_cancellations)
                    self.assertFalse(closed.is_set())
                    with self.assertRaisesRegex(AssertionError, 'did not finish'):
                        wait_for_worker(monitor, timeout=.02)
                    self.assertFalse(closed.is_set(), 'timeout must not wait for the close gate')
                    waiter.start()
                    self.assertTrue(attempted.wait(1), 'waiter must synchronize with the worker lock')
                    self.assertFalse(finished.is_set())
                    allow_close.set()
                    waiter.join(2)
                    self.assertTrue(closed.is_set())
                    self.assertTrue(finished.is_set())
                    self.assertFalse(errors)
                finally:
                    allow_close.set()
                    if waiter.ident is not None:
                        waiter.join(3)
                    if worker:
                        worker[0].join(3)
            self.assertFalse(waiter.is_alive())
            self.assertTrue(worker)
            self.assertFalse(worker[0].is_alive())
        # TemporaryDirectory cleanup also proves Windows released the DB handle.


if __name__ == '__main__':
    unittest.main()
