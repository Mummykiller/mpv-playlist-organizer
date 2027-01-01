import os
import sys
import tempfile
import unittest

os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
sys.dont_write_bytecode = True

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from testing_tools import file_size_budget


def _write_lines(root_dir: str, rel_path: str, line_count: int) -> None:
    full_path = os.path.join(root_dir, rel_path)
    os.makedirs(os.path.dirname(full_path), exist_ok=True)
    with open(full_path, "w", encoding="utf-8") as handle:
        handle.writelines(f"// line {i}\n" for i in range(1, line_count + 1))


class TestFileSizeBudget(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = self._tmp.name

    def tearDown(self):
        self._tmp.cleanup()

    def test_pass_band_all_three_tiers(self):
        _write_lines(self.root, "background/ok.js", 400)
        _write_lines(self.root, "utils/ok.py", 350)
        _write_lines(self.root, "testing_tools/scripts/test_ok.js", 600)
        _write_lines(self.root, "popup.css", 500)
        _write_lines(self.root, "popup.html", 450)

        res = file_size_budget.evaluate_file_size_budget(self.root, allowlist={}, use_git=False)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["checked"], 5)
        self.assertEqual(res["failed"], [])
        self.assertEqual(res["warned"], [])
        self.assertEqual(res["allowlisted"], [])
        self.assertEqual(res["hints"], [])

    def test_warn_band_all_three_tiers(self):
        _write_lines(self.root, "background/warn_prod.js", 401)
        _write_lines(self.root, "utils/warn_prod.py", 700)
        _write_lines(self.root, "testing_tools/scripts/test_warn.py", 601)
        _write_lines(self.root, "styles.css", 501)
        _write_lines(self.root, "panel.html", 1000)

        res = file_size_budget.evaluate_file_size_budget(self.root, allowlist={}, use_git=False)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["failed"], [])
        warn_by_path = {w["path"]: w for w in res["warned"]}
        self.assertEqual(
            set(warn_by_path.keys()),
            {
                "background/warn_prod.js",
                "utils/warn_prod.py",
                "testing_tools/scripts/test_warn.py",
                "styles.css",
                "panel.html",
            },
        )
        self.assertEqual(warn_by_path["background/warn_prod.js"]["limit"], 400)
        self.assertEqual(warn_by_path["testing_tools/scripts/test_warn.py"]["limit"], 600)
        self.assertEqual(warn_by_path["styles.css"]["limit"], 500)

        report = file_size_budget.format_report(res)
        self.assertIn("background/warn_prod.js: 401 lines (limit 400, band=warn", report)

    def test_hard_fail_all_three_tiers(self):
        _write_lines(self.root, "background/too_big.js", 701)
        _write_lines(self.root, "testing_tools/scripts/test_too_big.js", 1001)
        _write_lines(self.root, "popup.css", 1001)

        res = file_size_budget.evaluate_file_size_budget(self.root, allowlist={}, use_git=False)
        self.assertFalse(res["ok"])
        fail_by_path = {f["path"]: f for f in res["failed"]}
        self.assertEqual(
            set(fail_by_path.keys()),
            {"background/too_big.js", "testing_tools/scripts/test_too_big.js", "popup.css"},
        )
        self.assertEqual(fail_by_path["background/too_big.js"]["band"], "fail")
        self.assertEqual(fail_by_path["background/too_big.js"]["limit"], 700)
        self.assertEqual(fail_by_path["testing_tools/scripts/test_too_big.js"]["limit"], 1000)
        self.assertEqual(fail_by_path["popup.css"]["limit"], 1000)

        report = file_size_budget.format_report(res)
        self.assertIn("background/too_big.js: 701 lines (limit 700, band=fail", report)

    def test_ratchet_allowlist_pass_fail_and_shrink_hints(self):
        _write_lines(self.root, "legacy_ok.js", 850)
        _write_lines(self.root, "legacy_grew.js", 851)
        _write_lines(self.root, "legacy_shrunk_warn.js", 650)
        _write_lines(self.root, "legacy_shrunk_clean.js", 300)

        allowlist = {
            "legacy_ok.js": 850,
            "legacy_grew.js": 850,
            "legacy_shrunk_warn.js": 800,
            "legacy_shrunk_clean.js": 800,
            "legacy_deleted.py": 750,
        }
        res = file_size_budget.evaluate_file_size_budget(self.root, allowlist=allowlist, use_git=False)
        self.assertFalse(res["ok"])

        # Exactly 1 ratchet failure (grew 1 line past ceiling)
        self.assertEqual(len(res["failed"]), 1)
        self.assertEqual(res["failed"][0]["path"], "legacy_grew.js")
        self.assertEqual(res["failed"][0]["band"], "ratchet_fail")
        self.assertEqual(res["failed"][0]["limit"], 850)

        # Within ceiling remains in allowlisted
        self.assertEqual([a["path"] for a in res["allowlisted"]], ["legacy_ok.js"])

        # Shrunk below standard cap (700) emits hints; 650 still warns (>400)
        self.assertEqual([w["path"] for w in res["warned"]], ["legacy_shrunk_warn.js"])
        hint_paths = {h["path"] for h in res["hints"]}
        self.assertEqual(hint_paths, {"legacy_shrunk_warn.js", "legacy_shrunk_clean.js", "legacy_deleted.py"})

        report = file_size_budget.format_report(res, include_allowlisted=True)
        self.assertIn("legacy_grew.js: 851 lines (limit 850, band=ratchet_fail", report)
        self.assertIn("legacy_shrunk_warn.js (650 lines) is now <= standard cap (700)", report)

    def test_excludes_generated_and_standalone_outputs(self):
        _write_lines(self.root, "utils/domUtils.js", 1500)
        _write_lines(self.root, "testing_tools/scripts/bridge_contract.js", 1500)
        _write_lines(self.root, "yt-tools-standalone/popup.js", 1500)
        _write_lines(self.root, "utils/clean.js", 100)

        res = file_size_budget.evaluate_file_size_budget(self.root, allowlist={}, use_git=False)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["checked"], 1)
        self.assertEqual(res["failed"], [])

    def test_tight_headroom_threshold_and_output(self):
        _write_lines(self.root, "background/at_cap.js", 700)
        _write_lines(self.root, "background/near_cap.js", 690)
        _write_lines(self.root, "background/safe.js", 684)
        _write_lines(self.root, "background/over_cap.js", 701)
        _write_lines(self.root, "legacy_tight.js", 840)
        _write_lines(self.root, "legacy_safe.js", 820)

        allowlist = {
            "legacy_tight.js": 850,
            "legacy_safe.js": 850,
        }

        # Default (tight_threshold=None) omits tight section and preserves default behavior
        res_default = file_size_budget.evaluate_file_size_budget(
            self.root, allowlist=allowlist, use_git=False
        )
        self.assertNotIn("tight", res_default)
        default_report = file_size_budget.format_report(res_default)
        self.assertNotIn("TIGHT", default_report)

        # Default threshold = 15 lines
        res_tight = file_size_budget.evaluate_file_size_budget(
            self.root, allowlist=allowlist, use_git=False, tight_threshold=15
        )
        self.assertEqual(res_tight["tight_threshold"], 15)
        tight_paths = [item["path"] for item in res_tight["tight"]]
        # Sorted by remaining ascending, then lines descending
        self.assertEqual(
            tight_paths,
            ["background/at_cap.js", "legacy_tight.js", "background/near_cap.js"],
        )
        self.assertEqual(res_tight["tight"][0]["remaining"], 0)
        self.assertEqual(res_tight["tight"][1]["remaining"], 10)
        self.assertTrue(res_tight["tight"][1]["allowlisted"])
        self.assertEqual(res_tight["tight"][2]["remaining"], 10)
        self.assertFalse(res_tight["tight"][2]["allowlisted"])

        report = file_size_budget.format_report(res_tight)
        self.assertIn("File-size budget TIGHT (within 15 lines of cap, 3 file(s)):", report)
        self.assertIn("background/at_cap.js: 700 / 700 (0 remaining)", report)
        self.assertIn("legacy_tight.js: 840 / 850 (10 remaining, allowlisted)", report)
        self.assertIn("background/near_cap.js: 690 / 700 (10 remaining)", report)
        self.assertNotIn("background/safe.js: 684 / 700", report)

        # Narrower threshold = 5 lines only matches at_cap.js
        res_narrow = file_size_budget.evaluate_file_size_budget(
            self.root, allowlist=allowlist, use_git=False, tight_threshold=5
        )
        self.assertEqual([item["path"] for item in res_narrow["tight"]], ["background/at_cap.js"])

        # CLI argument parser supports --tight, --tight N, and --tight=N
        self.assertIsNone(file_size_budget._parse_tight_arg([]))
        self.assertEqual(file_size_budget._parse_tight_arg(["--tight"]), 15)
        self.assertEqual(file_size_budget._parse_tight_arg(["--tight", "--json"]), 15)
        self.assertEqual(file_size_budget._parse_tight_arg(["--tight", "25"]), 25)
        self.assertEqual(file_size_budget._parse_tight_arg(["--tight=8"]), 8)
        with self.assertRaises(ValueError):
            file_size_budget._parse_tight_arg(["--tight", "-1"])
        with self.assertRaises(ValueError):
            file_size_budget._parse_tight_arg(["--tight=abc"])


if __name__ == "__main__":
    unittest.main()
