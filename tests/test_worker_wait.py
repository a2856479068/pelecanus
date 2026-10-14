"""A worker's empty cancellation map precedes its database close."""
from contextlib import contextmanager
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from server import Monitor
from worker_wait import wait_for_worker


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
