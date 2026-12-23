import os
import sys
import unittest

# Prevent __pycache__ generation
sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from utils.smart_reorder import SmartReorder


class TestSmartReorder(unittest.TestCase):
    """Regression tests for utils/smart_reorder.py (SmartReorder)."""

    def setUp(self):
        self.reorder = SmartReorder(threshold=0.85)

    def test_natural_numeric_episode_order(self):
        """Episodes sort numerically (1, 2, 10, 12.5) rather than lexicographically."""
        items = [
            {"id": "a", "title": "Frieren Ep 2"},
            {"id": "b", "title": "Frieren Ep 10"},
            {"id": "c", "title": "Frieren Ep 12.5"},
            {"id": "d", "title": "Frieren Ep 1"},
        ]
        ordered = self.reorder.organize(items)
        self.assertEqual(
            [item["title"] for item in ordered],
            [
                "Frieren Ep 1",
                "Frieren Ep 2",
                "Frieren Ep 10",
                "Frieren Ep 12.5",
            ],
        )

    def test_season_and_episode_extraction(self):
        """extract_metadata parses SxEy and Season N - M without misreading season number as episode."""
        self.assertEqual(self.reorder.extract_metadata("Show s2e12"), (2, 12.0))
        self.assertEqual(self.reorder.extract_metadata("Show s2e2"), (2, 2.0))
        self.assertEqual(self.reorder.extract_metadata("Show s1e10"), (1, 10.0))
        self.assertEqual(self.reorder.extract_metadata("Show Season 2 - 05"), (2, 5.0))

        items = [
            {"title": "Show s2e12"},
            {"title": "Show s2e2"},
            {"title": "Show s1e10"},
            {"title": "Show Season 2 - 05"},
        ]
        ordered = self.reorder.organize(items)
        self.assertEqual(
            [item["title"] for item in ordered],
            [
                "Show s1e10",
                "Show s2e2",
                "Show Season 2 - 05",
                "Show s2e12",
            ],
        )

    def test_show_titles_containing_numbers(self):
        """Titles containing numbers ('86 - 10', 'Mob Psycho 100 - 05') stay grouped and sort by trailing episode."""
        self.assertEqual(self.reorder.normalize_title("86 - 10"), "86")
        self.assertEqual(self.reorder.normalize_title("86 - 02"), "86")
        self.assertEqual(self.reorder.extract_metadata("86 - 10"), (0, 10.0))
        self.assertEqual(self.reorder.extract_metadata("86 - 02"), (0, 2.0))

        self.assertEqual(self.reorder.normalize_title("Mob Psycho 100 - 05"), "mob psycho 100")
        self.assertEqual(self.reorder.normalize_title("Mob Psycho 100 - 01"), "mob psycho 100")
        self.assertEqual(self.reorder.extract_metadata("Mob Psycho 100 - 05"), (0, 5.0))
        self.assertEqual(self.reorder.extract_metadata("Mob Psycho 100 - 01"), (0, 1.0))

        items = [
            {"title": "86 - 10"},
            {"title": "Mob Psycho 100 - 05"},
            {"title": "86 - 02"},
            {"title": "Mob Psycho 100 - 01"},
        ]
        ordered = self.reorder.organize(items)
        self.assertEqual(
            [item["title"] for item in ordered],
            [
                "86 - 02",
                "86 - 10",
                "Mob Psycho 100 - 01",
                "Mob Psycho 100 - 05",
            ],
        )

    def test_unnumbered_distinct_titles_preserve_group_appearance_order(self):
        """Unnumbered / distinct titles preserve their original appearance order."""
        items = [
            {"title": "Spirited Away"},
            {"title": "Princess Mononoke"},
            {"title": "Akira"},
            {"title": "Your Name"},
        ]
        ordered = self.reorder.organize(items)
        self.assertEqual(
            [item["title"] for item in ordered],
            [
                "Spirited Away",
                "Princess Mononoke",
                "Akira",
                "Your Name",
            ],
        )


if __name__ == "__main__":
    unittest.main()
