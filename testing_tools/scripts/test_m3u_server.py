import logging
import os
import sys
import unittest
from urllib.error import HTTPError
from urllib.request import urlopen
from unittest.mock import MagicMock, patch

# Prevent __pycache__ generation
sys.dont_write_bytecode = True
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from base_test import BaseTestCase

from utils.m3u_server import M3UServer


class TestM3UServer(BaseTestCase):
    """Section 7.3: M3UServer start/stop lifecycle, 0600 temp file permissions, and token redaction."""

    def setUp(self):
        super().setUp()
        self.temp_playlists_dir = os.path.join(self.test_dir, "temp_playlists")
        self.server = M3UServer(REPO_ROOT, self.temp_playlists_dir, server_token="deadbeefcafebabe1234567890abcdef")

    def tearDown(self):
        try:
            self.server.stop()
        finally:
            super().tearDown()

    def test_start_serves_m3u_enforces_token_0600_permissions_and_stop_cleans_up(self):
        """M3UServer.start creates 0600 temp file, serves M3U with token auth, and stop() cleans up."""
        m3u_body = "#EXTM3U\n#EXTINF:-1,Sample Track\nhttps://example.com/sample.mp4#mpv_organizer_id=s1\n"
        url = self.server.start(m3u_body)
        self.assertIsNotNone(url, "M3UServer.start() should return a localhost playlist URL")
        self.assertIn(f"token={self.server.server_token}", url)
        self.assertIsNotNone(self.server.process)
        self.assertIsNone(self.server.process.poll())

        temp_file = self.server.temp_file
        self.assertTrue(temp_file and os.path.exists(temp_file))
        if os.name != "nt":
            self.assertEqual(os.stat(temp_file).st_mode & 0o777, 0o600)

        # Valid token returns 200 and exact M3U payload
        with urlopen(url, timeout=2.0) as resp:
            self.assertEqual(resp.getcode(), 200)
            fetched = resp.read().decode("utf-8")
        self.assertEqual(fetched, m3u_body)

        # Invalid token returns 403 Forbidden
        bad_url = f"http://127.0.0.1:{self.server.port}/playlist.m3u?token=wrongtoken"
        with self.assertRaises(HTTPError) as ctx:
            urlopen(bad_url, timeout=2.0)
        self.assertEqual(ctx.exception.code, 403)
        ctx.exception.close()

        # Calling start() again reuses existing port and serves updated content
        first_port = self.server.port
        updated_body = "#EXTM3U\n#EXTINF:-1,Track 2\nhttps://example.com/track2.mp4\n"
        url2 = self.server.start(updated_body)
        self.assertEqual(self.server.port, first_port)
        with urlopen(url2, timeout=2.0) as resp:
            self.assertEqual(resp.read().decode("utf-8"), updated_body)

        # stop() terminates subprocess and removes temp file
        proc = self.server.process
        self.server.stop()
        self.assertIsNone(self.server.process)
        self.assertIsNone(self.server.port)
        self.assertIsNotNone(proc.poll())
        self.assertFalse(os.path.exists(temp_file))

    def test_start_redacts_token_in_error_logs_on_timeout(self):
        """M3UServer.start redacts the server token from logged runtime errors."""
        secret_token = "a1b2c3d4e5f60718293a4b5c6d7e8f90"
        srv = M3UServer(REPO_ROOT, self.temp_playlists_dir, server_token=secret_token)

        fake_proc = MagicMock()
        fake_proc.poll.return_value = None
        fake_proc.stdout.readline.side_effect = ['{"status": "running", "port": 59999}\n', ""]
        fake_proc.stderr.readline.return_value = ""

        log_records = []

        class ListHandler(logging.Handler):
            def emit(self, record):
                log_records.append(self.format(record))

        handler = ListHandler()
        root_logger = logging.getLogger()
        root_logger.addHandler(handler)
        try:
            with patch("subprocess.Popen", return_value=fake_proc), \
                 patch("utils.m3u_server.urlopen", side_effect=OSError("refused")), \
                 patch("utils.m3u_server.time.sleep", return_value=None):
                res = srv.start("#EXTM3U\nhttps://example.com/a.mp4\n")
        finally:
            root_logger.removeHandler(handler)
            srv.stop()

        self.assertIsNone(res)
        combined_logs = "\n".join(log_records)
        self.assertNotIn(secret_token, combined_logs, "Raw server token must never appear in error logs")
        self.assertIn("[REDACTED]", combined_logs)


if __name__ == "__main__":
    unittest.main()
