import os
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

import file_io
from playlist_tracker import PlaylistTracker
from utils import smart_resume


class _FakeIPCManager:
    """Drives PlaylistTracker._track() with a deterministic event queue."""

    def __init__(self, events):
        self._events = list(events)
        self._connected = True
        self.sent = []
        self.handlers = {}

    def connect(self, _path, timeout=0.1):
        self._connected = True
        return True

    def is_connected(self):
        return self._connected

    def send(self, payload, expect_response=True):
        self.sent.append(payload)
        return True

    def register_script_message_handler(self, name, fn):
        self.handlers[name] = fn

    def get_property(self, prop, timeout=0.2, default=None):
        return default

    def log_to_mpv(self, _msg):
        return None

    def receive_event(self, timeout=0.1):
        if self._events:
            return self._events.pop(0)
        return {"event": "shutdown"}

    def close(self):
        self._connected = False


class _InMemoryFileIO:
    """Minimal file_io stand-in that records shard + index updates."""

    def __init__(self, folder_id, playlist):
        self.folder_id = folder_id
        self.playlist = [dict(i) for i in playlist]
        self.index = {folder_id: {"name": folder_id, "item_count": len(playlist)}}

    def get_index(self):
        return self.index

    def _get_canonical_folder_id(self, folder_id, index=None):
        idx = index if index is not None else self.index
        for key in idx:
            if key.lower() == folder_id.lower():
                return key
        return folder_id

    def update_shard(self, folder_id, updater, update_index=False):
        canonical = self._get_canonical_folder_id(folder_id)
        entry = self.index.setdefault(canonical, {"name": canonical})
        res = updater(self.playlist, entry)
        return res is not False

    def is_youtube_url(self, url):
        return bool(url and ("youtube.com" in url or "youtu.be" in url))


class TestSmartResumeHelpers(unittest.TestCase):
    def test_evaluate_track_transition_forward_without_eof_preserves_resume(self):
        res = smart_resume.evaluate_track_transition(
            old_id="ep1",
            new_id="ep2",
            playlist_ids=["ep1", "ep2", "ep3"],
            old_already_completed=False,
        )
        self.assertTrue(res["is_forward"])
        self.assertTrue(res["should_save_old_resume"])
        self.assertFalse(res["promote_new_immediately"])

    def test_evaluate_track_transition_forward_after_eof_promotes_immediately(self):
        res = smart_resume.evaluate_track_transition(
            old_id="ep1",
            new_id="ep2",
            playlist_ids=["ep1", "ep2", "ep3"],
            old_already_completed=True,
        )
        self.assertTrue(res["is_forward"])
        self.assertFalse(res["should_save_old_resume"])
        self.assertTrue(res["promote_new_immediately"])

    def test_evaluate_track_transition_backward_does_not_promote(self):
        res = smart_resume.evaluate_track_transition(
            old_id="ep2",
            new_id="ep1",
            playlist_ids=["ep1", "ep2", "ep3"],
            old_already_completed=True,
        )
        self.assertFalse(res["is_forward"])
        self.assertFalse(res["should_save_old_resume"])
        self.assertFalse(res["promote_new_immediately"])

    def test_resolve_smart_resume_case_insensitive_index_and_unwatched_fallback(self):
        items = [
            {"id": "ep1", "watched": True},
            {"id": "ep2", "watched": True},
            {"id": "ep3", "watched": False},
        ]
        mock_fio = _InMemoryFileIO("Test", items)
        mock_fio.index["Test"]["last_played_id"] = "ep3"

        idx, target, reason = smart_resume.resolve_smart_resume_index(
            items, "test", mock_fio, enable_smart_resume=True
        )
        self.assertEqual((idx, target, reason), (2, "ep3", "last_played_id"))

        # Missing last_played_id falls back to first unwatched item (ep3), not index 0
        mock_fio.index["Test"].pop("last_played_id")
        idx, target, reason = smart_resume.resolve_smart_resume_index(
            items, "test", mock_fio, enable_smart_resume=True
        )
        self.assertEqual((idx, target, reason), (2, "ep3", "first_unwatched"))

        # Disabled returns index 0
        idx, target, reason = smart_resume.resolve_smart_resume_index(
            items, "test", mock_fio, enable_smart_resume=False
        )
        self.assertEqual((idx, target, reason), (0, None, "disabled"))


class TestPlaylistTrackerSmartResume(unittest.TestCase):
    def _drive_tracker(self, items, events, folder_id="test"):
        fio = _InMemoryFileIO(folder_id, items)
        messages = []
        tracker = PlaylistTracker(folder_id, items, fio, {}, "/tmp/fake.sock", messages.append)
        tracker.is_tracking = True
        fake_ipc = _FakeIPCManager(events)
        with patch("playlist_tracker.ipc_utils.IPCSocketManager", return_value=fake_ipc):
            tracker._track()
        tracker._commit_to_disk()
        return tracker, fio, messages

    def _time_events(self, start, end, step=1.0):
        events = []
        t = float(start)
        while t <= end + 1e-6:
            events.append({"event": "property-change", "name": "time-pos", "data": t})
            t += step
        return events

    def test_skip_endings_ep1_ep2_stop_mid_ep3_resumes_ep3(self):
        items = [
            {"id": "ep1", "url": "https://example.com/1.mp4", "title": "Ep 1"},
            {"id": "ep2", "url": "https://example.com/2.mp4", "title": "Ep 2"},
            {"id": "ep3", "url": "https://example.com/3.mp4", "title": "Ep 3"},
        ]
        events = [
            {"event": "property-change", "name": "user-data/id", "data": "ep1"},
            {"event": "property-change", "name": "duration", "data": 100.0},
            *self._time_events(0, 85),
            {"event": "property-change", "name": "user-data/id", "data": "ep2"},
            {"event": "property-change", "name": "duration", "data": 100.0},
            *self._time_events(0, 85),
            {"event": "property-change", "name": "user-data/id", "data": "ep3"},
            {"event": "property-change", "name": "duration", "data": 100.0},
            *self._time_events(0, 45),
            {"event": "end-file", "reason": "quit"},
            {"event": "shutdown"},
        ]

        _tracker, fio, msgs = self._drive_tracker(items, events)
        by_id = {i["id"]: i for i in fio.playlist}

        # Skipped episodes before EOF must keep their resume_time and watched_time
        self.assertEqual(by_id["ep1"].get("resume_time"), 85)
        self.assertGreaterEqual(by_id["ep1"].get("watched_time", 0), 80)
        self.assertEqual(by_id["ep2"].get("resume_time"), 85)
        self.assertGreaterEqual(by_id["ep2"].get("watched_time", 0), 80)
        self.assertEqual(by_id["ep3"].get("resume_time"), 45)
        self.assertGreaterEqual(by_id["ep3"].get("watched_time", 0), 40)
        self.assertEqual(fio.index["test"].get("last_played_id"), "ep3")

        # Shutdown played_ids must only contain EOF-completed items (none here)
        quit_msgs = [m for m in msgs if m.get("action") == "mpv_quitting"]
        self.assertEqual(len(quit_msgs), 1)
        self.assertEqual(quit_msgs[0].get("played_ids"), [])

        # Simulate MPV exit clearing currently_playing flags before next Play
        for item in fio.playlist:
            item["currently_playing"] = False

        idx, target, reason = smart_resume.resolve_smart_resume_index(
            fio.playlist, "test", fio, enable_smart_resume=True
        )
        self.assertEqual((idx, target, reason), (2, "ep3", "last_played_id"))

    def test_skip_ending_and_close_immediately_keeps_previous_last_played_until_eof(self):
        items = [
            {"id": "ep1", "url": "https://example.com/1.mp4", "title": "Ep 1"},
            {"id": "ep2", "url": "https://example.com/2.mp4", "title": "Ep 2"},
        ]
        events = [
            {"event": "property-change", "name": "user-data/id", "data": "ep1"},
            {"event": "property-change", "name": "duration", "data": 100.0},
            *self._time_events(0, 85),
            {"event": "property-change", "name": "user-data/id", "data": "ep2"},
            # User pauses/closes immediately before 2s of ep2 plays
            {"event": "shutdown"},
        ]

        _tracker, fio, _msgs = self._drive_tracker(items, events)
        by_id = {i["id"]: i for i in fio.playlist}
        self.assertEqual(fio.index["test"].get("last_played_id"), "ep1")
        self.assertEqual(by_id["ep1"].get("resume_time"), 85)

    def test_eof_then_advance_promotes_next_episode_immediately(self):
        """end-file (eof) followed immediately by user-data/id promotes ep2 even before Lua's script-message."""
        items = [
            {"id": "ep1", "url": "https://example.com/1.mp4", "title": "Ep 1"},
            {"id": "ep2", "url": "https://example.com/2.mp4", "title": "Ep 2"},
        ]
        events = [
            {"event": "property-change", "name": "user-data/id", "data": "ep1"},
            *self._time_events(0, 95),
            {"event": "end-file", "reason": "eof"},
            {"event": "property-change", "name": "user-data/id", "data": "ep2"},
            {"event": "shutdown"},
        ]

        _tracker, fio, msgs = self._drive_tracker(items, events)
        by_id = {i["id"]: i for i in fio.playlist}
        self.assertEqual(by_id["ep1"].get("resume_time"), 0)
        self.assertEqual(fio.index["test"].get("last_played_id"), "ep2")
        quit_msgs = [m for m in msgs if m.get("action") == "mpv_quitting"]
        self.assertEqual(quit_msgs[0].get("played_ids"), ["ep1"])

    def test_short_tail_resume_eof_under_5s_keeps_resume_zero_and_promotes_next(self):
        """Resuming <5s before EOF (where Lua suppresses item_natural_completion*) must not overwrite resume_time."""
        items = [
            {"id": "ep1", "url": "https://example.com/1.mp4", "title": "Ep 1", "resume_time": 97},
            {"id": "ep2", "url": "https://example.com/2.mp4", "title": "Ep 2"},
        ]
        events = [
            {"event": "property-change", "name": "user-data/id", "data": "ep1"},
            *self._time_events(97, 100),
            {"event": "end-file", "reason": "eof"},
            {"event": "property-change", "name": "user-data/id", "data": "ep2"},
            {"event": "shutdown"},
        ]

        _tracker, fio, msgs = self._drive_tracker(items, events)
        by_id = {i["id"]: i for i in fio.playlist}
        self.assertEqual(by_id["ep1"].get("resume_time"), 0)
        self.assertEqual(fio.index["test"].get("last_played_id"), "ep2")
        quit_msgs = [m for m in msgs if m.get("action") == "mpv_quitting"]
        self.assertEqual(quit_msgs[0].get("played_ids"), ["ep1"])

    def test_30s_watched_mark_does_not_skip_final_resume_save_on_partial_switch(self):
        items = [
            {"id": "ep1", "url": "https://example.com/1.mp4", "title": "Ep 1"},
            {"id": "ep2", "url": "https://example.com/2.mp4", "title": "Ep 2"},
        ]
        events = [
            {"event": "property-change", "name": "user-data/id", "data": "ep1"},
            # 42s triggers 30s local watched mark, but without EOF ep1 must still save resume_time
            *self._time_events(0, 42),
            {"event": "property-change", "name": "user-data/id", "data": "ep2"},
            {"event": "shutdown"},
        ]

        _tracker, fio, _msgs = self._drive_tracker(items, events)
        by_id = {i["id"]: i for i in fio.playlist}
        self.assertTrue(by_id["ep1"].get("watched"))
        self.assertEqual(by_id["ep1"].get("resume_time"), 42)

    def test_cross_session_watched_time_still_preserves_resume_on_skip(self):
        items = [
            {"id": "ep1", "url": "https://example.com/1.mp4", "title": "Ep 1", "watched_time": 50},
            {"id": "ep2", "url": "https://example.com/2.mp4", "title": "Ep 2"},
        ]
        events = [
            {"event": "property-change", "name": "user-data/id", "data": "ep1"},
            {"event": "property-change", "name": "duration", "data": 100.0},
            # 35s more + 50s persisted = 85s, but still no EOF so ep1 keeps its resume_time
            *self._time_events(50, 85),
            {"event": "property-change", "name": "user-data/id", "data": "ep2"},
            {"event": "shutdown"},
        ]

        _tracker, fio, _msgs = self._drive_tracker(items, events)
        by_id = {i["id"]: i for i in fio.playlist}
        self.assertEqual(by_id["ep1"].get("resume_time"), 85)
        self.assertEqual(fio.index["test"].get("last_played_id"), "ep1")


class TestFileIOSmartResumePersistence(unittest.TestCase):
    def test_merge_playlists_preserves_watched_time_when_browser_omits_it(self):
        existing = [{"id": "ep1", "resume_time": 120, "watched_time": 115, "last_modified": 100}]
        incoming = [{"id": "ep1", "resume_time": 125, "last_modified": 200}]
        merged = file_io._merge_playlists(existing, incoming)
        self.assertEqual(merged[0]["resume_time"], 125)
        self.assertEqual(merged[0]["watched_time"], 115)

    def test_save_library_batch_preserves_valid_last_played_id_on_null_sync(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            playlists_dir = os.path.join(tmpdir, "playlists")
            os.makedirs(playlists_dir, exist_ok=True)
            index_file = os.path.join(tmpdir, "index.json")

            with patch.object(file_io, "DATA_DIR", tmpdir), \
                 patch.object(file_io, "PLAYLISTS_DIR", playlists_dir), \
                 patch.object(file_io, "INDEX_FILE", index_file):
                ok = file_io.save_library_batch(
                    {
                        "test": {
                            "playlist": [{"id": "ep1", "url": "https://example.com/1.mp4"}],
                            "last_played_id": "ep1",
                        }
                    },
                    is_incremental=True,
                )
                self.assertTrue(ok)
                self.assertEqual(file_io.get_index()["test"]["last_played_id"], "ep1")

                # Browser syncs with last_played_id=None while ep1 is still in playlist
                ok = file_io.save_library_batch(
                    {
                        "test": {
                            "playlist": [{"id": "ep1", "url": "https://example.com/1.mp4"}],
                            "last_played_id": None,
                        }
                    },
                    is_incremental=True,
                )
                self.assertTrue(ok)
                self.assertEqual(file_io.get_index()["test"]["last_played_id"], "ep1")

                # Removing ep1 should NOT preserve stale last_played_id
                ok = file_io.save_library_batch(
                    {
                        "test": {
                            "playlist": [{"id": "ep2", "url": "https://example.com/2.mp4"}],
                            "last_played_id": None,
                        }
                    },
                    is_incremental=True,
                )
                self.assertTrue(ok)
                self.assertIsNone(file_io.get_index()["test"].get("last_played_id"))


if __name__ == "__main__":
    unittest.main()
