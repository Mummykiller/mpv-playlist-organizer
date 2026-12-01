import io
import json
import os
import shutil
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from base_test import BaseTestCase, PROJECT_ROOT

import create_release


class TestCreateRelease(BaseTestCase):
    """Tests testing_tools/create_release.py against an isolated temporary repository copy."""

    def _copy_repo_to_temp(self) -> str:
        repo_copy = os.path.join(self.test_dir, "repo_copy")
        skip_heavy = {
            ".git",
            "node_modules",
            ".venv",
            "__pycache__",
            "mpv-playlist-organizer-release",
            "yt-tools-legacy",
            "yt-tools-standalone",
        }

        def _ignore_heavy(_src, names):
            return [n for n in names if n in skip_heavy or n.endswith((".pyc", ".pyo"))]

        shutil.copytree(PROJECT_ROOT, repo_copy, ignore=_ignore_heavy, symlinks=False)
        return repo_copy

    def test_create_release_manifest_completeness_permissions_and_ignores(self):
        """create_release packages all manifest.json assets with 0o644 permissions and excludes ignored patterns."""
        repo_copy = self._copy_repo_to_temp()
        release_dir = os.path.join(self.test_dir, "out_release")

        # Plant files that must be excluded by IGNORE_PATTERNS / markdown filter
        synthetic_ignored = [
            os.path.join(repo_copy, "sample.lock"),
            os.path.join(repo_copy, "ext_mod.pyd"),
            os.path.join(repo_copy, "cached$py.class"),
            os.path.join(repo_copy, "debug.log"),
            os.path.join(repo_copy, "scratch.tmp"),
            os.path.join(repo_copy, "backup.bak"),
            os.path.join(repo_copy, "EXTRA_NOTES.md"),
            os.path.join(repo_copy, ".venv", "bin", "python"),
            os.path.join(repo_copy, ".agents", "plugin.json"),
            os.path.join(repo_copy, "mpv_scripts", "vulkan_fallback.lua"),
        ]
        for path in synthetic_ignored:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as fh:
                fh.write("ignored\n")

        # Plant a restrictive 0o600 regular asset and an executable script to verify normalization
        restrictive_css = os.path.join(repo_copy, "popup.css")
        if os.name != "nt" and os.path.isfile(restrictive_css):
            os.chmod(restrictive_css, 0o600)
        if os.name != "nt":
            os.chmod(os.path.join(repo_copy, "native_host.py"), 0o700)

        with patch("sys.stdout", new_callable=io.StringIO):
            result_dir = create_release.create_release(root_dir=repo_copy, release_dir=release_dir)

        self.assertEqual(result_dir, release_dir)
        self.assertTrue(os.path.isdir(release_dir))

        # 1. Verify every asset referenced in manifest.json exists in the packaged release
        manifest_path = os.path.join(release_dir, "manifest.json")
        self.assertTrue(os.path.isfile(manifest_path))
        with open(manifest_path, "r", encoding="utf-8") as fh:
            manifest = json.load(fh)

        referenced_assets = set()
        bg = manifest.get("background", {})
        if isinstance(bg, dict) and bg.get("service_worker"):
            referenced_assets.add(bg["service_worker"])
        for cs in manifest.get("content_scripts", []):
            for js_rel in cs.get("js", []):
                referenced_assets.add(js_rel)
            for css_rel in cs.get("css", []):
                referenced_assets.add(css_rel)
        action = manifest.get("action", {})
        if action.get("default_popup"):
            referenced_assets.add(action["default_popup"])
        for icon_rel in (action.get("default_icon") or {}).values():
            referenced_assets.add(icon_rel)
        for icon_rel in (manifest.get("icons") or {}).values():
            referenced_assets.add(icon_rel)

        self.assertGreater(len(referenced_assets), 10)
        for asset_rel in sorted(referenced_assets):
            asset_abs = os.path.join(release_dir, asset_rel)
            self.assertTrue(os.path.isfile(asset_abs), f"Missing manifest asset in release: {asset_rel}")

        # 2. Verify POSIX permissions: 0o644 on utils/*.js & regular files, 0o755 on dirs & executables
        if os.name != "nt":
            utils_dir = os.path.join(release_dir, "utils")
            self.assertEqual(os.stat(release_dir).st_mode & 0o777, 0o755)
            self.assertEqual(os.stat(utils_dir).st_mode & 0o777, 0o755)
            for fname in os.listdir(utils_dir):
                if fname.endswith(".js"):
                    fpath = os.path.join(utils_dir, fname)
                    mode = os.stat(fpath).st_mode & 0o777
                    self.assertEqual(mode, 0o644, f"Expected 0o644 on release utils/{fname}, got {oct(mode)}")

            self.assertEqual(os.stat(os.path.join(release_dir, "popup.css")).st_mode & 0o777, 0o644)
            self.assertEqual(os.stat(os.path.join(release_dir, "native_host.py")).st_mode & 0o777, 0o755)

        # 3. Verify ignored artifacts & non-README markdown files are excluded while README.md is kept
        self.assertTrue(os.path.isfile(os.path.join(release_dir, "README.md")))
        must_not_exist = [
            "sample.lock",
            "ext_mod.pyd",
            "cached$py.class",
            "debug.log",
            "scratch.tmp",
            "backup.bak",
            "EXTRA_NOTES.md",
            "GEMINI.md",
            ".venv",
            ".agents",
            "testing_tools",
            "mcp_server",
            os.path.join("mpv_scripts", "vulkan_fallback.lua"),
        ]
        for rel in must_not_exist:
            self.assertFalse(
                os.path.exists(os.path.join(release_dir, rel)),
                f"Ignored path leaked into release: {rel}",
            )

    def test_create_release_invokes_generate_js_with_dash_b(self):
        """create_release passes -B to sys.executable when invoking generate_js.py."""
        repo_copy = os.path.join(self.test_dir, "mini_repo")
        os.makedirs(os.path.join(repo_copy, "testing_tools"), exist_ok=True)
        with open(os.path.join(repo_copy, "README.md"), "w", encoding="utf-8") as fh:
            fh.write("# Readme\n")
        release_dir = os.path.join(self.test_dir, "mini_release")

        seen_cmds = []

        def fake_run(cmd, **_kwargs):
            seen_cmds.append(cmd)

        with patch.object(create_release.subprocess, "run", side_effect=fake_run), \
             patch("sys.stdout", new_callable=io.StringIO):
            create_release.create_release(root_dir=repo_copy, release_dir=release_dir)

        self.assertEqual(len(seen_cmds), 1)
        self.assertEqual(seen_cmds[0][0], sys.executable)
        self.assertEqual(seen_cmds[0][1], "-B")
        self.assertTrue(seen_cmds[0][2].endswith("generate_js.py"))


if __name__ == "__main__":
    unittest.main()
