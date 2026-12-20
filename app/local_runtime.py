"""Process and HTTP startup helpers for Pelican Watch."""
import errno
import http.server
import os
import signal
import socket
import subprocess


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
