import os
from unittest.mock import Mock, patch
import unittest

from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import server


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
