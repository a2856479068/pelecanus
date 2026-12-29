"""Process, data directory, HTTP startup and local access helpers for Pelican Watch."""
import errno
import http.server
import os
import signal
import socket
import subprocess
import time

LOCK_WAIT = 45


class ThreadingHTTPServer(http.server.ThreadingHTTPServer):
    # Windows 的 SO_REUSEADDR 可能让两个服务同时绑定同一地址。
    allow_reuse_address = os.name != "nt"

    def server_bind(self):
        host, port = self.server_address
        if os.name == "nt":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        try:
            super().server_bind()
        except OSError as exc:
            if host not in ("127.0.0.1", "localhost") or port == 0:
                raise
            code = getattr(exc, "winerror", None) or exc.errno
            if code not in (errno.EADDRINUSE, errno.EACCES, 10048, 10013):
                raise
            # 直接保留系统分配的端口，避免探测后关闭再绑定时被抢占。
            self.server_address = (host, 0)
            super().server_bind()


def discard_post_body(connection, stream, content_length):
    """Avoid a TCP reset from closing with unread data after an early response."""
    try:
        remaining = int(content_length or 0)
        if not 0 < remaining <= 49152:
            return
        deadline = time.monotonic() + .5
        while remaining:
            timeout = deadline - time.monotonic()
            if timeout <= 0:
                return
            connection.settimeout(timeout)
            chunk = stream.read1(remaining)
            if not chunk:
                return
            remaining -= len(chunk)
    except (OSError, ValueError):
        # The response is already on the wire and this connection is closing.
        return


def announce_server(host, preferred_port, port):
    if preferred_port and port != preferred_port:
        print(f"本机端口 {preferred_port} 已被占用或禁止绑定，已自动切换到 {port}。")
    url = f"http://{host}:{port}"
    print(f"Pelican Watch: {url}/\nAdmin: {url}/admin", flush=True)


def process_options():
    return {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}


def stop_process(process, *, tree=True):
    if process.poll() is None:
        if os.name == "nt" and tree:
            try:
                subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               creationflags=subprocess.CREATE_NO_WINDOW, timeout=10, check=False)
            except (OSError, subprocess.TimeoutExpired):
                pass
        elif os.name != "nt" and tree:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if process.poll() is None:
            process.kill()
    process.wait(timeout=2 if not tree else 10)


def lock_file(handle):
    if os.name == "nt":
        import msvcrt
        handle.seek(0)
        if not handle.read(1):
            handle.write(b"0")
            handle.flush()
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)


def acquire_instance_lock(directory):
    """取得数据目录的独占锁，调用方需持有返回的文件对象，否则锁会随之释放。

    平台重建容器时旧实例可能还在停止过程中，宽限期内它仍然活着并持有锁，因此放弃
    之前留出一段重试窗口，免得把能自愈的竞争变成部署失败。窗口要盖过平台的停止宽限
    期（Kubernetes 默认 30 秒），否则旧实例还没退干净，新实例就先放弃了。
    """
    instance_lock = (directory / "server.lock").open("a+b")
    deadline = time.monotonic() + LOCK_WAIT
    while True:
        try:
            lock_file(instance_lock)
            return instance_lock
        except OSError:
            if time.monotonic() >= deadline:
                raise SystemExit(f"此数据目录已有检测服务运行（已等待 {LOCK_WAIT} 秒），"
                                 "不能启动第二个调度进程") from None
            time.sleep(1)


def direct_local_request(handler):
    address, port = handler.server.server_address[:2]
    local = ("127.0.0.1", "::1")
    if address not in local or handler.client_address[0] not in local:
        return False
    headers = handler.headers
    if any(key.lower().startswith(("forwarded", "x-forwarded-", "x-real-ip")) for key in headers):
        return False
    hosts = headers.get_all("Host", [])
    if len(hosts) != 1:
        return False
    host = hosts[0].lower()
    suffix = f":{port}" if port != 80 else ""
    if host not in {name + suffix for name in ("localhost", "127.0.0.1", "[::1]")}:
        return False
    origins = headers.get_all("Origin", [])
    if origins and origins != ["http://" + host]:
        return False
    return headers.get("Sec-Fetch-Site", "none") in ("same-origin", "none")
