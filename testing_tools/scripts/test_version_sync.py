import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from testing_tools import bump_version


class TestVersionSync(unittest.TestCase):
    def test_repo_versions_are_synchronized(self):
        res = bump_version.check_version_sync(REPO_ROOT)
        self.assertTrue(
            res["ok"],
            f"Version mismatch detected across tracked files: {res['mismatches']} (canonical={res['canonical']})",
        )

    def test_bump_semver_calculations(self):
        self.assertEqual(bump_version.bump_semver("3.1.0", "patch"), "3.1.1")
        self.assertEqual(bump_version.bump_semver("3.1.2", "minor"), "3.2.0")
        self.assertEqual(bump_version.bump_semver("3.1.2", "minor", by=3), "3.4.0")
        self.assertEqual(bump_version.bump_semver("3.4.5", "major"), "4.0.0")
        with self.assertRaises(ValueError):
            bump_version.bump_semver("invalid", "patch")
        with self.assertRaises(ValueError):
            bump_version.bump_semver("3.1.0", "minor", by=0)

    def test_lockstep_bump_and_mismatch_detection_in_temp_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "yt-tools").mkdir()
            (root / "testing_tools").mkdir()
            (root / "manifest.json").write_text(json.dumps({"name": "Ext", "version": "3.1.0"}, indent=2), encoding="utf-8")
            (root / "yt-tools" / "export_standalone.py").write_text('MANIFEST = {\n\t"version": "1.0.0",\n}\n', encoding="utf-8")
            (root / "native_host.py").write_text('HOST_VERSION = "1.1.1"\n', encoding="utf-8")
            (root / "testing_tools" / "package.json").write_text(json.dumps({"name": "t", "version": "1.0.0"}, indent=2), encoding="utf-8")

            before = bump_version.check_version_sync(root)
            self.assertFalse(before["ok"])
            self.assertIn("yt-tools/export_standalone.py", before["mismatches"])

            res = bump_version.bump_project_version(root, part="minor", by=3, reexport_standalone=False)
            self.assertEqual(res["old_version"], "3.1.0")
            self.assertEqual(res["new_version"], "3.4.0")

            after = bump_version.check_version_sync(root)
            self.assertTrue(after["ok"], f"Expected synced versions, got {after}")
            self.assertEqual(after["canonical"], "3.4.0")


if __name__ == "__main__":
    unittest.main()
