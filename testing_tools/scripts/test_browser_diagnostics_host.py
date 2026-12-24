import os
import stat
import sys
import unittest
from types import SimpleNamespace

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
MCP_DIR = os.path.join(REPO_ROOT, "mcp_server")
if MCP_DIR not in sys.path:
    sys.path.insert(0, MCP_DIR)

import browser_diagnostics
from testing_tools.base_test import BaseTestCase
from utils import native_link
from utils.handlers.data_handler import DataHandler


class TestBrowserDiagnosticsHost(BaseTestCase):
    def setUp(self):
        super().setUp()
        ctx = SimpleNamespace(
            data_dir=self.test_dir,
            script_dir=REPO_ROOT,
            mpv=None,
            io=None,
            services=None,
            ipc=None,
            sender=None,
            diagnostic_collector=None,
        )
        self.handler = DataHandler(ctx)

    def test_save_and_inspect_browser_diagnostics_snapshot(self):
        # Missing snapshot returns clean empty response without creating files
        empty_res = browser_diagnostics.inspect_browser_diagnostics(data_dir=self.test_dir)
        self.assertTrue(empty_res["ok"])
        self.assertFalse(empty_res["snapshot_exists"])
        self.assertEqual(empty_res["entries"], [])

        snapshot = {
            "schemaVersion": 1,
            "exportedAt": "2026-12-24T09:00:00.000Z",
            "counts": {"errors": 1, "warnings": 1, "unique": 2, "totalOccurrences": 4},
            "entries": [
                {
                    "id": "d_00000001",
                    "level": "error",
                    "context": "yt_main",
                    "area": "player",
                    "message": f"Failed at {self.test_dir}/secret.json",
                    "stackSnippet": "at yt_player.js:10",
                    "urlPath": "www.youtube.com/watch",
                    "firstSeen": 1700000000000,
                    "lastSeen": 1700000005000,
                    "count": 3,
                },
                {
                    "id": "d_00000002",
                    "level": "warn",
                    "context": "background",
                    "area": "storage",
                    "message": "Storage quota warning",
                    "stackSnippet": "",
                    "urlPath": "",
                    "firstSeen": 1700000001000,
                    "lastSeen": 1700000002000,
                    "count": 1,
                },
            ],
        }

        # Verify translator routes save_browser_diagnostics -> DataSyncRequest
        translated = native_link.translate({"action": "save_browser_diagnostics", "data": snapshot})
        self.assertIsInstance(translated, native_link.DataSyncRequest)
        res = self.handler.handle_save_browser_diagnostics(translated)
        self.assertTrue(res["success"])

        snap_path = os.path.join(self.test_dir, "browser_diagnostics.json")
        self.assertTrue(os.path.isfile(snap_path))
        if os.name == "posix":
            mode = stat.S_IMODE(os.stat(snap_path).st_mode)
            self.assertEqual(mode, 0o600, "Snapshot file must be 0o600 on POSIX")

        with open(snap_path, "r", encoding="utf-8") as fh:
            raw_text = fh.read()
        self.assertNotIn(self.test_dir, raw_text, "Data dir path must be masked on disk")

        # Inspect all
        inspected = browser_diagnostics.inspect_browser_diagnostics(data_dir=self.test_dir)
        self.assertTrue(inspected["ok"])
        self.assertTrue(inspected["snapshot_exists"])
        self.assertEqual(inspected["counts"]["errors"], 1)
        self.assertEqual(inspected["counts"]["warnings"], 1)
        self.assertEqual(inspected["counts"]["totalOccurrences"], 4)

        # Filter by level=warn
        warns = browser_diagnostics.inspect_browser_diagnostics(level="warn", data_dir=self.test_dir)
        self.assertEqual(len(warns["entries"]), 1)
        self.assertEqual(warns["entries"][0]["area"], "storage")

        # Filter by grep
        matched = browser_diagnostics.inspect_browser_diagnostics(grep="yt_player", data_dir=self.test_dir)
        self.assertEqual(len(matched["entries"]), 1)
        self.assertEqual(matched["entries"][0]["context"], "yt_main")

    def test_save_rejects_invalid_and_oversized_payloads(self):
        bad_req = native_link.DataSyncRequest(action="save_browser_diagnostics", data="not-a-dict")
        bad_res = self.handler.handle_save_browser_diagnostics(bad_req)
        self.assertFalse(bad_res["success"])

        huge_req = native_link.DataSyncRequest(
            action="save_browser_diagnostics",
            data={"entries": [{"message": "A" * 120_000}]},
        )
        huge_res = self.handler.handle_save_browser_diagnostics(huge_req)
        self.assertFalse(huge_res["success"])


if __name__ == "__main__":
    unittest.main()
