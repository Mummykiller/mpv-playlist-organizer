import os
import sys
import unittest
import json
import socket
import threading
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from base_test import BaseTestCase

import file_io
from utils import ipc_utils, session_services, url_analyzer
from mpv_session import MpvSessionManager
from playlist_tracker import PlaylistTracker

class TestPlaybackIPCConcurrency(BaseTestCase):
    """Verifies PY-H3, PY-M1, PY-M2, PY-M3, PY-M4, PY-M5, PY-M6, PY-M8, PY-M10, PY-M11, PY-M12, PY-M13, PY-M14."""

    def setUp(self):
        super().setUp()
        self.orig_data_dir = file_io.DATA_DIR
        file_io.initialize_paths(self.test_dir)

    def tearDown(self):
        file_io.initialize_paths(self.orig_data_dir)
        super().tearDown()

    def test_verify_mpv_process_rejects_unrelated_pid(self):
        """Fix PY-H3: verify_mpv_process should reject non-mpv running PIDs (like python itself)."""
        my_pid = os.getpid()
        # My process is python, not mpv
        self.assertFalse(ipc_utils.verify_mpv_process(my_pid))
        self.assertFalse(ipc_utils.verify_mpv_process(-1))
        self.assertFalse(ipc_utils.verify_mpv_process(99999999))

    def test_verify_mpv_process_with_matching_ipc(self):
        """Fix PY-H3: verify_mpv_process succeeds if IPC returns matching pid."""
        with patch.object(ipc_utils.IPCSocketManager, 'connect', return_value=True), \
             patch.object(ipc_utils.IPCSocketManager, 'get_property', return_value=1234), \
             patch.object(ipc_utils.IPCSocketManager, 'close', return_value=None), \
             patch.object(ipc_utils, 'is_pid_running', return_value=True):
            self.assertTrue(ipc_utils.verify_mpv_process(1234, ipc_path="/tmp/fake_socket"))
            self.assertFalse(ipc_utils.verify_mpv_process(5678, ipc_path="/tmp/fake_socket"))

    def test_launcher_service_close_refuses_unverified_pid(self):
        """Fix PY-H3: LauncherService.close() must never send signals to unverified PIDs."""
        session_mock = MagicMock()
        session_mock.is_alive = True
        session_mock.pid = 98765
        session_mock.ipc_path = "/tmp/fake.sock"
        session_mock.ipc_manager = None
        session_mock.process = None
        session_mock.manual_quit = False
        session_mock.is_closing = False
        session_mock.sync_lock = MagicMock()
        session_mock.sync_lock.__enter__ = MagicMock(return_value=session_mock)
        session_mock.sync_lock.__exit__ = MagicMock(return_value=None)

        launcher = session_services.LauncherService(session_mock)
        with patch.object(ipc_utils, 'verify_mpv_process', return_value=False), \
             patch('os.kill') as mock_kill, \
             patch('subprocess.run') as mock_subproc:
            res = launcher.close()
            self.assertTrue(res.get("success"))
            mock_kill.assert_not_called()
            mock_subproc.assert_not_called()

    def test_is_socket_stale_handles_timeout_as_busy(self):
        """Fix PY-M1: _is_socket_stale treats timeouts as busy (False), not stale (True)."""
        with patch('socket.socket') as mock_sock_cls:
            mock_sock = MagicMock()
            mock_sock.connect.side_effect = socket.timeout()
            mock_sock_cls.return_value = mock_sock
            with patch('os.path.exists', return_value=True), patch('platform.system', return_value='Linux'):
                self.assertFalse(ipc_utils.IPCSocketManager._is_socket_stale("/tmp/fake_sock"))

        with patch('socket.socket') as mock_sock_cls:
            mock_sock = MagicMock()
            mock_sock.connect.side_effect = ConnectionRefusedError()
            mock_sock_cls.return_value = mock_sock
            with patch('os.path.exists', return_value=True), patch('platform.system', return_value='Linux'):
                self.assertTrue(ipc_utils.IPCSocketManager._is_socket_stale("/tmp/fake_sock"))

    def test_cleanup_stale_sockets_scoped_to_ipc_dir(self):
        """Fix PY-M1: cleanup_stale_sockets only cleans inside IPC_DIR_LINUX, not /tmp or /dev/shm."""
        fake_ipc_dir = os.path.join(self.test_dir, "test_ipc")
        os.makedirs(fake_ipc_dir, exist_ok=True)
        stale_sock = os.path.join(fake_ipc_dir, "mpv-socket-1111")
        with open(stale_sock, 'w') as f:
            f.write("")

        with patch.object(ipc_utils, 'IPC_DIR_LINUX', fake_ipc_dir), \
             patch.object(ipc_utils.IPCSocketManager, '_is_socket_stale', return_value=True), \
             patch('stat.S_ISSOCK', return_value=True), \
             patch('platform.system', return_value='Linux'):
            ipc_utils.IPCSocketManager.cleanup_stale_sockets()
            self.assertFalse(os.path.exists(stale_sock))

    def test_volatile_cookie_manager_per_process_isolation(self):
        """Fix PY-M2: VolatileCookieManager uses mkdtemp and cleans only its own directory."""
        v_dir = url_analyzer.VolatileCookieManager.get_volatile_dir()
        try:
            self.assertTrue(os.path.isdir(v_dir))
            self.assertIn(str(os.getpid()), v_dir)
            if os.name != 'nt':
                st = os.stat(v_dir)
                self.assertEqual(st.st_mode & 0o777, 0o700)
        finally:
            url_analyzer.VolatileCookieManager.cleanup_volatile_dir()
        self.assertFalse(os.path.exists(v_dir))

    def test_flag_file_safe_reading(self):
        """Fix PY-M3: Flag files read safely with length cap and remove."""
        flag_dir = os.path.join(self.test_dir, "flags_safe")
        os.makedirs(flag_dir, exist_ok=True)
        flag_file = os.path.join(flag_dir, "mpv_natural_completion_12345.flag")
        with open(flag_file, 'w', encoding='utf-8') as f:
            f.write("natural_completion_test\n")

        content = session_services._safe_read_flag_file(flag_file)
        self.assertEqual(content, "natural_completion_test")
        self.assertFalse(os.path.exists(flag_file))

    def test_session_generation_stale_waiter_clear_ignored(self):
        """Fix PY-M4: clear() with mismatched session_generation is ignored."""
        deps = {
            'get_all_folders_from_file': lambda: {},
            'get_mpv_executable': lambda: 'mpv',
            'log_stream': MagicMock(),
            'send_message': MagicMock(),
            'SCRIPT_DIR': self.test_dir,
            'TEMP_PLAYLISTS_DIR': os.path.join(self.test_dir, 'temp_playlists'),
            'metadata_cache': None,
            'task_manager': None
        }
        session_file = os.path.join(self.test_dir, "session.json")
        mgr = MpvSessionManager(session_file, deps)
        mgr.session_generation = 5
        mgr.is_alive = True
        mgr.pid = 4321

        # Clear with old generation token 4 should be ignored
        res = mgr.clear(mpv_return_code=0, session_generation=4)
        self.assertEqual(res, {})
        self.assertTrue(mgr.is_alive)
        self.assertEqual(mgr.pid, 4321)

        # Clear with current generation 5 should succeed
        mgr.clear(mpv_return_code=0, session_generation=5)
        self.assertFalse(mgr.is_alive)
        self.assertIsNone(mgr.pid)

    def test_file_io_update_shard(self):
        """Fix PY-M5: update_shard performs atomic read-modify-write under lock."""
        folder_id = "test_shard_folder"
        initial_items = [{"id": "item1", "title": "Test 1"}]
        file_io.save_index({folder_id: {"name": folder_id, "item_count": 1, "last_played_id": "item1"}})
        file_io.save_playlist_shard(folder_id, initial_items, update_index=True)

        def modifier(playlist, index_entry):
            playlist.append({"id": "item2", "title": "Test 2"})
            if index_entry is not None:
                index_entry["last_played_id"] = "item2"
            return True

        success = file_io.update_shard(folder_id, modifier, update_index=True)
        self.assertTrue(success)

        updated_items = file_io.get_playlist_shard(folder_id)
        self.assertEqual(len(updated_items), 2)
        self.assertEqual(updated_items[1]["id"], "item2")

        index = file_io.get_index()
        self.assertEqual(index[folder_id]["last_played_id"], "item2")
        self.assertEqual(index[folder_id]["item_count"], 2)

    def test_file_io_get_settings_preserves_corrupt_file(self):
        """Fix PY-M8: get_settings() does not overwrite corrupt config.json with defaults."""
        config_path = file_io.CONFIG_FILE
        # Write invalid/corrupt JSON to config_path
        with open(config_path, 'w', encoding='utf-8') as f:
            f.write("INVALID JSON CONTENT {{{")

        # Invalidate cache
        with file_io._settings_lock:
            file_io._settings_cache = None
            file_io._settings_mtime = None

        settings = file_io.get_settings()
        self.assertIsInstance(settings, dict)
        self.assertTrue(settings.get("enable_smart_resume"))

        # Verify the file on disk was NOT overwritten by defaults!
        with open(config_path, 'r', encoding='utf-8') as f:
            disk_content = f.read()
        self.assertEqual(disk_content, "INVALID JSON CONTENT {{{")

    def test_tracker_snapshot_recovery_on_commit_failure(self):
        """Fix PY-M6: PlaylistTracker restores snapshot if _commit_to_disk fails."""
        mock_file_io = MagicMock()
        mock_file_io.update_shard.return_value = False # Commit fails!

        tracker = PlaylistTracker("folder_1", [], mock_file_io, {}, "/tmp/fake.sock", MagicMock())
        tracker.resume_cache["item_10"] = 120
        tracker.watched_status_cache["item_10"] = True
        tracker.watched_cache["item_10"] = True
        tracker.dirty_last_played_id = "item_10"

        tracker._commit_to_disk()

        # Check that snapshots were merged back into caches
        self.assertEqual(tracker.resume_cache.get("item_10"), 120)
        self.assertEqual(tracker.watched_status_cache.get("item_10"), True)
        self.assertEqual(tracker.watched_cache.get("item_10"), True)
        self.assertEqual(tracker.dirty_last_played_id, "item_10")

    def test_mpv_session_restore_clean_state_on_failure(self):
        """Fix PY-M10: restore() cleans state if persistent IPC connect fails."""
        deps = {
            'get_all_folders_from_file': lambda: {},
            'get_mpv_executable': lambda: 'mpv',
            'log_stream': MagicMock(),
            'send_message': MagicMock(),
            'SCRIPT_DIR': self.test_dir,
            'TEMP_PLAYLISTS_DIR': os.path.join(self.test_dir, 'temp_playlists'),
            'metadata_cache': None,
            'task_manager': None
        }
        session_file = os.path.join(self.test_dir, "session.json")
        with open(session_file, 'w', encoding='utf-8') as f:
            json.dump({"pid": 99999, "ipc_path": "/tmp/fakesock", "owner_folder_id": "fld1"}, f)

        mgr = MpvSessionManager(session_file, deps)

        with patch.object(ipc_utils, 'verify_mpv_process', return_value=True), \
             patch('file_io.get_folder_data', return_value={"playlist": []}), \
             patch.object(ipc_utils.IPCSocketManager, 'connect', side_effect=[True, False]): # probe connects, persistent fails
            res = mgr.restore()
            self.assertIsNone(res)
            # Ensure internal state was cleanly reset
            self.assertIsNone(mgr.pid)
            self.assertIsNone(mgr.ipc_path)
            self.assertIsNone(mgr.owner_folder_id)
            self.assertFalse(mgr.is_alive)
            self.assertIsNone(mgr.ipc_manager)

    def test_append_batch_prepend_metadata_indices(self):
        """Fix PY-M11: Prepend sends updated set_url_options for all shifted items with expect_response=False."""
        deps = {
            'get_all_folders_from_file': lambda: {},
            'get_mpv_executable': lambda: 'mpv',
            'log_stream': MagicMock(),
            'send_message': MagicMock(),
            'SCRIPT_DIR': self.test_dir,
            'TEMP_PLAYLISTS_DIR': os.path.join(self.test_dir, 'temp_playlists'),
            'metadata_cache': None,
            'task_manager': None
        }
        session_file = os.path.join(self.test_dir, "session.json")
        mgr = MpvSessionManager(session_file, deps)
        mgr.is_alive = True
        mgr.owner_folder_id = "folder1"
        mgr.playlist = [{"id": "item1", "url": "https://example.com/1", "title": "Old 1"}]

        mock_ipc = MagicMock()
        mock_ipc.is_connected.return_value = True
        mock_ipc.send.return_value = {"error": "success"}
        mgr.ipc_manager = mock_ipc

        with patch.object(mgr, '_sync_playlist_from_mpv', return_value=True):
            new_items = [{"id": "item2", "url": "https://example.com/2", "title": "New 2"}]
            mgr.append_batch(new_items, mode="prepend", folder_id="folder1", quiet=True)

        # Check playlist order
        self.assertEqual(len(mgr.playlist), 2)
        self.assertEqual(mgr.playlist[0]["id"], "item2")
        self.assertEqual(mgr.playlist[1]["id"], "item1")

        # Verify set_url_options calls used expect_response=False
        set_url_calls = [
            call for call in mock_ipc.send.call_args_list
            if call[0] and call[0][0].get("command", [])[:2] == ["script-message", "set_url_options"]
        ]
        self.assertTrue(len(set_url_calls) >= 2)
        for call in set_url_calls:
            self.assertEqual(call[1].get("expect_response"), False)

    def test_playlist_tracker_time_pos_throttled_by_bucket(self):
        """Fix PY-M13: time-pos only updates resume time once per 5s integer bucket."""
        mock_file_io = MagicMock()
        tracker = PlaylistTracker("folder_1", [], mock_file_io, {}, "/tmp/fake.sock", MagicMock())
        tracker.current_id = "test_item_1"
        tracker.is_tracking = True
        tracker.last_time_pos = 0.0

        with patch.object(tracker, '_update_resume_time') as mock_update_resume:
            # Feed multiple time-pos updates in the 5s bucket, a non-5s second (6.1), and the 10s bucket
            for t in [5.1, 5.2, 5.8, 6.1, 10.1]:
                tracker._on_time_pos(t)

            # _update_resume_time should only be called ONCE per 5s bucket (at 5.1 and 10.1)
            self.assertEqual(mock_update_resume.call_count, 2)
            mock_update_resume.assert_any_call("test_item_1", 5.1)
            mock_update_resume.assert_any_call("test_item_1", 10.1)

    def test_update_playlist_order_creates_copy(self):
        """Fix PY-M14: update_playlist_order copies list to prevent aliasing."""
        mock_file_io = MagicMock()
        tracker = PlaylistTracker("folder_1", [], mock_file_io, {}, "/tmp/fake.sock", MagicMock())
        external_list = [{"id": "a"}, {"id": "b"}]
        tracker.update_playlist_order(external_list)
        # Modifying external list should not alter tracker.playlist
        external_list.append({"id": "c"})
        self.assertEqual(len(tracker.playlist), 2)

    def test_hot_swap_item_primed_resume_time_only_when_positive(self):
        """hot_swap_item only sets user-data/primed-resume-time when start_time > 0."""
        from utils import session_ipc_ops

        mock_session = MagicMock()
        mock_session.SCRIPT_DIR = "/tmp/mpv_scripts"
        mock_session.sync_lock = threading.RLock()
        mock_session.is_alive = True
        mock_session.session_generation = 1
        mock_session.playlist = [{"id": "item1", "url": "https://example.com/1"}]
        mock_session.ipc_manager.is_connected.return_value = True
        mock_session.ipc_manager.get_property.return_value = 2  # playlist-count

        # Case 1: resume_time == 0 -> must NOT send primed-resume-time
        item_zero = {"id": "item2", "url": "https://example.com/2", "title": "Item 2", "resume_time": 0}
        session_ipc_ops.hot_swap_item(
            mock_session,
            item_zero,
            "Anime",
            {"enable_precise_resume": True},
            [item_zero],
        )
        primed_calls = [
            c for c in mock_session.ipc_manager.send.call_args_list
            if c[0] and c[0][0].get("command", [])[:2] == ["set_property", "user-data/primed-resume-time"]
        ]
        self.assertEqual(len(primed_calls), 0)

        # Case 2: resume_time == 42.7 -> must send primed-resume-time "42"
        mock_session.ipc_manager.send.reset_mock()
        mock_session.playlist = [{"id": "item1", "url": "https://example.com/1"}]
        mock_session.ipc_manager.get_property.return_value = 2
        item_pos = {"id": "item2", "url": "https://example.com/2", "title": "Item 2", "resume_time": 42.7}
        session_ipc_ops.hot_swap_item(
            mock_session,
            item_pos,
            "Anime",
            {"enable_precise_resume": True},
            [item_pos],
        )
        primed_calls = [
            c for c in mock_session.ipc_manager.send.call_args_list
            if c[0] and c[0][0].get("command", [])[:2] == ["set_property", "user-data/primed-resume-time"]
        ]
        self.assertEqual(len(primed_calls), 1)
        self.assertEqual(primed_calls[0][0][0]["command"][2], "42")

    def test_start_splices_expanded_youtube_playlist_items(self):
        """Regression: MpvSessionManager.start() splices all expanded items from a YouTube /playlist?list= entry."""
        from mpv_session import MpvSessionManager

        expanded = [
            {"id": "ep1", "url": "https://www.youtube.com/watch?v=ep1", "title": "Episode 1"},
            {"id": "ep2", "url": "https://www.youtube.com/watch?v=ep2", "title": "Episode 2"},
            {"id": "ep3", "url": "https://www.youtube.com/watch?v=ep3", "title": "Episode 3"},
        ]

        mock_enricher = MagicMock()
        mock_enricher.resolve_input_items.return_value = (
            [{"id": "pl1", "url": "https://www.youtube.com/playlist?list=PL_TEST", "title": "YT Playlist"}],
            True,
        )
        mock_enricher.enrich_single_item.return_value = expanded

        captured = {}

        def fake_launch(launch_item, folder_id, settings, file_io_mod, full_playlist=None, **kwargs):
            captured["launch_item"] = launch_item
            captured["full_playlist"] = full_playlist
            return {"success": True, "handled_directly": True}

        mock_launcher = MagicMock()
        mock_launcher.launch.side_effect = fake_launch

        deps = {
            'get_all_folders_from_file': lambda: {},
            'get_mpv_executable': lambda: 'mpv',
            'log_stream': MagicMock(),
            'send_message': MagicMock(),
            'SCRIPT_DIR': self.test_dir,
            'TEMP_PLAYLISTS_DIR': os.path.join(self.test_dir, 'temp_playlists'),
            'metadata_cache': None,
            'task_manager': None,
        }
        mgr = MpvSessionManager(os.path.join(self.test_dir, "session.json"), deps)
        mgr.enricher = mock_enricher
        mgr.launcher = mock_launcher
        mgr._start_health_watcher = MagicMock()
        mgr.register_ipc_callbacks = MagicMock()

        res = mgr.start(
            [{"id": "pl1", "url": "https://www.youtube.com/playlist?list=PL_TEST", "title": "YT Playlist"}],
            "WatchLater",
            {"enable_smart_resume": False},
            MagicMock(),
        )
        self.assertTrue(res.get("success"))
        self.assertEqual(len(captured["full_playlist"]), 3)
        self.assertEqual([i["title"] for i in captured["full_playlist"]], ["Episode 1", "Episode 2", "Episode 3"])

    def test_pipe_has_data_windows_returns_false_on_exception(self):
        """Regression: _pipe_has_data_windows must return False on unexpected exceptions to avoid blocking readline."""
        bad_handle = MagicMock()
        bad_handle.fileno.side_effect = RuntimeError("broken pipe handle")
        with patch("platform.system", return_value="Windows"):
            self.assertFalse(ipc_utils._pipe_has_data_windows(bad_handle))

    def test_persist_session_atomic_uses_atomic_json_dump_0600_no_bak(self):
        """Regression: persist_session_atomic writes 0o600 session.json via file_io._atomic_json_dump without .bak."""
        from utils import session_health

        session_file = os.path.join(self.test_dir, "session.json")
        fake_session = MagicMock()
        fake_session.session_file = session_file
        fake_session.pid = 12345
        fake_session.ipc_path = "/tmp/fake.sock"
        fake_session.owner_folder_id = "Anime"
        fake_session.current_token = "tok"
        fake_session.create_time = 1000.0
        fake_session.session_generation = 2

        session_health.persist_session_atomic(fake_session)
        self.assertTrue(os.path.exists(session_file))
        self.assertFalse(os.path.exists(f"{session_file}.bak"))
        if os.name != "nt":
            self.assertEqual(os.stat(session_file).st_mode & 0o777, 0o600)
        with open(session_file, "r", encoding="utf-8") as f:
            saved = json.load(f)
        self.assertEqual(saved["pid"], 12345)
        self.assertEqual(saved["session_generation"], 2)

    def test_unified_diagnostics_does_not_restart_logger(self):
        """Regression: handle_get_unified_diagnostics flushes handlers without calling logger.shutdown/initialize."""
        from utils.handlers.data_handler import DataHandler
        from utils import logger as logger_module

        ctx = MagicMock()
        ctx.data_dir = self.test_dir
        ctx.script_dir = self.test_dir
        ctx.diagnostic_collector = None
        handler = DataHandler(ctx)

        req = MagicMock()
        req.data = {}
        fake_handler = MagicMock()
        fake_listener = MagicMock()
        fake_listener.handlers = [fake_handler]

        with patch.object(logger_module, "shutdown") as mock_shutdown, \
             patch.object(logger_module, "initialize") as mock_init, \
             patch.object(logger_module, "_listener", fake_listener), \
             patch.object(logger_module, "_active_data_dir", self.test_dir):
            res = handler.handle_get_unified_diagnostics(req)

        self.assertTrue(res.get("success"))
        mock_shutdown.assert_not_called()
        mock_init.assert_not_called()
        fake_handler.flush.assert_called_once()

    def test_run_update_command_kills_on_timeout(self):
        """Regression: _run_update_command terminates hung subprocesses when timeout expires."""
        from utils import dependency_manager

        msgs = []
        rc = dependency_manager._run_update_command(
            [sys.executable, "-B", "-c", "import time; time.sleep(10)"],
            msgs.append,
            timeout=0.2,
        )
        self.assertEqual(rc, -1)
        self.assertTrue(any("timed out" in (m.get("log", {}).get("text", "").lower()) for m in msgs))

    def test_health_watcher_keeps_watching_after_dead_until_pid_gone(self):
        """Regression: start_health_watcher stays alive across transient wake stalls and clears once MPV PID is gone."""
        from utils import session_health

        clear_called = threading.Event()
        session = MagicMock()
        session.sync_lock = threading.RLock()
        session.is_alive = True
        session.pid = 54321
        session.ipc_path = "/tmp/fake.sock"
        session.owner_folder_id = "Anime"
        session.session_generation = 1
        session.dispatched_exit_generations = set()
        session.manual_quit = False
        session.is_closing = False
        session.FLAG_DIR = os.path.join(self.test_dir, "flags")
        session.health_watcher_thread = None
        session.ipc_manager = MagicMock()
        session.ipc_manager.get_property.return_value = None

        def on_clear(**_kwargs):
            session.is_alive = False
            clear_called.set()
            return {}

        session.clear.side_effect = on_clear

        # First "dead" tick: PID still verified alive (transient sleep/wake stall); second tick: PID gone
        verify_results = iter([True, False])

        with patch.object(session_health.ipc_utils, "is_pid_running", return_value=True), \
             patch.object(session_health.ipc_utils, "verify_mpv_process", side_effect=lambda *_a, **_kw: next(verify_results, False)), \
             patch.object(session_health.time, "sleep", return_value=None):
            session_health.start_health_watcher(session)
            self.assertTrue(clear_called.wait(timeout=2.0), "Watcher must stay alive after first dead tick and clear once verify_mpv_process is False")
            session.health_watcher_thread.join(timeout=2.0)

        session.clear.assert_called_once_with(mpv_return_code=-1, session_generation=1)
        exited_msgs = [
            c[0][0] for c in session.send_message.call_args_list
            if c[0] and isinstance(c[0][0], dict) and c[0][0].get("action") == "mpv_exited"
        ]
        self.assertEqual(len(exited_msgs), 1)

    def test_is_mpv_running_clears_zombie_or_reused_pid_when_ipc_fails(self):
        """Regression: handle_is_mpv_running clears session if IPC ping fails and PID is no longer verified as MPV."""
        from utils.handlers.playback_handler import PlaybackHandler

        ctx = MagicMock()
        ctx.mpv.sync_lock = threading.RLock()
        ctx.mpv.is_alive = True
        ctx.mpv.pid = 99999
        ctx.mpv.ipc_path = "/tmp/stale.sock"
        ctx.mpv.owner_folder_id = "Anime"
        ctx.mpv.ipc_manager.is_connected.return_value = True
        ctx.mpv.ipc_manager.get_property.return_value = None
        ctx.ipc.is_pid_running.return_value = True
        ctx.ipc.verify_mpv_process.return_value = False

        handler = PlaybackHandler(ctx)
        res = handler.handle_is_mpv_running(MagicMock())

        self.assertEqual(res.get("isRunning"), False)
        ctx.mpv.clear.assert_called_once()

    def test_get_playback_status_clears_zombie_or_reused_pid_when_ipc_fails(self):
        """Regression: handle_get_playback_status clears session if IPC ping fails and PID is no longer verified as MPV."""
        from utils.handlers.playback_handler import PlaybackHandler

        ctx = MagicMock()
        ctx.mpv.sync_lock = threading.RLock()
        ctx.mpv.is_alive = True
        ctx.mpv.pid = 99998
        ctx.mpv.ipc_path = "/tmp/stale.sock"
        ctx.mpv.owner_folder_id = "Anime"
        ctx.mpv.playlist = []
        ctx.mpv.playlist_tracker = None
        ctx.mpv.ipc_manager.is_connected.return_value = True
        ctx.mpv.ipc_manager.get_property.return_value = None
        ctx.ipc.is_pid_running.return_value = True
        ctx.ipc.verify_mpv_process.return_value = False

        handler = PlaybackHandler(ctx)
        res = handler.handle_get_playback_status(MagicMock())

        self.assertEqual(res.get("isRunning"), False)
        ctx.mpv.clear.assert_called_once()

    def test_verify_mpv_process_rejects_zombie_process(self):
        """Regression: verify_mpv_process returns False for a zombie mpv process via psutil."""
        fake_psutil = MagicMock()
        fake_psutil.STATUS_ZOMBIE = "zombie"
        fake_proc = MagicMock()
        fake_proc.status.return_value = "zombie"
        fake_proc.name.return_value = "mpv"
        fake_proc.cmdline.return_value = []
        fake_psutil.Process.return_value = fake_proc

        with patch.object(ipc_utils, "is_pid_running", return_value=True), \
             patch.object(ipc_utils.platform, "system", return_value="Darwin"), \
             patch.dict(sys.modules, {"psutil": fake_psutil}):
            self.assertFalse(ipc_utils.verify_mpv_process(42424, ipc_path=None))

    def test_check_session_liveness_does_not_clear_newer_generation_or_none_pid(self):
        """Regression: _check_session_liveness guards clear() by snap_gen and non-None pid."""
        from utils.handlers.playback_handler import PlaybackHandler

        ctx = MagicMock()
        ctx.mpv.sync_lock = threading.RLock()
        ctx.mpv.is_alive = True
        ctx.mpv.pid = 77777
        ctx.mpv.session_generation = 2
        ctx.mpv.ipc_path = "/tmp/stale.sock"
        ctx.mpv.ipc_manager.is_connected.return_value = True

        # Simulate a newer session (gen 3) starting while IPC ping is in flight
        def advance_gen(*_args, **_kwargs):
            ctx.mpv.session_generation = 3
            return None

        ctx.mpv.ipc_manager.get_property.side_effect = advance_gen
        ctx.ipc.is_pid_running.return_value = True
        ctx.ipc.verify_mpv_process.return_value = False

        handler = PlaybackHandler(ctx)
        res = handler.handle_is_mpv_running(MagicMock())
        self.assertEqual(res.get("isRunning"), False)
        ctx.mpv.clear.assert_not_called()

        # When pid is None (idle), _check_session_liveness must not call clear()
        ctx.mpv.pid = None
        ctx.mpv.is_alive = False
        ctx.mpv.session_generation = 3
        handler.handle_is_mpv_running(MagicMock())
        ctx.mpv.clear.assert_not_called()

    def test_launcher_close_passes_captured_generation_to_clear(self):
        """Regression: LauncherService.close passes the generation captured under sync_lock to clear()."""
        session_mock = MagicMock()
        session_mock.is_alive = True
        session_mock.pid = 88888
        session_mock.session_generation = 7
        session_mock.ipc_path = "/tmp/fake.sock"
        session_mock.ipc_manager = None
        session_mock.process = None
        session_mock.manual_quit = False
        session_mock.is_closing = False
        session_mock.sync_lock = threading.RLock()

        def bump_gen(*_args, **_kwargs):
            session_mock.session_generation = 8
            return False

        launcher = session_services.LauncherService(session_mock)
        with patch.object(ipc_utils, "verify_mpv_process", side_effect=bump_gen):
            res = launcher.close()

        self.assertTrue(res.get("success"))
        session_mock.clear.assert_called_once_with(mpv_return_code=0, session_generation=7)

    def test_anilist_cache_concurrent_offsets_preserved(self):
        """Regression: get_anilist_releases_with_cache merges offsets atomically under one FileLock."""
        from utils import anilist_service

        cache_file = os.path.join(self.test_dir, "anilist_cache.json")

        def fake_fetch(_self, is_ping=False, days=0):
            return {"success": True, "output": json.dumps({"day": days, "raw_schedules_for_cache": []})}

        with patch.object(anilist_service.AniListCache, "_fetch_from_anilist_script", fake_fetch):
            t1 = threading.Thread(
                target=anilist_service.get_anilist_releases_with_cache,
                args=(False, False, False, 0, cache_file, self.test_dir, MagicMock()),
            )
            t2 = threading.Thread(
                target=anilist_service.get_anilist_releases_with_cache,
                args=(False, False, False, 1, cache_file, self.test_dir, MagicMock()),
            )
            t1.start()
            t2.start()
            t1.join(timeout=5.0)
            t2.join(timeout=5.0)

        with open(cache_file, "r", encoding="utf-8") as f:
            saved = json.load(f)
        self.assertIn("0", saved.get("offsets", {}))
        self.assertIn("1", saved.get("offsets", {}))

    def test_open_export_folder_non_blocking_popen_and_gpu_vendor_timeout(self):
        """Regression: handle_open_export_folder uses detached Popen and get_gpu_vendor uses timeout=5."""
        import subprocess
        import services
        from utils.handlers.data_handler import DataHandler

        ctx = MagicMock()
        ctx.io = file_io
        ctx.mpv.current_token = "tok"
        handler = DataHandler(ctx)

        with patch("subprocess.Popen") as mock_popen, \
             patch("subprocess.run") as mock_run, \
             patch.object(file_io, "get_settings", return_value={"os_platform": "Linux"}):
            res = handler.handle_open_export_folder(MagicMock())

        self.assertTrue(res.get("success"))
        mock_run.assert_not_called()
        mock_popen.assert_called_once()
        _, kwargs = mock_popen.call_args
        self.assertEqual(kwargs.get("stdin"), subprocess.DEVNULL)
        self.assertEqual(kwargs.get("stdout"), subprocess.DEVNULL)
        self.assertEqual(kwargs.get("stderr"), subprocess.DEVNULL)
        self.assertTrue(kwargs.get("start_new_session"))

        with patch("platform.system", return_value="Linux"), \
             patch("shutil.which", return_value="/usr/bin/lspci"), \
             patch("subprocess.check_output", return_value="VGA: NVIDIA GeForce") as mock_check:
            vendor = services.get_gpu_vendor()

        self.assertEqual(vendor, "nvidia")
        self.assertEqual(mock_check.call_args[1].get("timeout"), 5)

    def test_ipc_socket_manager_close_from_reader_thread_no_self_join(self):
        """Regression: IPCSocketManager.close() guards against joining the current thread."""
        mgr = ipc_utils.IPCSocketManager()
        errors = []

        def run_on_reader():
            try:
                mgr._event_reader_thread = threading.current_thread()
                mgr._event_reader_running = True
                mgr.close()
            except Exception as exc:
                errors.append(exc)

        t = threading.Thread(target=run_on_reader)
        t.start()
        t.join(timeout=2.0)
        self.assertEqual(errors, [])

    def test_ipc_send_wakes_immediately_on_eof_and_guards_sock_under_lock(self):
        """Regression: IPCSocketManager.send() returns immediately when reader stops (EOF) and handles None _sock."""
        import time

        mgr = ipc_utils.IPCSocketManager()
        mgr._sock = MagicMock()
        mgr._event_reader_running = True

        def stop_reader_soon():
            time.sleep(0.05)
            with mgr._buffer_lock:
                mgr._event_reader_running = False
                mgr._buffer_lock.notify_all()

        t = threading.Thread(target=stop_reader_soon)
        t.start()
        start = time.monotonic()
        res = mgr.send({"command": ["get_property", "pid"]}, timeout=5.0, expect_response=True)
        elapsed = time.monotonic() - start
        t.join(timeout=1.0)

        self.assertIsNone(res)
        self.assertLess(elapsed, 1.0)

        # None _sock inside _send_lock returns None cleanly
        mgr._sock = None
        self.assertIsNone(mgr.send({"command": ["get_property", "pid"]}))

    def test_enrichment_service_aborts_on_session_generation_change(self):
        """Regression: EnrichmentService.handle_standard_flow_launch aborts when session_generation advances."""
        enricher = session_services.EnrichmentService(MagicMock(), MagicMock(), file_io)
        session = MagicMock()
        session.session_generation = 1
        session.is_alive = True
        session.launch_cancelled = False
        session.owner_folder_id = "Anime"
        session.sync_lock = threading.RLock()
        session.ipc_manager.is_connected.return_value = True
        session.ipc_manager.get_property.return_value = 1234
        session.playlist = []

        def bump_gen(*_args, **_kwargs):
            session.session_generation = 2
            return [{"id": "2", "url": "https://example.com/2.mp4"}]

        enricher.enrich_single_item = MagicMock(side_effect=bump_gen)
        items = [{"id": "1", "url": "https://example.com/1.mp4"}, {"id": "2", "url": "https://example.com/2.mp4"}]
        enricher.handle_standard_flow_launch(session, items, 0, "Anime", {}, file_io)
        enricher.shutdown(wait=True)

        session.append_batch.assert_not_called()
        self.assertIsNone(enricher._active_sync_generation)

    def test_launcher_launch_failure_rolls_back_session_state(self):
        """Regression: LauncherService.launch stops tracker and clears owner_folder_id/playlist/session_file on error."""
        session_file = os.path.join(self.test_dir, "rollback_session.json")
        with open(session_file, "w", encoding="utf-8") as f:
            f.write("{}")

        session = MagicMock()
        session.FLAG_DIR = os.path.join(self.test_dir, "flags")
        session.SCRIPT_DIR = self.test_dir
        session.session_file = session_file
        session.launch_cancelled = False
        session.get_mpv_executable.return_value = "mpv"
        session.ipc_manager = None
        tracker_mock = MagicMock()
        session.playlist_tracker = tracker_mock

        launcher = session_services.LauncherService(session)
        with patch.object(ipc_utils, "get_ipc_path", return_value=os.path.join(self.test_dir, "mpv.sock")), \
             patch("services.create_handshake_file", side_effect=RuntimeError("boom")):
            res = launcher.launch({"id": "1", "url": "https://example.com/1.mp4"}, "Anime", {}, file_io)

        self.assertFalse(res.get("success"))
        tracker_mock.stop_tracking.assert_called_once()
        self.assertIsNone(session.owner_folder_id)
        self.assertEqual(session.playlist, [])
        self.assertFalse(os.path.exists(session_file))

    def test_handle_append_session_guard_and_cancellation(self):
        """Regression: handle_append checks active session before shard write and aborts cleanly on cancellation."""
        from utils.handlers.playback_handler import PlaybackHandler
        from utils import native_link

        ctx = MagicMock()
        ctx.io = file_io
        ctx.mpv.sync_lock = threading.RLock()
        ctx.mpv.is_alive = False
        ctx.mpv.owner_folder_id = "Anime"
        ctx.mpv.playlist = []
        ctx.script_dir = self.test_dir
        ctx.temp_playlists_dir = os.path.join(self.test_dir, "temp_playlists")
        handler = PlaybackHandler(ctx)

        req = native_link.PlaybackRequest(action="append", folder_id="Anime", url_item={"id": "x1", "url": "https://example.com/x1.mp4"})
        with patch.object(file_io, "update_shard") as mock_update:
            res = handler.handle_append(req)
        self.assertFalse(res.get("success"))
        mock_update.assert_not_called()

        # Cancellation aborts without shard mutation or append_batch
        ctx.mpv.is_alive = True
        ctx.task_manager.create_job.return_value = "job-1"
        ctx.task_manager.is_cancelled.return_value = True
        req_multi = native_link.PlaybackRequest(
            action="append",
            folder_id="Anime",
            url_items=[{"id": "x1", "url": "https://example.com/1.mp4"}, {"id": "x2", "url": "https://example.com/2.mp4"}],
        )
        with patch.object(file_io, "update_shard") as mock_update:
            res_cancel = handler.handle_append(req_multi)
        self.assertFalse(res_cancel.get("success"))
        self.assertIn("cancelled", res_cancel.get("error", "").lower())
        mock_update.assert_not_called()
        ctx.mpv.append_batch.assert_not_called()

    def test_start_releases_sync_lock_during_launcher_launch(self):
        """Regression: MpvSessionManager.start() must not hold sync_lock across blocking launcher.launch()."""
        deps = {
            "get_all_folders_from_file": lambda: {},
            "get_mpv_executable": lambda: "mpv",
            "log_stream": lambda **kw: (lambda s: None),
            "send_message": lambda m: None,
            "SCRIPT_DIR": self.test_dir,
            "TEMP_PLAYLISTS_DIR": os.path.join(self.test_dir, "temp_playlists"),
        }
        mgr = MpvSessionManager(os.path.join(self.test_dir, "session.json"), deps)
        in_launch = threading.Event()
        release_launch = threading.Event()

        def slow_launch(*_args, **_kwargs):
            in_launch.set()
            release_launch.wait(timeout=2.0)
            return {"success": True, "message": "ok"}

        mgr.launcher.launch = MagicMock(side_effect=slow_launch)
        mgr.register_ipc_callbacks = MagicMock()
        mgr._start_health_watcher = MagicMock()

        item = {"id": "item-1", "url": "https://example.com/v.mp4", "title": "V"}
        result_box = {}

        def run_start():
            result_box["res"] = mgr.start(item, "Anime", {}, file_io, enriched_items_list=[item])

        t = threading.Thread(target=run_start, daemon=True)
        t.start()
        self.assertTrue(in_launch.wait(timeout=2.0))

        # Another thread (e.g. CONTROL_ACTIONS) must be able to acquire sync_lock immediately
        acquired = mgr.sync_lock.acquire(blocking=False)
        try:
            self.assertTrue(acquired, "sync_lock must not be held during blocking launcher.launch()")
        finally:
            if acquired:
                mgr.sync_lock.release()
            release_launch.set()

        t.join(timeout=2.0)
        self.assertTrue(result_box.get("res", {}).get("success"))
        self.assertFalse(mgr._is_launching)

    def test_perform_cookie_fallback_releases_sync_lock_and_checks_generation(self):
        """Regression: perform_cookie_fallback releases sync_lock during get_cookies_file and aborts on generation change."""
        from utils import session_ipc_ops

        session = MagicMock()
        session.sync_lock = threading.RLock()
        session.is_alive = True
        session.session_generation = 3
        session.owner_folder_id = "Anime"
        session.SCRIPT_DIR = self.test_dir
        session.playlist = [{"id": "vid-1", "url": "https://www.youtube.com/watch?v=abc", "cookies_browser": "firefox"}]
        session.ipc_manager = MagicMock()
        session.ipc_manager.get_property.return_value = "vid-1"

        in_extract = threading.Event()
        release_extract = threading.Event()
        lock_acquired_during_extract = {"ok": False}

        def slow_extract(browser, url, force_refresh=False):
            in_extract.set()
            release_extract.wait(timeout=2.0)
            return "/dev/shm/fake_cookies.txt"

        with patch.object(url_analyzer, "get_cookies_file", side_effect=slow_extract):
            t = threading.Thread(target=session_ipc_ops.perform_cookie_fallback, args=(session,), daemon=True)
            t.start()
            self.assertTrue(in_extract.wait(timeout=2.0))

            # Another thread must be able to acquire sync_lock while get_cookies_file runs
            acquired = session.sync_lock.acquire(blocking=False)
            lock_acquired_during_extract["ok"] = acquired
            try:
                if acquired:
                    session.session_generation = 4  # Advance generation while extraction is in flight
            finally:
                if acquired:
                    session.sync_lock.release()
                release_extract.set()

            t.join(timeout=2.0)

        self.assertTrue(lock_acquired_during_extract["ok"], "sync_lock must be released during get_cookies_file()")
        # Because generation advanced from 3 -> 4, loadfile must NOT be sent
        loadfile_calls = [
            c for c in session.ipc_manager.send.call_args_list
            if c[0] and c[0][0].get("command", [])[:1] == ["loadfile"]
        ]
        self.assertEqual(loadfile_calls, [])

    def test_orchestrate_playback_stale_cancel_passes_session_generation(self):
        """Regression: _orchestrate_playback passes captured session_generation to clear() on Launch cancelled."""
        from utils.handlers.playback_handler import PlaybackHandler
        from utils import native_link

        ctx = MagicMock()
        ctx.io = file_io
        ctx.script_dir = self.test_dir
        ctx.temp_playlists_dir = os.path.join(self.test_dir, "temp_playlists")
        ctx.mpv.sync_lock = threading.RLock()
        ctx.mpv.is_alive = False
        ctx.mpv.pid = None
        ctx.mpv.session_generation = 9
        ctx.mpv.start.side_effect = RuntimeError("Launch cancelled by user.")

        handler = PlaybackHandler(ctx)
        handler.item_processor.resolve_input_items = MagicMock(
            return_value=([{"id": "i1", "url": "https://example.com/1.mp4", "title": "Ep 1"}], False)
        )
        req = native_link.PlaybackRequest(
            action="play",
            folder_id="Anime",
            url_item={"id": "i1", "url": "https://example.com/1.mp4", "title": "Ep 1"},
        )
        res = handler._orchestrate_playback(req, "single")
        self.assertFalse(res.get("success"))
        ctx.mpv.clear.assert_called_once_with(session_generation=9)

    def test_with_automatic_flags_does_not_mutate_caller_list(self):
        """Regression: MpvCommandBuilder.with_automatic_flags copies input list so with_start_paused does not mutate it."""
        from utils.mpv_command_builder import MpvCommandBuilder

        caller_flags = [{"flag": "--fs", "enabled": True}]
        builder = MpvCommandBuilder("mpv").with_automatic_flags(caller_flags).with_start_paused(True)
        self.assertEqual(caller_flags, [{"flag": "--fs", "enabled": True}])
        self.assertEqual(len(builder.automatic_flags), 2)

    def test_create_time_persisted_before_persist_session_and_reset_on_clear(self):
        """Regression: LauncherService.launch sets create_time before persist_session(), and clear() resets it to None."""
        deps = {
            "get_all_folders_from_file": lambda: {},
            "get_mpv_executable": lambda: "mpv",
            "log_stream": lambda **kw: (lambda s: None),
            "send_message": lambda m: None,
            "SCRIPT_DIR": self.test_dir,
            "TEMP_PLAYLISTS_DIR": os.path.join(self.test_dir, "temp_playlists"),
        }
        session_file = os.path.join(self.test_dir, "session_ctime.json")
        mgr = MpvSessionManager(session_file, deps)

        observed_create_time = {"value": None}
        orig_persist = mgr.persist_session

        def spy_persist():
            observed_create_time["value"] = mgr.create_time
            orig_persist()

        mgr.persist_session = spy_persist

        fake_proc = MagicMock()
        fake_proc.pid = 55555
        fake_proc.stdout = None
        fake_proc.poll.return_value = None

        fake_ipc = MagicMock()
        fake_ipc.connect.return_value = True
        fake_ipc.get_property.return_value = 55556
        fake_ipc.is_connected.return_value = True

        fake_tracker = MagicMock()
        fake_tracker.stop_tracking.return_value = {}

        with patch.object(ipc_utils, "get_ipc_path", return_value=os.path.join(self.test_dir, "mpv.sock")), \
             patch("services.create_handshake_file", return_value=(os.path.join(self.test_dir, "hs.json"), None)), \
             patch("services.construct_mpv_command", return_value=(["mpv", "https://example.com/v.mp4"], False)), \
             patch("services.get_mpv_popen_kwargs", return_value={}), \
             patch("subprocess.Popen", return_value=fake_proc), \
             patch.object(ipc_utils, "IPCSocketManager", return_value=fake_ipc), \
             patch("playlist_tracker.PlaylistTracker", return_value=fake_tracker), \
             patch.object(mgr.launcher, "_start_exit_watcher"):
            res = mgr.launcher.launch({"id": "1", "url": "https://example.com/v.mp4", "title": "V"}, "Anime", {}, file_io)

        self.assertTrue(res.get("success"), res)
        self.assertIsNotNone(observed_create_time["value"])
        self.assertIsNotNone(mgr.create_time)
        with open(session_file, "r", encoding="utf-8") as fh:
            saved = json.load(fh)
        self.assertIsNotNone(saved.get("create_time"))

        mgr.clear(mpv_return_code=0)
        self.assertIsNone(mgr.create_time)

    def test_generate_m3u_content_skips_unsafe_urls(self):
        """Section 1.2: generate_m3u_content skips unsafe URLs even when tagged with #mpv_organizer_id."""
        from utils import session_ipc_ops

        items = [
            {"id": "bad1", "url": "http://169.254.169.254/latest/meta-data", "title": "Metadata"},
            {"id": "bad2", "url": "file:/etc/passwd", "title": "BadFile"},
            {"id": "bad3", "url": "javascript:alert(1)", "title": "JS"},
            {"id": "good1", "url": "https://example.com/video.mp4", "title": "Good Video"},
        ]
        m3u = session_ipc_ops.generate_m3u_content(items)
        self.assertIn("https://example.com/video.mp4#mpv_organizer_id=good1", m3u)
        self.assertNotIn("169.254.169.254", m3u)
        self.assertNotIn("/etc/passwd", m3u)
        self.assertNotIn("javascript:", m3u)

    def test_handle_append_preserves_request_id_contextvar(self):
        """Section 2.1: handle_append propagates ContextVars (request_id) into ThreadPoolExecutor workers."""
        from utils import logger as logger_mod, native_link
        from utils.handlers.playback_handler import PlaybackHandler

        ctx = MagicMock()
        ctx.io = file_io
        ctx.script_dir = self.test_dir
        ctx.temp_playlists_dir = os.path.join(self.test_dir, "temp_playlists")
        ctx.mpv.sync_lock = threading.RLock()
        ctx.mpv.is_alive = True
        ctx.mpv.owner_folder_id = "Anime"
        ctx.mpv.playlist = []
        ctx.mpv.append_batch.return_value = {"success": True, "message": "Added"}
        ctx.mpv.get_pause_state.return_value = False
        ctx.task_manager.create_job.return_value = "job-ctx"
        ctx.task_manager.is_cancelled.return_value = False

        seen_req_ids = []

        def fake_enrich(item, *_args, **_kwargs):
            seen_req_ids.append(logger_mod.request_id_var.get())
            return [item]

        handler = PlaybackHandler(ctx)
        handler.item_processor.enrich_single_item = MagicMock(side_effect=fake_enrich)

        token = logger_mod.request_id_var.set("req_ctx_42")
        try:
            req = native_link.PlaybackRequest(
                action="append",
                folder_id="Anime",
                url_items=[
                    {"id": "a1", "url": "https://example.com/1.mp4"},
                    {"id": "a2", "url": "https://example.com/2.mp4"},
                ],
            )
            with patch.object(file_io, "update_shard", return_value=True):
                res = handler.handle_append(req)
        finally:
            logger_mod.request_id_var.reset(token)

        self.assertTrue(res.get("success"))
        self.assertEqual(seen_req_ids, ["req_ctx_42", "req_ctx_42"])

    def test_trim_oversized_reply_tail_truncates_diagnostic_logs(self):
        """Section 2.3: trim_oversized_reply tail-truncates nativeLog/ipcLog/browserLog under budget."""
        from utils import session_health

        payload = {
            "success": True,
            "nativeLog": ("OLD_NATIVE_LINE\n" * 4000) + "LATEST_NATIVE_MARKER",
            "ipcLog": ("OLD_IPC_LINE\n" * 4000) + "LATEST_IPC_MARKER",
            "browserLog": ("OLD_BROWSER_LINE\n" * 4000) + "LATEST_BROWSER_MARKER",
        }
        trimmed = session_health.trim_oversized_reply(payload, max_bytes=16 * 1024, camel_case=True)
        self.assertTrue(trimmed.get("payloadTruncated"))
        encoded_size = len(json.dumps(trimmed, default=str).encode("utf-8"))
        self.assertLessEqual(encoded_size, 16 * 1024)
        self.assertIn("LATEST_NATIVE_MARKER", trimmed["nativeLog"])

    def test_exit_finalization_race_health_watcher_vs_process_waiter_preserves_stats_and_code_99(self):
        """Section 3.1: health_watcher winning exit race emits mpv_exited once with tracker stats and code 99."""
        from utils import session_health

        sent_messages = []
        deps = {
            "get_all_folders_from_file": lambda: {},
            "get_mpv_executable": lambda: "mpv",
            "log_stream": MagicMock(),
            "send_message": sent_messages.append,
            "SCRIPT_DIR": self.test_dir,
            "TEMP_PLAYLISTS_DIR": os.path.join(self.test_dir, "temp_playlists"),
            "metadata_cache": None,
            "task_manager": None,
        }
        mgr = MpvSessionManager(os.path.join(self.test_dir, "session_race.json"), deps)
        mgr.session_generation = 4
        mgr.is_alive = True
        mgr.pid = 44444
        mgr.ipc_path = "/tmp/fake-44444.sock"
        mgr.owner_folder_id = "Anime"
        mgr.ipc_manager = MagicMock()
        mgr.ipc_manager.get_property.return_value = None

        fake_tracker = MagicMock()
        fake_tracker.stop_tracking.return_value = {
            "played_ids": ["ep1", "ep2"],
            "watched_ids": ["ep1"],
            "session_ids": ["ep1", "ep2"],
        }
        mgr.playlist_tracker = fake_tracker

        # Create natural completion flag for PID 44444
        os.makedirs(mgr.FLAG_DIR, exist_ok=True)
        flag_path = os.path.join(mgr.FLAG_DIR, "mpv_natural_completion_44444.flag")
        with open(flag_path, "w", encoding="utf-8") as fh:
            fh.write("Reached end of playlist")

        with patch.object(session_health.ipc_utils, "is_pid_running", return_value=False), \
             patch.object(session_health.ipc_utils, "verify_mpv_process", return_value=False), \
             patch.object(session_health.time, "sleep", return_value=None):
            session_health.start_health_watcher(mgr)
            mgr.health_watcher_thread.join(timeout=2.0)

        # Now process_waiter also calls finalize_session_exit for the same generation
        session_health.finalize_session_exit(mgr, 4, 44444, "Anime", mpv_return_code=0)

        exited_msgs = [m for m in sent_messages if m.get("action") == "mpv_exited"]
        self.assertEqual(len(exited_msgs), 1)
        self.assertEqual(exited_msgs[0]["return_code"], 99)
        self.assertEqual(exited_msgs[0]["played_ids"], ["ep1", "ep2"])
        self.assertEqual(exited_msgs[0]["watched_ids"], ["ep1"])
        self.assertEqual(exited_msgs[0]["session_ids"], ["ep1", "ep2"])
        fake_tracker.stop_tracking.assert_called_once()

    def test_restored_process_watcher_handles_zombie_pid_with_completion_flag(self):
        """Section 3.1: start_restored_process_watcher finalizes zombie/reused PID and honors flag code 99."""
        sent_messages = []
        deps = {
            "get_all_folders_from_file": lambda: {},
            "get_mpv_executable": lambda: "mpv",
            "log_stream": MagicMock(),
            "send_message": sent_messages.append,
            "SCRIPT_DIR": self.test_dir,
            "TEMP_PLAYLISTS_DIR": os.path.join(self.test_dir, "temp_playlists"),
            "metadata_cache": None,
            "task_manager": None,
        }
        mgr = MpvSessionManager(os.path.join(self.test_dir, "session_zombie.json"), deps)
        mgr.session_generation = 2
        mgr.is_alive = True
        mgr.pid = 55555
        mgr.ipc_path = "/tmp/fake-55555.sock"
        mgr.owner_folder_id = "Movies"

        fake_tracker = MagicMock()
        fake_tracker.stop_tracking.return_value = {
            "played_ids": ["m1"],
            "watched_ids": ["m1"],
            "session_ids": ["m1"],
        }
        mgr.playlist_tracker = fake_tracker

        os.makedirs(mgr.FLAG_DIR, exist_ok=True)
        with open(os.path.join(mgr.FLAG_DIR, "mpv_natural_completion_55555.flag"), "w", encoding="utf-8") as fh:
            fh.write("completed")

        done_evt = threading.Event()
        orig_send = mgr.send_message

        def spy_send(msg):
            orig_send(msg)
            if msg.get("action") == "mpv_exited":
                done_evt.set()

        mgr.send_message = spy_send

        # PID still appears in process table (zombie/reused), but verify_mpv_process returns False
        with patch.object(ipc_utils, "is_pid_running", return_value=True), \
             patch.object(ipc_utils, "verify_mpv_process", return_value=False), \
             patch.object(session_services.time, "sleep", return_value=None):
            mgr.launcher.start_restored_process_watcher(55555, "/tmp/fake-55555.sock", "Movies", session_generation=2)
            self.assertTrue(done_evt.wait(timeout=2.0))

        exited_msgs = [m for m in sent_messages if m.get("action") == "mpv_exited"]
        self.assertEqual(len(exited_msgs), 1)
        self.assertEqual(exited_msgs[0]["return_code"], 99)
        self.assertEqual(exited_msgs[0]["watched_ids"], ["m1"])

    def test_verify_mpv_process_requires_exact_ipc_path_on_linux_cmdline(self):
        """Section 3.1: verify_mpv_process does not match unrelated mpv with different --input-ipc-server."""
        from unittest.mock import mock_open

        fake_cmdline = b"/usr/bin/mpv\x00--input-ipc-server=/tmp/other-socket\x00https://example.com/a.mp4\x00"
        fake_status = "Name:\tmpv\nState:\tS (sleeping)\n"

        def open_side_effect(path, mode="r", *args, **kwargs):
            if path.endswith("/status"):
                return mock_open(read_data=fake_status)()
            if path.endswith("/cmdline"):
                return mock_open(read_data=fake_cmdline)()
            raise FileNotFoundError(path)

        with patch.object(ipc_utils, "is_pid_running", return_value=True), \
             patch.object(ipc_utils.platform, "system", return_value="Linux"), \
             patch.object(ipc_utils.IPCSocketManager, "connect", return_value=False), \
             patch("os.path.exists", return_value=True), \
             patch("builtins.open", side_effect=open_side_effect):
            self.assertFalse(ipc_utils.verify_mpv_process(12345, ipc_path="/tmp/our-socket"))
            self.assertTrue(ipc_utils.verify_mpv_process(12345, ipc_path="/tmp/other-socket"))

    def test_tracker_on_time_pos_nonblocking_cookie_extraction_and_retry_cap(self):
        """Section 3.2: _on_time_pos returns <10ms even when get_cookies_file sleeps/fails, and caps retries at 2."""
        import time

        mock_file_io = MagicMock()
        mock_file_io.is_youtube_url.return_value = True
        mock_file_io.update_shard.return_value = True

        item = {
            "id": "yt_1",
            "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "title": "YT Video",
            "is_youtube": True,
            "mark_watched": True,
            "cookies_browser": "firefox",
            "watched": True,  # Pre-marked locally so test isolates external cookie extraction
        }
        tracker = PlaylistTracker("YT", [item], mock_file_io, {"browser_for_url_analysis": "firefox"}, "/tmp/fake.sock", MagicMock())
        tracker.current_id = "yt_1"
        tracker.current_session_duration = 31.0
        tracker.last_time_pos = 31.0
        tracker.is_tracking = True

        extract_calls = []
        extract_done = threading.Event()

        def slow_failing_extract(browser, url, force_refresh=False):
            extract_calls.append((browser, url))
            time.sleep(0.08)
            extract_done.set()
            return None

        with patch.object(url_analyzer, "get_cookies_file", side_effect=slow_failing_extract):
            t0 = time.monotonic()
            tracker._on_time_pos(31.5)
            elapsed_ms = (time.monotonic() - t0) * 1000.0
            self.assertLess(elapsed_ms, 10.0, f"_on_time_pos blocked for {elapsed_ms:.2f}ms")

            self.assertTrue(extract_done.wait(timeout=2.0))
            for t in list(tracker.pending_threads):
                t.join(timeout=2.0)

            # Trigger attempt 2 by resetting cooldown timestamp
            extract_done.clear()
            tracker.last_mark_try_time["yt_1"] = 0
            tracker._on_time_pos(32.5)
            self.assertTrue(extract_done.wait(timeout=2.0))
            for t in list(tracker.pending_threads):
                t.join(timeout=2.0)

            # Attempt 3 must be suppressed by the 2-attempt cap
            tracker.last_mark_try_time["yt_1"] = 0
            tracker._on_time_pos(33.5)
            for t in list(tracker.pending_threads):
                t.join(timeout=2.0)

        self.assertEqual(len(extract_calls), 2)
        self.assertEqual(tracker.mark_watched_attempts.get("yt_1"), 2)

    def test_update_item_watch_status_suppresses_ui_echo(self):
        """Section 3.2: mpv_session.update_item_watch_status updates tracker without echoing to UI."""
        sent = []
        deps = {
            "get_all_folders_from_file": lambda: {},
            "get_mpv_executable": lambda: "mpv",
            "log_stream": MagicMock(),
            "send_message": sent.append,
            "SCRIPT_DIR": self.test_dir,
            "TEMP_PLAYLISTS_DIR": os.path.join(self.test_dir, "temp_playlists"),
            "metadata_cache": None,
            "task_manager": None,
        }
        mgr = MpvSessionManager(os.path.join(self.test_dir, "session_echo.json"), deps)
        mgr.owner_folder_id = "Anime"
        mgr.playlist_tracker = PlaylistTracker(
            "Anime",
            [{"id": "ep1", "url": "https://example.com/1.mp4"}],
            MagicMock(),
            {},
            "/tmp/fake.sock",
            sent.append,
        )

        res = mgr.update_item_watch_status("ep1", "Anime", marked_as_watched=True, watched=True)
        self.assertTrue(res.get("success"))
        self.assertEqual(sent, [])
        self.assertTrue(mgr.playlist_tracker.playlist[0]["watched"])
        self.assertTrue(mgr.playlist_tracker.playlist[0]["marked_as_watched"])

    def test_launch_cancelled_race_and_close_while_launching(self):
        """Section 3.4: concurrent start() cannot clear launch_cancelled while _is_launching; close() terminates launching proc."""
        deps = {
            "get_all_folders_from_file": lambda: {},
            "get_mpv_executable": lambda: "mpv",
            "log_stream": MagicMock(),
            "send_message": MagicMock(),
            "SCRIPT_DIR": self.test_dir,
            "TEMP_PLAYLISTS_DIR": os.path.join(self.test_dir, "temp_playlists"),
            "metadata_cache": None,
            "task_manager": None,
        }
        mgr = MpvSessionManager(os.path.join(self.test_dir, "session_cancel.json"), deps)
        mgr._is_launching = True
        mgr.launch_cancelled = True

        # Concurrent start while another launch is active must be rejected and preserve launch_cancelled=True
        res = mgr.start([{"id": "1", "url": "https://example.com/1.mp4"}], "Anime", {}, file_io)
        self.assertFalse(res.get("success"))
        self.assertTrue(mgr.launch_cancelled)

        # LauncherService.close() must terminate process spawned during _is_launching even before is_alive=True
        fake_proc = MagicMock()
        fake_proc.pid = 61234
        fake_proc.wait.return_value = 0
        mgr.process = fake_proc
        mgr.is_alive = False
        mgr.pid = None
        mgr.ipc_path = None
        mgr.ipc_manager = None

        close_res = mgr.launcher.close()
        self.assertTrue(close_res.get("success"))
        fake_proc.wait.assert_called()

    def test_restore_session_supports_adhoc_missing_folder_shard(self):
        """Section 3.4: restore_session succeeds when file_io.get_folder_data returns None (ad-hoc/play_m3u)."""
        deps = {
            "get_all_folders_from_file": lambda: {},
            "get_mpv_executable": lambda: "mpv",
            "log_stream": MagicMock(),
            "send_message": MagicMock(),
            "SCRIPT_DIR": self.test_dir,
            "TEMP_PLAYLISTS_DIR": os.path.join(self.test_dir, "temp_playlists"),
            "metadata_cache": None,
            "task_manager": None,
        }
        session_file = os.path.join(self.test_dir, "session_adhoc.json")
        with open(session_file, "w", encoding="utf-8") as fh:
            json.dump({"pid": 77771, "ipc_path": "/tmp/adhoc.sock", "owner_folder_id": "adhoc-uuid-123"}, fh)

        mgr = MpvSessionManager(session_file, deps)
        fake_ipc = MagicMock()
        fake_ipc.connect.return_value = True
        fake_ipc.is_connected.return_value = True
        fake_ipc.get_property.side_effect = lambda prop, **_kw: (
            77771 if prop == "pid"
            else [{"filename": "https://example.com/live.mp4#mpv_organizer_id=adhoc1"}] if prop == "playlist"
            else "adhoc1" if prop == "user-data/id"
            else False
        )

        with patch.object(ipc_utils, "IPCSocketManager", return_value=fake_ipc), \
             patch("file_io.get_folder_data", return_value=None), \
             patch("playlist_tracker.PlaylistTracker") as mock_tracker_cls, \
             patch.object(mgr, "_start_health_watcher"), \
             patch.object(mgr.launcher, "start_restored_process_watcher"):
            mock_tracker_cls.return_value.lock = threading.RLock()
            res = mgr.restore()

        self.assertIsNotNone(res)
        self.assertFalse(res.get("was_stale"))
        self.assertEqual(res.get("folder_id"), "adhoc-uuid-123")
        self.assertTrue(mgr.is_alive)
        self.assertEqual(mgr.pid, 77771)

    def test_reorder_playlist_aborts_on_first_ipc_timeout(self):
        """Section 3.4: reorder_playlist aborts immediately when playlist-move times out (returns None)."""
        from utils import session_ipc_ops

        session = MagicMock()
        session.sync_lock = threading.RLock()
        session.is_alive = True
        session.session_generation = 1
        session.owner_folder_id = "Anime"
        session.SCRIPT_DIR = self.test_dir
        session.playlist = [
            {"id": "a", "url": "https://example.com/a.mp4"},
            {"id": "b", "url": "https://example.com/b.mp4"},
            {"id": "c", "url": "https://example.com/c.mp4"},
        ]
        session.ipc_manager = MagicMock()
        session.ipc_manager.send.return_value = None  # Timeout on very first move

        res = session_ipc_ops.reorder_playlist(session, "Anime", ["c", "b", "a"])
        self.assertFalse(res.get("success"))
        self.assertEqual(session.ipc_manager.send.call_count, 1)

    def test_get_ipc_path_monotonic_and_close_sweep_stale_false(self):
        """Section 3.6: get_ipc_path produces unique monotonic paths; close(sweep_stale=False) skips directory sweep."""
        fake_ipc_dir = os.path.join(self.test_dir, "ipc_dir")
        with patch.object(ipc_utils, "IPC_DIR_LINUX", fake_ipc_dir):
            p1 = ipc_utils.get_ipc_path()
            p2 = ipc_utils.get_ipc_path()
            self.assertNotEqual(p1, p2)
            p_gen = ipc_utils.get_ipc_path(session_generation=99)
            self.assertTrue(p_gen.endswith(f"-{os.getpid()}-99"))

        mgr = ipc_utils.IPCSocketManager()
        with patch.object(ipc_utils.IPCSocketManager, "cleanup_stale_sockets") as mock_sweep:
            mgr.close(sweep_stale=False)
            mock_sweep.assert_not_called()
            mgr.close(sweep_stale=True)
            mock_sweep.assert_called_once()

    def test_unmanaged_launch_uses_temp_m3u_and_cleans_up_on_spawn_error(self):
        """Section 3.3: _launch_unmanaged_mpv writes 0o600 M3U for multi-item launches and cleans up on Popen error."""
        from utils.handlers.playback_handler import PlaybackHandler

        ctx = MagicMock()
        ctx.io = file_io
        ctx.script_dir = self.test_dir
        ctx.temp_playlists_dir = os.path.join(self.test_dir, "temp_playlists")
        os.makedirs(os.path.join(self.test_dir, "flags"), exist_ok=True)
        handler = PlaybackHandler(ctx)

        hs_file = os.path.join(self.test_dir, "flags", "handshake_unmanaged_test.json")
        with open(hs_file, "w", encoding="utf-8") as fh:
            fh.write("{}")

        captured_url = {}

        def fake_construct_cmd(**kwargs):
            captured_url["url"] = kwargs.get("url")
            return (["mpv", kwargs.get("url")], False)

        ctx.services.create_handshake_file.return_value = (hs_file, {})
        ctx.services.construct_mpv_command.side_effect = fake_construct_cmd
        ctx.services.get_mpv_popen_kwargs.return_value = {}
        handler.item_processor.enrich_single_item = MagicMock(side_effect=lambda itm, **_kw: [itm])

        playlist = [
            {"id": "u1", "url": "https://example.com/1.mp4", "title": "One"},
            {"id": "u2", "url": "https://example.com/2.mp4", "title": "Two"},
        ]

        with patch("subprocess.Popen", side_effect=OSError("spawn failed")):
            res = handler._launch_unmanaged_mpv(playlist, None, None, None, None, None, settings={}, folder_id="F1")

        self.assertFalse(res.get("success"))
        self.assertIsInstance(captured_url.get("url"), str)
        self.assertTrue(captured_url["url"].startswith("file://"))
        self.assertTrue(captured_url["url"].endswith(".m3u"))
        # Both handshake and temp .m3u must have been cleaned up on spawn failure
        self.assertFalse(os.path.exists(hs_file))
        remaining_m3us = [f for f in os.listdir(ctx.temp_playlists_dir) if f.endswith(".m3u")]
        self.assertEqual(remaining_m3us, [])

if __name__ == '__main__':
    unittest.main()
