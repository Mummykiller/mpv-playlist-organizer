import os
import sys
import tempfile
import unittest
from unittest.mock import patch

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MCP_DIR = os.path.join(PROJECT_ROOT, "mcp_server")
for path_entry in (PROJECT_ROOT, MCP_DIR):
    if path_entry not in sys.path:
        sys.path.insert(0, path_entry)

import common  # noqa: E402
import drift_tools  # noqa: E402
import tools_impl  # noqa: E402
import verify_changes  # noqa: E402
import verify_tools  # noqa: E402


class TestPycacheCleanup(unittest.TestCase):
    def test_cleanup_repo_pycache_removes_repo_bytecode_and_respects_skips(self):
        with tempfile.TemporaryDirectory(prefix="mpv_pycache_cleanup_") as tmp_dir:
            repo_dir = os.path.join(tmp_dir, "repo")
            outside_dir = os.path.join(tmp_dir, "outside")
            os.makedirs(os.path.join(repo_dir, "utils", "__pycache__"))
            os.makedirs(os.path.join(repo_dir, ".venv", "lib", "__pycache__"))
            os.makedirs(os.path.join(repo_dir, "node_modules", "pkg", "__pycache__"))
            os.makedirs(outside_dir)

            keep_py = os.path.join(repo_dir, "utils", "mod.py")
            nested_pyc = os.path.join(repo_dir, "utils", "__pycache__", "mod.cpython-312.pyc")
            stray_pyc = os.path.join(repo_dir, "stray.pyc")
            stray_pyo = os.path.join(repo_dir, "utils", "legacy.pyo")
            venv_pyc = os.path.join(repo_dir, ".venv", "lib", "__pycache__", "keep.pyc")
            nm_pyc = os.path.join(repo_dir, "node_modules", "pkg", "__pycache__", "keep.pyc")
            outside_file = os.path.join(outside_dir, "sentinel.txt")

            for fpath in (keep_py, nested_pyc, stray_pyc, stray_pyo, venv_pyc, nm_pyc, outside_file):
                with open(fpath, "w", encoding="utf-8") as fh:
                    fh.write("x")

            link_pycache = os.path.join(repo_dir, "__pycache__")
            os.symlink(outside_dir, link_pycache)

            removed = verify_changes.cleanup_repo_pycache(repo_dir)

            self.assertFalse(os.path.exists(os.path.join(repo_dir, "utils", "__pycache__")))
            self.assertFalse(os.path.exists(stray_pyc))
            self.assertFalse(os.path.exists(stray_pyo))
            self.assertTrue(os.path.isfile(keep_py))
            self.assertTrue(os.path.isfile(venv_pyc))
            self.assertTrue(os.path.isfile(nm_pyc))
            self.assertTrue(os.path.islink(link_pycache))
            self.assertTrue(os.path.isfile(outside_file))
            self.assertIn(os.path.join("utils", "__pycache__"), removed)
            self.assertIn("stray.pyc", removed)
            self.assertIn(os.path.join("utils", "legacy.pyo"), removed)

    def test_verify_changes_main_runs_cleanup_in_finally_on_success_and_failure(self):
        with (
            patch.object(verify_changes, "run_step", side_effect=[True, True]),
            patch.object(verify_changes, "cleanup_repo_pycache") as mock_cleanup,
            patch.object(sys, "argv", ["verify_changes.py"]),
        ):
            verify_changes.main()
            mock_cleanup.assert_called_once()

        with (
            patch.object(verify_changes, "run_step", return_value=False),
            patch.object(verify_changes, "cleanup_repo_pycache") as mock_cleanup,
            patch.object(sys, "argv", ["verify_changes.py"]),
        ):
            with self.assertRaises(SystemExit) as ctx:
                verify_changes.main()
            self.assertEqual(ctx.exception.code, 1)
            mock_cleanup.assert_called_once()

    def test_verify_repo_runs_cleanup_in_finally_on_success_and_error(self):
        with (
            patch.object(verify_tools, "_run_build", return_value={"ok": True, "mode": "build"}),
            patch.object(verify_changes, "cleanup_repo_pycache") as mock_cleanup,
        ):
            res = tools_impl.verify_repo(mode="build")
            self.assertTrue(res["ok"])
            mock_cleanup.assert_called_once_with(common.REPO_ROOT)

        with (
            patch.object(verify_tools, "_run_build", side_effect=RuntimeError("boom")),
            patch.object(verify_changes, "cleanup_repo_pycache") as mock_cleanup,
        ):
            with self.assertRaises(RuntimeError):
                tools_impl.verify_repo(mode="build")
            mock_cleanup.assert_called_once_with(common.REPO_ROOT)

    def test_check_repo_drift_remains_readonly_for_pycache(self):
        with tempfile.TemporaryDirectory(prefix="mpv_drift_ro_") as tmp_dir:
            pycache_dir = os.path.join(tmp_dir, "pkg", "__pycache__")
            os.makedirs(pycache_dir)
            pyc_file = os.path.join(pycache_dir, "mod.cpython-312.pyc")
            with open(pyc_file, "w", encoding="utf-8") as fh:
                fh.write("x")

            fake_computed = {
                "js_drift": [],
                "contract_drift": {"drifted": False, "content_diff": False},
                "js_targets": {},
            }
            fake_yt = {"present": False, "drifted": False}

            with (
                patch.object(common, "REPO_ROOT", tmp_dir),
                patch.object(drift_tools, "_compute_generated_drift", return_value=fake_computed),
                patch.object(common, "_run_cmd", return_value=(0, "", "")),
                patch.object(drift_tools, "_check_yt_tools_standalone_drift", return_value=fake_yt),
            ):
                res = tools_impl.check_repo_drift(include_pycache=True)

            self.assertFalse(res["ok"])
            self.assertEqual(res["pycache"]["count"], 1)
            self.assertTrue(os.path.isdir(pycache_dir))
            self.assertTrue(os.path.isfile(pyc_file))


if __name__ == "__main__":
    unittest.main()
