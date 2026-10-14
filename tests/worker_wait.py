"""Wait for a test worker's final database transaction to close."""
from time import monotonic, sleep


def wait_for_worker(monitor, timeout=3):
    # Bind the real clock above: lifecycle tests patch server.time.monotonic.
    deadline = monotonic() + timeout
    while True:
        remaining = deadline - monotonic()
        if remaining <= 0 or not monitor.lock.acquire(timeout=remaining):
            raise AssertionError(f'Worker did not finish within {timeout} seconds')
        try:
            # execute removes this entry before db.__exit__ commits and closes.
            # It releases monitor.lock only after that database cleanup.
            if not monitor.run_cancellations:
                return
        finally:
            monitor.lock.release()
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise AssertionError(f'Worker did not finish within {timeout} seconds')
        sleep(min(.01, remaining))
