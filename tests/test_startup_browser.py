import errno
import http.server
import io
import os
from pathlib import Path
import socket
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import server


class StartupPortTests(unittest.TestCase):
    def test_occupied_port_uses_another_live_listener(self):
        with socket.socket() as busy:
            busy.bind(('127.0.0.1', 0))
            busy.listen()
            host, port = busy.getsockname()
            with server.ThreadingHTTPServer((host, port), server.Handler) as httpd:
                self.assertNotEqual(httpd.server_port, port)
                self.assertEqual(httpd.server_address, (host, httpd.server_port))
                with socket.create_connection(httpd.server_address, timeout=2) as client:
                    self.assertEqual(client.getpeername(), httpd.server_address)

    def test_windows_reserved_port_keeps_localhost_and_requests_port_zero(self):
        denied = PermissionError(errno.EACCES, 'reserved')
        denied.winerror = 10013
        bind = http.server.HTTPServer.server_bind
        attempts = []

        def reserve_first(httpd):
            attempts.append(httpd.server_address)
            if len(attempts) == 1:
                raise denied
            bind(httpd)

        with patch.object(http.server.HTTPServer, 'server_bind', reserve_first), \
                server.ThreadingHTTPServer(('localhost', 18765), server.Handler) as httpd:
            self.assertEqual(attempts, [('localhost', 18765), ('localhost', 0)])
            self.assertGreater(httpd.server_port, 0)

    def test_no_retry_for_deployment_port_zero_or_unrelated_errors(self):
        for host, port, code in [('0.0.0.0', 8765, errno.EADDRINUSE),
                                 ('127.0.0.1', 0, errno.EACCES),
                                 ('localhost', 18765, errno.EADDRNOTAVAIL)]:
            with self.subTest(host=host, port=port), \
                    patch.object(http.server.HTTPServer, 'server_bind', side_effect=OSError(code, 'bind')) as bind:
                with self.assertRaises(OSError) as caught:
                    server.ThreadingHTTPServer((host, port), server.Handler)
                self.assertEqual(caught.exception.errno, code)
                bind.assert_called_once()

    def test_only_bound_urls_are_printed(self):
        for preferred in (18765, 0, 51001):
            with self.subTest(preferred=preferred), patch('sys.stdout', new_callable=io.StringIO) as output:
                server.announce_server('127.0.0.1', preferred, 51001)
                lines = output.getvalue().splitlines()
                self.assertEqual(lines[-2:], ['Pelican Watch: http://127.0.0.1:51001/',
                                               'Admin: http://127.0.0.1:51001/admin'])
                self.assertEqual(len(lines), 3 if preferred == 18765 else 2)


class StartupBrowserTests(unittest.TestCase):
    def setUp(self):
        response = Mock(status=200)
        self.response = response
        self.urlopen = patch.object(server.request, 'urlopen')
        self.urlopen_mock = self.urlopen.start()
        self.urlopen_mock.return_value.__enter__.return_value = response
        self.addCleanup(self.urlopen.stop)

    def test_local_start_opens_public_page(self):
        with patch.dict(os.environ, {'PELICAN_OPEN_BROWSER': '1'}), \
             patch.object(server.webbrowser, 'open', return_value=True) as opened:
            server.open_public_page('127.0.0.1', 8765)
        opened.assert_called_once_with('http://127.0.0.1:8765/', new=2, autoraise=True)

    def test_windows_shell_fallback_when_browser_module_returns_false(self):
        with patch.dict(os.environ, {'PELICAN_OPEN_BROWSER': '1'}), \
             patch.object(server.webbrowser, 'open', return_value=False), \
             patch.object(server.os, 'startfile', create=True) as startfile:
            server.open_public_page('localhost', 8765)
        startfile.assert_called_once_with('http://localhost:8765/')

    def test_explicit_disable_does_not_open(self):
        with patch.dict(os.environ, {'PELICAN_OPEN_BROWSER': '0'}), \
             patch.object(server.webbrowser, 'open') as opened:
            server.open_public_page('127.0.0.1', 8765)
        opened.assert_not_called()


if __name__ == '__main__':
    unittest.main()
