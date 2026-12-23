import os
import sys
import unittest
from unittest.mock import patch

# Prevent __pycache__ generation
sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from base_test import BaseTestCase

import file_io
from utils import fallback_sync


class TestFallbackSync(BaseTestCase):
    """Regression tests for utils/fallback_sync.py (sync_state)."""

    def setUp(self):
        super().setUp()
        self.orig_data_dir = file_io.DATA_DIR
        file_io.initialize_paths(self.test_dir)

    def tearDown(self):
        file_io.initialize_paths(self.orig_data_dir)
        super().tearDown()

    def _seed_folder(self, folder_id, items, last_played_id=None):
        index = file_io.get_index()
        entry = {"name": folder_id, "count": len(items)}
        if last_played_id is not None:
            entry["last_played_id"] = last_played_id
        index[folder_id] = entry
        file_io.save_index(index)
        file_io.save_playlist_shard(folder_id, items)

    def test_case_insensitive_canonical_lookup_and_unknown_folder(self):
        """sync_state resolves canonical folder IDs case-insensitively and rejects unknown folders."""
        self._seed_folder(
            "MyAnime",
            [{"id": "ep1", "url": "https://example.com/ep1.mp4", "resume_time": 0, "last_modified": 1000}],
        )

        ok, msg = fallback_sync.sync_state(
            "myanime",
            "ep1",
            resume_time=45,
            update_last_played=True,
        )
        self.assertTrue(ok, msg)

        shard = file_io.get_playlist_shard("MyAnime")
        self.assertEqual(shard[0]["resume_time"], 45)
        index = file_io.get_index()
        self.assertEqual(index["MyAnime"].get("last_played_id"), "ep1")

        # Unknown folder must return (False, ...)
        ok_unknown, err_unknown = fallback_sync.sync_state("UnknownFolder", "ep1", resume_time=10)
        self.assertFalse(ok_unknown)
        self.assertIn("not found", err_unknown.lower())

    def test_smart_resume_toggle_drift_threshold_and_reset_to_zero(self):
        """enable_smart_resume gates resume_time updates; >2s drift or reset to 0 persists, <=2s drift skips."""
        self._seed_folder(
            "ResumeFolder",
            [{"id": "ep1", "url": "https://example.com/ep1.mp4", "resume_time": 50, "last_modified": 1000}],
        )

        # 1. enable_smart_resume=False skips updating resume_time
        settings = file_io.get_settings()
        settings["enable_smart_resume"] = False
        file_io.set_settings(settings)

        ok, msg = fallback_sync.sync_state("ResumeFolder", "ep1", resume_time=120)
        self.assertTrue(ok, msg)
        shard = file_io.get_playlist_shard("ResumeFolder")
        self.assertEqual(shard[0]["resume_time"], 50)
        self.assertEqual(shard[0]["last_modified"], 1000)

        # 2. enable_smart_resume=True: <=2s drift is skipped
        settings["enable_smart_resume"] = True
        file_io.set_settings(settings)

        ok, msg = fallback_sync.sync_state("ResumeFolder", "ep1", resume_time=52)
        self.assertTrue(ok, msg)
        shard = file_io.get_playlist_shard("ResumeFolder")
        self.assertEqual(shard[0]["resume_time"], 50)
        self.assertEqual(shard[0]["last_modified"], 1000)

        # 3. enable_smart_resume=True: >2s delta updates resume_time and last_modified
        ok, msg = fallback_sync.sync_state("ResumeFolder", "ep1", resume_time=53)
        self.assertTrue(ok, msg)
        shard = file_io.get_playlist_shard("ResumeFolder")
        self.assertEqual(shard[0]["resume_time"], 53)
        self.assertGreater(shard[0]["last_modified"], 1000)

        # 4. Resetting to 0 always updates resume_time
        ok, msg = fallback_sync.sync_state("ResumeFolder", "ep1", resume_time=0)
        self.assertTrue(ok, msg)
        shard = file_io.get_playlist_shard("ResumeFolder")
        self.assertEqual(shard[0]["resume_time"], 0)

    def test_mark_watched_subprocess_guards_and_persistence(self):
        """mark_watched skips subprocess when already marked or yt_mark_watched=False; persists on success."""
        # Case A: Already marked_as_watched=True -> skip mark_video_as_watched subprocess
        self._seed_folder(
            "YtFolder",
            [
                {
                    "id": "v1",
                    "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                    "marked_as_watched": True,
                    "watched": True,
                },
                {
                    "id": "v2",
                    "url": "https://www.youtube.com/watch?v=9bZkp7q19f0",
                    "marked_as_watched": False,
                    "watched": False,
                },
                {
                    "id": "v3",
                    "url": "https://www.youtube.com/watch?v=3JZ_D3ELwOQ",
                    "marked_as_watched": False,
                    "watched": False,
                },
            ],
        )

        settings = file_io.get_settings()
        settings["yt_mark_watched"] = True
        file_io.set_settings(settings)

        with patch.object(fallback_sync, "mark_video_as_watched", return_value=(True, "Success")) as mock_mark:
            ok, msg = fallback_sync.sync_state(
                "YtFolder",
                "v1",
                mark_watched=True,
                url="https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                cookies="firefox",
            )
            self.assertTrue(ok, msg)
            mock_mark.assert_not_called()

        # Case B: yt_mark_watched=False -> skip mark_video_as_watched subprocess, mark watched locally
        settings["yt_mark_watched"] = False
        file_io.set_settings(settings)

        with patch.object(fallback_sync, "mark_video_as_watched", return_value=(True, "Success")) as mock_mark:
            ok, msg = fallback_sync.sync_state(
                "YtFolder",
                "v2",
                mark_watched=True,
                url="https://www.youtube.com/watch?v=9bZkp7q19f0",
                cookies="firefox",
            )
            self.assertTrue(ok, msg)
            mock_mark.assert_not_called()

        shard = file_io.get_playlist_shard("YtFolder")
        v2 = next(i for i in shard if i["id"] == "v2")
        self.assertTrue(v2.get("watched"))

        # Case C: yt_mark_watched=True and not yet marked -> calls mark_video_as_watched and sets both flags
        settings["yt_mark_watched"] = True
        file_io.set_settings(settings)

        with patch.object(fallback_sync, "mark_video_as_watched", return_value=(True, "Success")) as mock_mark:
            ok, msg = fallback_sync.sync_state(
                "YtFolder",
                "v3",
                mark_watched=True,
                url="https://www.youtube.com/watch?v=3JZ_D3ELwOQ",
                cookies="firefox",
                ua="TestUA",
            )
            self.assertTrue(ok, msg)
            mock_mark.assert_called_once_with(
                "https://www.youtube.com/watch?v=3JZ_D3ELwOQ",
                "firefox",
                "TestUA",
            )

        shard = file_io.get_playlist_shard("YtFolder")
        v3 = next(i for i in shard if i["id"] == "v3")
        self.assertTrue(v3.get("marked_as_watched"))
        self.assertTrue(v3.get("watched"))


if __name__ == "__main__":
    unittest.main()
