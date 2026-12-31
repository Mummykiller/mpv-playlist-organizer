import os
import sys
import platform
import unittest
import json
import time
import logging
import stat
import re
from unittest.mock import MagicMock, patch

# Ensure base_test can be imported
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from base_test import BaseTestCase, PROJECT_ROOT

import file_io
import cli
import services
from playlist_tracker import PlaylistTracker
from utils.handlers.playback_handler import PlaybackHandler
from utils import native_link, security

class TestRobustness(BaseTestCase):
    """Verifies system-level robustness (Heartbeat, Normalization, Handshakes, Parameter Validation, Unmanaged Launch)."""

    def setUp(self):
        super().setUp()
        self.orig_data_dir = file_io.DATA_DIR
        file_io.initialize_paths(self.test_dir)

    def tearDown(self):
        file_io.initialize_paths(self.orig_data_dir)
        super().tearDown()

    def test_handshake_generation(self):
        """Verify services.create_handshake_file creates a 0o600 JSON handshake with expected metadata."""
        flag_dir = os.path.join(self.test_dir, "flags_test")
        item = {
            "id": "ep-42",
            "title": "Episode 42",
            "url": "https://example.com/ep42.mp4",
            "resume_time": 95,
            "headers": {"Referer": "https://example.com/"},
        }
        settings = {"enable_precise_resume": True, "yt_mark_watched": True}

        managed_path = None
        unmanaged_path = None
        try:
            managed_path, managed_flag = services.create_handshake_file(
                flag_dir=flag_dir,
                folder_id="test_folder",
                script_dir=self.test_dir,
                item=item,
                settings=settings,
                playlist_start_index=3,
                is_unmanaged=False,
                is_youtube=True,
                use_ytdl_mpv=True,
                cookies_browser="chrome",
            )
            self.assertTrue(os.path.exists(managed_path))
            self.assertTrue(os.path.basename(managed_path).startswith("handshake_"))
            self.assertFalse(os.path.basename(managed_path).startswith("handshake_unmanaged_"))
            self.assertEqual(managed_flag, f"--script-opts-append=mpv_organizer-handshake={managed_path}")

            if platform.system() != "Windows":
                self.assertEqual(stat.S_IMODE(os.stat(managed_path).st_mode), 0o600)

            with open(managed_path, "r", encoding="utf-8") as f:
                loaded = json.load(f)

            self.assertEqual(loaded["folder_id"], "test_folder")
            self.assertEqual(loaded["project_root"], self.test_dir)
            self.assertEqual(loaded["flag_dir"], flag_dir)
            self.assertEqual(loaded["playlist_start_index"], 3)
            self.assertTrue(loaded["is_youtube"])
            self.assertTrue(loaded["use_ytdl_mpv"])
            self.assertFalse(loaded["is_unmanaged"])
            self.assertEqual(loaded["id"], "ep-42")
            self.assertEqual(loaded["title"], "Episode 42")
            self.assertEqual(loaded["original_url"], "https://example.com/ep42.mp4")
            self.assertEqual(loaded["headers"], {"Referer": "https://example.com/"})
            self.assertEqual(loaded["cookies_browser"], "chrome")
            self.assertIsInstance(loaded["lua_options"], dict)
            self.assertEqual(loaded["lua_options"]["resume_time"], 95)

            unmanaged_path, _ = services.create_handshake_file(
                flag_dir=flag_dir,
                folder_id="test_folder",
                script_dir=self.test_dir,
                item=item,
                settings=settings,
                is_unmanaged=True,
            )
            self.assertTrue(os.path.exists(unmanaged_path))
            self.assertTrue(os.path.basename(unmanaged_path).startswith("handshake_unmanaged_"))
            with open(unmanaged_path, "r", encoding="utf-8") as f:
                self.assertTrue(json.load(f)["is_unmanaged"])
        finally:
            for path in (managed_path, unmanaged_path):
                if path and os.path.exists(path):
                    os.remove(path)
            if managed_path:
                self.assertFalse(os.path.exists(managed_path))

    def test_normalization_simulation(self):
        """Verify real native_link translator & responder key translation, map-key preservation, and round-tripping."""
        from utils.native_link import responder, translator

        incoming_js_payload = {
            "action": "play_batch",
            "request_id": "req-99",
            "folderId": "my_Anime_Folder",
            "playNewInstance": True,
            "playlist": [
                {
                    "itemId": "abc",
                    "resumeTime": 120,
                    "markedAsWatched": False,
                    "headers": {"X-Custom-Header": "KeepMe", "Referer": "https://example.com/"},
                }
            ],
            "__proto__": {"polluted": True},
        }

        # 1. translate() normalizes camelCase -> snake_case into typed PlaybackRequest and preserves request_id
        req = translator.translate(incoming_js_payload)
        self.assertIsInstance(req, native_link.PlaybackRequest)
        self.assertEqual(req.action, "play_batch")
        self.assertEqual(req.request_id, "req-99")
        self.assertEqual(req.folder_id, "my_Anime_Folder")
        self.assertTrue(req.play_new_instance)
        self.assertEqual(req.playlist[0]["item_id"], "abc")
        self.assertEqual(req.playlist[0]["resume_time"], 120)
        self.assertFalse(req.playlist[0]["marked_as_watched"])
        # Header names under "headers" must be preserved verbatim
        self.assertEqual(req.playlist[0]["headers"]["X-Custom-Header"], "KeepMe")

        # 2. _normalize_message strips forbidden __proto__ and preserves folder/domain map keys
        norm = translator._normalize_message({
            "__proto__": {"evil": 1},
            "folders": {
                "My_Custom_Folder": {"lastPlayedId": "ep1", "playlistItems": [{"resumeTime": 10}]}
            },
            "domains": {"sub_domain.example.com": {"autoAdd": True}},
        })
        self.assertNotIn("__proto__", norm)
        self.assertIn("My_Custom_Folder", norm["folders"])
        self.assertEqual(norm["folders"]["My_Custom_Folder"]["last_played_id"], "ep1")
        self.assertEqual(norm["folders"]["My_Custom_Folder"]["playlist_items"][0]["resume_time"], 10)
        self.assertIn("sub_domain.example.com", norm["domains"])
        self.assertTrue(norm["domains"]["sub_domain.example.com"]["auto_add"])

        # 3. responder._translate_keys / success() converts snake_case -> camelCase while preserving
        #    request_id, folder IDs, URL cache keys, headers, and youtube_tools subtree
        py_reply = {
            "request_id": "req-99",
            "is_running": True,
            "folder_id": "my_Anime_Folder",
            "last_played_id": "123",
            "playlist_items": [{"item_id": "abc", "resume_time": 10}],
            "folders": {"My_Custom_Folder": {"last_played_id": "ep1"}},
            "metadata_cache": {"https://example.com/v_1.mp4": {"last_watched": 42}},
            "headers": {"X-Custom-Header": "KeepMe"},
            "__proto__": {"evil": 1},
        }
        translated = responder.success(py_reply)
        self.assertTrue(translated["success"])
        self.assertEqual(translated["request_id"], "req-99")
        self.assertTrue(translated["isRunning"])
        self.assertEqual(translated["folderId"], "my_Anime_Folder")
        self.assertEqual(translated["lastPlayedId"], "123")
        self.assertEqual(translated["playlistItems"][0]["resumeTime"], 10)
        self.assertIn("My_Custom_Folder", translated["folders"])
        self.assertEqual(translated["folders"]["My_Custom_Folder"]["lastPlayedId"], "ep1")
        self.assertIn("https://example.com/v_1.mp4", translated["metadataCache"])
        self.assertEqual(translated["metadataCache"]["https://example.com/v_1.mp4"]["lastWatched"], 42)
        self.assertEqual(translated["headers"]["X-Custom-Header"], "KeepMe")
        self.assertNotIn("__proto__", translated)

        # 4. Round-trip: JS camelCase -> Python snake_case -> JS camelCase
        round_tripped = responder._translate_keys(translator._normalize_message({
            "request_id": "rt-1",
            "folderId": "f1",
            "playlistItems": [{"itemId": "x1", "resumeTime": 55}],
        }))
        self.assertEqual(round_tripped, {
            "request_id": "rt-1",
            "folderId": "f1",
            "playlistItems": [{"itemId": "x1", "resumeTime": 55}],
        })

    def test_heartbeat_persistence(self):
        """Verify that the heartbeat forces a disk commit after the interval."""
        original_data_dir = file_io.DATA_DIR
        file_io.DATA_DIR = self.test_dir
        file_io.initialize_paths()
        try:
            test_folder_id = "heartbeat_test_folder"
            index = file_io.get_index()
            index[test_folder_id] = {"name": "Test Folder", "playlist": []}
            file_io.save_index(index)

            test_playlist = [{"id": "item1", "url": "https://example.com/stream.mp4", "resume_time": 0}]
            file_io.save_playlist_shard(test_folder_id, test_playlist)

            tracker = PlaylistTracker(
                folder_id=test_folder_id,
                initial_playlist=test_playlist,
                file_io=file_io,
                settings={},
                ipc_path="/tmp/mock_ipc_not_existing",
                send_message_func=self.mock_send
            )

            tracker.commit_interval = 0.4
            tracker.is_tracking = True
            tracker._stop_event.clear()
            tracker._start_heartbeat()

            tracker._update_resume_time("item1", 123)
            deadline = time.time() + 2.5
            saved_time = None
            while time.time() < deadline:
                reloaded_playlist = file_io.get_playlist_shard(test_folder_id)
                saved_time = reloaded_playlist[0].get("resume_time")
                if saved_time == 123:
                    break
                time.sleep(0.05)

            self.assertEqual(saved_time, 123, "Progress should have been saved by heartbeat.")
            tracker.stop_tracking()
        finally:
            file_io.DATA_DIR = original_data_dir
            file_io.initialize_paths()

    def test_track_transition_timestamp_isolation(self):
        """Verify that transitioning between playlist items attributes late EOF to the previous item without leaking timestamps."""
        test_folder_id = "transition_test_folder"
        index = file_io.get_index()
        index[test_folder_id] = {"name": "Test Folder", "playlist": []}
        file_io.save_index(index)

        test_playlist = [
            {"id": "item1", "url": "https://example.com/1.mp4", "resume_time": 0},
            {"id": "item2", "url": "https://example.com/2.mp4", "resume_time": 0}
        ]
        file_io.save_playlist_shard(test_folder_id, test_playlist)

        messages = []
        tracker = PlaylistTracker(
            folder_id=test_folder_id,
            initial_playlist=test_playlist,
            file_io=file_io,
            settings={},
            ipc_path="/tmp/mock_ipc_not_existing",
            send_message_func=lambda m: messages.append(m)
        )

        # Drive PlaylistTracker._track() with a mocked IPC event sequence:
        # item1 plays to 1420.5s, transitions to item2, then a late end-file (eof) arrives before item2 plays >= 1s.
        events = iter([
            {"event": "property-change", "name": "user-data/id", "data": "item1"},
            {"event": "property-change", "name": "time-pos", "data": 1419.5},
            {"event": "property-change", "name": "time-pos", "data": 1420.5},
            {"event": "property-change", "name": "user-data/id", "data": "item2"},
            {"event": "end-file", "reason": "eof"},
            {"event": "shutdown"},
        ])

        mock_ipc = MagicMock()
        mock_ipc.connect.return_value = True
        mock_ipc.is_connected.return_value = True
        mock_ipc.receive_event.side_effect = lambda timeout=0.1: next(events, {"event": "shutdown"})

        tracker.is_tracking = True
        with patch("playlist_tracker.ipc_utils.IPCSocketManager", return_value=mock_ipc):
            tracker._track()

        self.assertEqual(tracker.current_id, "item2")
        self.assertEqual(tracker.previous_id, "item1")
        self.assertIn("item1", tracker.completed_this_session)
        self.assertNotIn("item2", tracker.completed_this_session)
        self.assertNotIn("item2", tracker.resume_cache)

    def test_settings_synchronization(self):
        """Verify that shared settings keys in Python (file_io.py) and JS (storageManager.js) stay aligned."""
        original_data_dir = file_io.DATA_DIR
        file_io.initialize_paths(self.test_dir)
        try:
            py_settings = file_io.get_settings()
            js_file = os.path.join(PROJECT_ROOT, "utils", "storageManager.js")
            self.assertTrue(os.path.exists(js_file), "storageManager.js must exist")

            with open(js_file, "r", encoding="utf-8") as f:
                js_content = f.read()

            start = js_content.find("global: {")
            end = js_content.find("domains: {},")
            self.assertGreater(start, 0)
            self.assertGreater(end, start)
            block = js_content[start:end]

            js_keys = []
            for line in block.splitlines():
                m = re.match(r"\s{6,8}([a-zA-Z0-9_]+):", line)
                if m:
                    js_keys.append(m.group(1))

            def camel_to_snake(name):
                s1 = re.sub(r"(.)([A-Z][a-z]+)", r"\1_\2", name)
                return re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", s1).lower()

            js_snake = {camel_to_snake(k): k for k in js_keys}

            ui_only_keys = {
                "minimized", "mode", "log_visible", "pinned", "position", "top", "left", "right", "bottom",
                "anilist_panel_visible", "lock_anilist_panel", "force_panel_attached", "anilist_attach_on_open",
                "minimized_stub_position", "dependency_status", "mpv", "ytdlp", "ffmpeg", "node",
                "launch_geometry", "custom_geometry_width", "custom_geometry_height", "custom_mpv_flags",
                "show_play_new_button", "duplicate_url_behavior", "sync_global_removals", "sync_global_removals_live",
                "auto_append_on_add", "auto_add_inactivity_timeout", "auto_add_auto_off", "confirm_remove_folder",
                "confirm_clear_playlist", "confirm_close_mpv", "confirm_play_new", "confirm_folder_switch",
                "clear_on_completion", "clear_on_item_finish", "clear_scope", "enable_dblclick_copy", "anilist_image_height", "popup_width",
                "show_watched_status_gui", "show_minimized_stub", "one_click_add", "restricted_domains",
                "kb_add_playlist", "kb_play_playlist", "kb_toggle_controller", "kb_switch_playlist", "kb_open_popup",
                "force_terminal", "stream_scanner_timeout", "autofocus_new_folder", "show_copy_title_button",
                "enable_anilist_integration", "disable_anilist_cache", "ytdlp_update_behavior",
                "popup_width_locked", "scraper_filter_words",
            }

            missing_in_python = [
                snake_k for snake_k in js_snake
                if snake_k not in py_settings and snake_k not in ui_only_keys
            ]
            self.assertEqual(
                missing_in_python,
                [],
                f"JS settings keys missing in Python file_io.py: {missing_in_python}"
            )

            settings_js_path = os.path.join(PROJECT_ROOT, "utils", "settings.js")
            with open(settings_js_path, "r", encoding="utf-8") as sf:
                settings_js = sf.read()
            mapped_keys = re.findall(r'key:\s*"([a-zA-Z0-9_]+)"', settings_js)
            self.assertGreater(len(mapped_keys), 0, "Expected preferenceMappings keys in utils/settings.js")
            missing_defaults = [k for k in mapped_keys if k not in js_keys]
            self.assertEqual(
                missing_defaults,
                [],
                f"utils/settings.js preferenceMappings keys missing from storageManager.js defaults: {missing_defaults}"
            )
            missing_allowlist = [
                camel_to_snake(k) for k in mapped_keys
                if camel_to_snake(k) not in security.ALLOWED_SETTINGS_KEYS
            ]
            self.assertEqual(
                missing_allowlist,
                [],
                f"utils/settings.js preferenceMappings keys missing from security.ALLOWED_SETTINGS_KEYS: {missing_allowlist}"
            )
        finally:
            file_io.initialize_paths(original_data_dir)

    def test_popup_html_settings_id_integrity(self):
        """Ensures every setting elementId registered in utils/settings.js exists in popup.html."""
        settings_js = os.path.join(PROJECT_ROOT, "utils", "settings.js")
        popup_html = os.path.join(PROJECT_ROOT, "popup.html")
        self.assertTrue(os.path.exists(settings_js))
        self.assertTrue(os.path.exists(popup_html))

        with open(settings_js, "r", encoding="utf-8") as f:
            js_content = f.read()
        with open(popup_html, "r", encoding="utf-8") as f:
            html_content = f.read()

        element_ids = re.findall(r'elementId:\s*["\']([^"\']+)["\']', js_content)
        self.assertGreater(len(element_ids), 0, "No elementId entries found in utils/settings.js")

        missing = [elem_id for elem_id in element_ids if f'id="{elem_id}"' not in html_content and f"id='{elem_id}'" not in html_content]
        self.assertEqual(missing, [], f"Settings element IDs declared in settings.js missing from popup.html: {missing}")

    # =========================================================================
    # Folder Playback Parameter Validation Tests
    # =========================================================================

    def test_cli_play_folder_parameter_validation(self):
        """Tests parameter validation in CLI folder playback (_cli_play_folder)."""
        mock_args = MagicMock()
        mock_args.folder_id = "test_folder"

        orig_cli_deps = {
            'file_io': getattr(cli, 'file_io', None),
            'mpv_session': getattr(cli, 'mpv_session', None),
            'ipc_utils': getattr(cli, 'ipc_utils', None),
            'time': getattr(cli, 'time', None),
        }
        try:
            with patch('sys.stderr'), patch('builtins.print'):
                # Case 1: Empty or missing data file -> exit 1
                with patch.object(file_io, 'get_all_folders_from_file', return_value={}):
                    cli.file_io = file_io
                    with self.assertRaises(SystemExit) as cm:
                        cli._cli_play_folder(mock_args)
                    self.assertEqual(cm.exception.code, 1)

                # Case 2: Folder not found in library -> exit 1
                with patch.object(file_io, 'get_all_folders_from_file', return_value={"other_folder": {"playlist": []}}):
                    cli.file_io = file_io
                    with self.assertRaises(SystemExit) as cm:
                        cli._cli_play_folder(mock_args)
                    self.assertEqual(cm.exception.code, 1)

                # Case 3: Folder exists but has an empty playlist -> exit 0 (graceful exit)
                with patch.object(file_io, 'get_all_folders_from_file', return_value={"test_folder": {"playlist": []}}):
                    cli.file_io = file_io
                    with self.assertRaises(SystemExit) as cm:
                        cli._cli_play_folder(mock_args)
                    self.assertEqual(cm.exception.code, 0)

                # Case 4: Folder has valid items -> calls mpv_session.start
                valid_items = [{"id": "item1", "url": "https://example.com/v1.mp4", "title": "V1"}]
                mock_mpv_session = MagicMock()
                mock_mpv_session.start.return_value = {"success": True, "handled_directly": True}
                mock_mpv_session.pid = None
                mock_ipc_utils = MagicMock()
                mock_ipc_utils.is_process_alive.return_value = False

                cli.inject_dependencies({
                    'file_io': file_io,
                    'mpv_session': mock_mpv_session,
                    'ipc_utils': mock_ipc_utils,
                    'time': MagicMock()
                })

                with patch.object(file_io, 'get_all_folders_from_file', return_value={"test_folder": {"playlist": valid_items}}):
                    cli._cli_play_folder(mock_args)
                    mock_mpv_session.start.assert_called_once()
                    call_args = mock_mpv_session.start.call_args
                    self.assertEqual(call_args[0][0], valid_items[0])
                    self.assertEqual(call_args[0][1], "test_folder")
        finally:
            cli.inject_dependencies(orig_cli_deps)

    def test_playback_handler_parameter_validation(self):
        """Verifies strict validation of folder_id and playlist items in PlaybackHandler."""
        ctx = MagicMock()
        ctx.metadata_cache = None
        ctx.task_manager = None
        ctx.script_dir = PROJECT_ROOT
        ctx.temp_playlists_dir = os.path.join(self.test_dir, "temp_playlists")
        ctx.sender = self.mock_send
        ctx.io = file_io
        ctx.services = services
        ctx.ipc = MagicMock()
        ctx.mpv = MagicMock()
        handler = PlaybackHandler(ctx)

        # 1. handle_play missing folder_id or url_item
        req_missing_folder = native_link.PlaybackRequest(action="play", folder_id=None, url_item={"url": "https://example.com"})
        res = handler.handle_play(req_missing_folder)
        self.assertFalse(res.get("success"))
        self.assertIn("Missing folder_id or url_item", res.get("error"))

        req_missing_item = native_link.PlaybackRequest(action="play", folder_id="f1", url_item=None)
        res = handler.handle_play(req_missing_item)
        self.assertFalse(res.get("success"))
        self.assertIn("Missing folder_id or url_item", res.get("error"))

        # 2. handle_play_batch missing folder_id or playlist
        req_batch_no_folder = native_link.PlaybackRequest(action="play_batch", folder_id=None, playlist=[{"url": "https://example.com"}])
        res = handler.handle_play_batch(req_batch_no_folder)
        self.assertFalse(res.get("success"))
        self.assertIn("Missing folder_id or playlist", res.get("error"))

        req_batch_no_playlist = native_link.PlaybackRequest(action="play_batch", folder_id="f1", playlist=None)
        res = handler.handle_play_batch(req_batch_no_playlist)
        self.assertFalse(res.get("success"))
        self.assertIn("Missing folder_id or playlist", res.get("error"))

        # 3. handle_append missing folder_id or items
        req_append_no_folder = native_link.PlaybackRequest(action="append", folder_id=None, url_item={"url": "https://example.com"})
        res = handler.handle_append(req_append_no_folder)
        self.assertFalse(res.get("success"))
        self.assertIn("Missing folder_id or items", res.get("error"))

        req_append_no_items = native_link.PlaybackRequest(action="append", folder_id="f1", url_item=None, url_items=None)
        res = handler.handle_append(req_append_no_items)
        self.assertFalse(res.get("success"))
        self.assertIn("Missing folder_id or items", res.get("error"))

        # 4. handle_remove_item_live validation
        req_remove_missing = native_link.LiveUpdateRequest(action="remove_item_live", folder_id=None, item_id="item1")
        res = handler.handle_remove_item_live(req_remove_missing)
        self.assertFalse(res.get("success"))
        self.assertIn("Missing folder_id or item_id", res.get("error"))

        # 5. handle_reorder_live validation
        req_reorder_missing = native_link.LiveUpdateRequest(action="reorder_live", folder_id="f1", new_order=None)
        res = handler.handle_reorder_live(req_reorder_missing)
        self.assertFalse(res.get("success"))
        self.assertIn("Missing folder_id or new_order", res.get("error"))

    def test_single_play_promotion_to_folder_batch(self):
        """Verifies promotion of a single play request to full folder batch with state merge."""
        original_data_dir = file_io.DATA_DIR
        file_io.DATA_DIR = self.test_dir
        file_io.initialize_paths()
        try:
            folder_id = "test_promo_folder"
            shard_items = [
                {"id": "item1", "title": "Old Title 1", "url": "https://example.com/1", "resume_time": 10},
                {"id": "item2", "title": "Item 2", "url": "https://example.com/2", "resume_time": 0}
            ]
            file_io.save_playlist_shard(folder_id, shard_items)

            ctx = MagicMock()
            ctx.script_dir = PROJECT_ROOT
            ctx.temp_playlists_dir = os.path.join(self.test_dir, "temp_playlists")
            ctx.sender = self.mock_send
            ctx.io = file_io
            ctx.services = services
            ctx.ipc = MagicMock()
            ctx.mpv = MagicMock()
            handler = PlaybackHandler(ctx)

            # Incoming request targets item1 with updated title and resume time
            incoming_item = {"id": "item1", "title": "Updated Title 1", "url": "https://example.com/1", "resume_time": 45}
            req = native_link.PlaybackRequest(
                action="play",
                folder_id=folder_id,
                url_item=incoming_item,
                play_new_instance=False
            )

            handler.mpv_session.is_alive = False
            handler.mpv_session.launch_cancelled = False
            handler.mpv_session.start.return_value = {"success": True, "handled_directly": True}

            res = handler._orchestrate_playback(req, 'single')
            self.assertTrue(res.get("success"), f"Playback promotion failed: {res}")
            handler.mpv_session.start.assert_called_once()

            # Verify launch payload was promoted to batch and item1 state was merged
            launch_payload = handler.mpv_session.start.call_args[0][0]
            self.assertIsInstance(launch_payload, list)
            self.assertEqual(len(launch_payload), 2)
            self.assertEqual(launch_payload[0]["title"], "Updated Title 1")
            self.assertEqual(launch_payload[0]["resume_time"], 45)
            # Promoted single-item play must pass playlist_start_id=target_id
            self.assertEqual(handler.mpv_session.start.call_args.kwargs.get("playlist_start_id"), "item1")

            # Non-promoted single play (play_new_instance=True) with enable_precise_resume=False clears resume_time
            handler.mpv_session.start.reset_mock()
            req_no_resume = native_link.PlaybackRequest(
                action="play",
                folder_id=folder_id,
                url_item={"id": "item2", "title": "Item 2", "url": "https://example.com/2", "resume_time": 120},
                play_new_instance=True,
                settings={"enable_precise_resume": False},
            )
            res_no_resume = handler._orchestrate_playback(req_no_resume, 'single')
            self.assertTrue(res_no_resume.get("success"))
            no_resume_payload = handler.mpv_session.start.call_args[0][0]
            self.assertIsInstance(no_resume_payload, dict)
            self.assertIsNone(no_resume_payload.get("resume_time"))

            # Non-promoted single play with enable_precise_resume=True preserves resume_time
            handler.mpv_session.start.reset_mock()
            req_keep_resume = native_link.PlaybackRequest(
                action="play",
                folder_id=folder_id,
                url_item={"id": "item2", "title": "Item 2", "url": "https://example.com/2", "resume_time": 120},
                play_new_instance=True,
                settings={"enable_precise_resume": True},
            )
            res_keep_resume = handler._orchestrate_playback(req_keep_resume, 'single')
            self.assertTrue(res_keep_resume.get("success"))
            keep_resume_payload = handler.mpv_session.start.call_args[0][0]
            self.assertIsInstance(keep_resume_payload, dict)
            self.assertEqual(keep_resume_payload.get("resume_time"), 120)
        finally:
            file_io.DATA_DIR = original_data_dir
            file_io.initialize_paths()

    # =========================================================================
    # Unmanaged MPV Launch Options Tests
    # =========================================================================

    def test_unmanaged_mpv_command_builder(self):
        """Validates that construct_mpv_command accepts flag_dir without errors."""
        cmd, has_terminal = services.construct_mpv_command(
            mpv_exe="mpv",
            url=["https://example.com/stream.m3u8"],
            flag_dir=os.path.join(self.test_dir, "flags_test")
        )
        self.assertTrue(isinstance(cmd, list))
        self.assertIn("mpv", cmd[0])
        self.assertIn("https://example.com/stream.m3u8", cmd)

    def test_unmanaged_mpv_safe_flags_allowlist(self):
        """Verifies custom MPV flags allowlist filtering: preserves safe flags, strips unsafe ones."""
        custom_flags = "--volume=80 --speed=1.25 --script=/tmp/malicious.lua --input-ipc-server=/tmp/sock --fullscreen --vo=null"
        cmd, _ = services.construct_mpv_command(
            mpv_exe="mpv",
            url=["https://example.com/test.mp4"],
            custom_mpv_flags=custom_flags,
            flag_dir=os.path.join(self.test_dir, "flags")
        )
        cmd_str = " ".join(cmd)

        # Allowed flags in SAFE_MPV_FLAGS_ALLOWLIST
        self.assertIn("--volume=80", cmd)
        self.assertIn("--speed=1.25", cmd)
        self.assertIn("--fullscreen", cmd)

        # Disallowed flags must be stripped
        self.assertNotIn("--script=/tmp/malicious.lua", cmd_str)
        self.assertNotIn("--input-ipc-server", cmd_str)
        self.assertNotIn("--vo=null", cmd_str)

    def test_unmanaged_mpv_geometry_validation(self):
        """Verifies geometry sanitization against command injection."""
        flag_dir = os.path.join(self.test_dir, "flags")

        # Valid geometry formats
        cmd_valid, _ = services.construct_mpv_command(
            mpv_exe="mpv",
            url="https://example.com/video.mp4",
            geometry="1280x720",
            custom_width="1280",
            custom_height="720",
            flag_dir=flag_dir
        )
        self.assertIn("--geometry=1280x720", cmd_valid)

        # Malformed / injected geometry must not be included
        cmd_injected, _ = services.construct_mpv_command(
            mpv_exe="mpv",
            url="https://example.com/video.mp4",
            geometry="1280x720;reboot",
            custom_width="1280;calc",
            custom_height="720|malicious",
            flag_dir=flag_dir
        )
        for arg in cmd_injected:
            self.assertNotIn(";reboot", arg)
            self.assertNotIn("calc", arg)
            self.assertNotIn("malicious", arg)

    def test_unmanaged_mpv_url_protocol_filtering(self):
        """Verifies that construct_mpv_command filters out URLs with disallowed protocols."""
        mixed_urls = [
            "https://example.com/safe.mp4",
            "javascript:alert(1)",
            "file:///tmp/safe_local.mkv",
            "data:text/html,evil"
        ]
        cmd, _ = services.construct_mpv_command(
            mpv_exe="mpv",
            url=mixed_urls,
            flag_dir=os.path.join(self.test_dir, "flags")
        )
        self.assertIn("https://example.com/safe.mp4", cmd)
        self.assertIn("file:///tmp/safe_local.mkv", cmd)
        self.assertNotIn("javascript:alert(1)", cmd)
        self.assertNotIn("data:text/html,evil", cmd)

    def test_unmanaged_launch_pipeline(self):
        """Verifies full _launch_unmanaged_mpv execution: handshake creation, command building, and subprocess call."""
        ctx = MagicMock()
        ctx.metadata_cache = None
        ctx.task_manager = None
        ctx.script_dir = PROJECT_ROOT
        ctx.temp_playlists_dir = os.path.join(self.test_dir, "temp_playlists")
        ctx.sender = self.mock_send
        ctx.io = file_io
        ctx.services = services
        ctx.ipc = MagicMock()
        ctx.mpv = MagicMock()
        handler = PlaybackHandler(ctx)

        playlist = [
            {"id": "item1", "url": "https://example.com/movie.mp4", "title": "Movie 1", "resume_time": 60}
        ]

        with patch("subprocess.Popen") as mock_popen:
            mock_proc = MagicMock()
            mock_proc.stdout = None
            mock_popen.return_value = mock_proc

            res = handler._launch_unmanaged_mpv(
                playlist=playlist,
                geometry=None,
                custom_width=None,
                custom_height=None,
                custom_mpv_flags="--fullscreen --input-ipc-server=/tmp/bad",
                automatic_mpv_flags=[{"flag": "--ontop", "enabled": True}, {"flag": "--invalid", "enabled": True}],
                folder_id="unmanaged_folder"
            )

            self.assertTrue(res.get("success"), f"Launch failed: {res}")
            mock_popen.assert_called_once()
            spawned_cmd = mock_popen.call_args[0][0]
            spawned_cmd_str = " ".join(spawned_cmd)

            # Unmanaged launch must include handshake script-opt with handshake_unmanaged_ prefix
            self.assertIn("--script-opts-append=", spawned_cmd_str)
            self.assertIn("handshake_unmanaged_", spawned_cmd_str)

            # Safe custom flag preserved, unsafe stripped
            self.assertIn("--fullscreen", spawned_cmd)
            self.assertNotIn("--input-ipc-server", spawned_cmd_str)

            # Automatic safe flag included, unsafe omitted
            self.assertIn("--ontop", spawned_cmd)
            self.assertNotIn("--invalid", spawned_cmd)

            # Global --start must NOT be passed as a CLI argument for playlist robustness
            for arg in spawned_cmd:
                self.assertFalse(arg.startswith("--start="), "Global --start should not be passed to CLI in unmanaged mode")

    def test_unmanaged_launch_empty_playlist_failure(self):
        """Verifies that unmanaged launch fails gracefully when playlist is empty."""
        ctx = MagicMock()
        ctx.metadata_cache = None
        ctx.task_manager = None
        ctx.script_dir = PROJECT_ROOT
        ctx.temp_playlists_dir = os.path.join(self.test_dir, "temp_playlists")
        ctx.sender = self.mock_send
        ctx.io = file_io
        ctx.services = services
        ctx.ipc = MagicMock()
        ctx.mpv = MagicMock()
        handler = PlaybackHandler(ctx)

        res = handler._launch_unmanaged_mpv(
            playlist=[],
            geometry=None,
            custom_width=None,
            custom_height=None,
            custom_mpv_flags=None,
            automatic_mpv_flags=None
        )
        self.assertFalse(res.get("success"))
        self.assertIn("Could not resolve any items", res.get("error"))

    def test_filelock_stale_pid_recovery(self):
        """Simulates a lock file held by a non-existent PID and verifies FileLock cleans it up and acquires cleanly."""
        target_file = os.path.join(self.test_dir, "stale_test.json")
        lock_file = f"{target_file}.lock"

        # Find a PID that is definitely not running
        dead_pid = 9999999
        try:
            os.kill(dead_pid, 0)
            dead_pid = 9999998
        except OSError as e:
            logging.debug(f"[TEST] Confirmed dead PID {dead_pid}: {e}")

        with open(lock_file, "w", encoding="utf-8") as f:
            f.write(str(dead_pid))

        self.assertTrue(os.path.exists(lock_file))

        # FileLock should identify the dead PID, remove the stale lock, and acquire
        with file_io.FileLock(target_file, timeout=2.0) as lock:
            self.assertTrue(lock.is_file_locked)
            with open(lock_file, "r", encoding="utf-8") as f:
                holder = f.read().strip()
            self.assertEqual(holder, str(os.getpid()))

        # Lock should be released upon context exit
        self.assertFalse(lock.is_file_locked)
        if platform.system() == "Windows":
            self.assertFalse(os.path.exists(lock_file))
        else:
            self.assertTrue(os.path.exists(lock_file))

    def test_youtube_url_analyzer_and_responder_key_preservation(self):
        """Verifies strict YOUTUBE_RE, rsplit('|', 1) pipe handling, playlist URL detection,
        import_from_file key preservation, and .ruff_cache exclusion in create_release."""
        import fnmatch
        from utils import url_analyzer
        from utils.native_link import responder, translator
        from testing_tools import create_release

        # 1. Strict YOUTUBE_RE and playlist URL check
        self.assertIsNone(url_analyzer.YOUTUBE_RE.search("https://example.com/video.mp4?ref=youtube.com"))
        self.assertIsNotNone(url_analyzer.YOUTUBE_RE.search("https://www.youtube.com/watch?v=dQw4w9WgXcQ"))
        self.assertTrue(url_analyzer.is_youtube_playlist_url("https://www.youtube.com/playlist?list=PL123"))
        self.assertFalse(url_analyzer.is_youtube_playlist_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123"))

        # 2. run_bypass_logic handles '|' inside titles via rsplit and ignores '&list=' on watch URLs
        mock_proc = MagicMock()
        mock_proc.stdout = "Epic Song | Official Video | Artist|https://www.youtube.com/watch?v=vid22222222\n"
        with patch("utils.url_analyzer.subprocess.run", return_value=mock_proc), \
             patch("utils.url_analyzer.get_cookies_file", return_value=None), \
             patch("utils.url_analyzer.is_safe_url", return_value=True), \
             patch("shutil.which", return_value="/usr/bin/yt-dlp"):
            res_playlist = url_analyzer.run_bypass_logic(
                "https://www.youtube.com/playlist?list=PL123",
                "None",
                True,
                "TestUA",
            )
            self.assertTrue(res_playlist.get("is_playlist"))
            self.assertEqual(res_playlist["entries"][0]["title"], "Epic Song | Official Video | Artist")
            self.assertEqual(res_playlist["entries"][0]["url"], "https://www.youtube.com/watch?v=vid22222222")

            res_single = url_analyzer.run_bypass_logic(
                "https://www.youtube.com/watch?v=ep12&list=PL123&index=12",
                "None",
                True,
                "TestUA",
            )
            self.assertFalse(res_single.get("is_playlist", False))
            self.assertEqual(res_single["url"], "https://www.youtube.com/watch?v=ep12&list=PL123&index=12")

        # 3. Responder preserves top-level folder names, domain keys, and youtubeTools keys on import_from_file
        raw_import = {
            "my_anime_list": {"playlist": [{"id": "1", "url": "https://example.com/1"}]},
            "settings": {
                "anilist_cache": {"foo": 1},
                "ui_preferences": {"domains": {"my_custom_site.local": {"minimized": True}}},
            },
            "youtubeTools": {
                "enabled": True,
                "settings": {"frame-removal-settings": {"blocked-keywords": "foo_bar"}},
                "library": {"vid_abc_123": {"id": "vid_abc_123"}},
            },
        }
        reply = responder.success(data=raw_import, preserve_data_keys=True)
        self.assertIn("my_anime_list", reply["data"])
        self.assertIn("my_custom_site.local", reply["data"]["settings"]["ui_preferences"]["domains"])
        self.assertIn("vid_abc_123", reply["data"]["youtubeTools"]["library"])

        norm = translator._normalize_message({"youtubeTools": raw_import["youtubeTools"]})
        self.assertIn("vid_abc_123", norm["youtube_tools"]["library"])

        # 4. create_release excludes .ruff_cache
        self.assertTrue(any(fnmatch.fnmatch(".ruff_cache", p) for p in create_release.IGNORE_PATTERNS))

    def test_safe_json_load_rejects_non_dict_and_falls_back(self):
        """Regression: _safe_json_load rejects non-dict JSON when default_factory is dict, falling back to .bak then {}."""
        target = os.path.join(self.test_dir, "non_dict.json")
        bak = f"{target}.bak"

        with open(target, "w", encoding="utf-8") as f:
            f.write("[1, 2, 3]")
        with open(bak, "w", encoding="utf-8") as f:
            json.dump({"ok": True}, f)

        loaded = file_io._safe_json_load(target)
        self.assertEqual(loaded, {"ok": True})

        with open(target, "w", encoding="utf-8") as f:
            f.write('"just-a-string"')
        with open(bak, "w", encoding="utf-8") as f:
            f.write("42")
        self.assertEqual(file_io._safe_json_load(target), {})

    def test_shadow_copy_browser_parsing_and_isfile_guard(self):
        """Regression: extract_with_shadow_copy strips :PROFILE/+KEYRING, rejects unmapped browsers, and checks isfile."""
        from utils import url_analyzer

        with patch("platform.system", return_value="Linux"):
            # Unmapped browser returns False instead of passing ~/.config directory
            self.assertFalse(url_analyzer.VolatileCookieManager.extract_with_shadow_copy("firefox:default", "https://example.com", "/tmp/out.txt"))
            # Profile/keyring suffix parsed to base browser; missing Cookies file returns False
            with patch("os.path.expanduser", return_value=self.test_dir):
                os.makedirs(os.path.join(self.test_dir, ".config", "google-chrome", "Default", "Cookies"), exist_ok=True)
                # Cookies path is a directory, not a file -> must return False
                self.assertFalse(url_analyzer.VolatileCookieManager.extract_with_shadow_copy("chrome+gnomekeyring:Profile 1", "https://example.com", "/tmp/out.txt"))

    def test_janitor_clean_temp_dir_scans_without_creating_volatile_dir(self):
        """Regression: Janitor.clean_temp_dir does not call get_volatile_dir() and cleans stale dead-PID cookie dirs."""
        from utils.janitor import Janitor
        from utils import url_analyzer

        temp_sub = os.path.join(self.test_dir, "janitor_temp")
        volatile_parent = os.path.join(self.test_dir, "volatile_base")
        os.makedirs(temp_sub, exist_ok=True)
        os.makedirs(volatile_parent, exist_ok=True)

        stale_dir = os.path.join(volatile_parent, "mpv_cookies_99999999_stale")
        os.makedirs(stale_dir, exist_ok=True)
        old_time = time.time() - (48 * 3600)
        os.utime(stale_dir, (old_time, old_time))

        janitor = Janitor(self.test_dir, temp_sub)
        with patch.object(url_analyzer.VolatileCookieManager, "get_volatile_dir", side_effect=AssertionError("must not create volatile dir")), \
             patch("platform.system", return_value="Darwin"), \
             patch.object(file_io, "TEMP_DIR", volatile_parent), \
             patch("utils.janitor.is_pid_running", return_value=False):
            janitor.clean_temp_dir()

        self.assertFalse(os.path.exists(stale_dir))

    def test_python_loader_unmanaged_isolation_guards(self):
        """Regression: python_loader.lua does not pass --time/--last-played when is_unmanaged and returns early without creds."""
        lua_path = os.path.join(PROJECT_ROOT, "mpv_scripts", "python_loader.lua")
        with open(lua_path, "r", encoding="utf-8") as f:
            content = f.read()
        self.assertIn("if not is_unmanaged then", content)
        self.assertIn("elseif is_unmanaged then", content)

    def test_bridge_symmetry_preserved_payload_and_named_folders(self):
        """Section 1.4: PreservedPayload dict/list, export_playlists vs export_data scoping, URL keys, and folders named 'folders'/'domains'."""
        from utils.native_link import responder, translator
        from utils.handlers.data_handler import DataHandler

        # 1. List-root JSON import preservation across _translate_keys & json.dumps
        list_payload = [{"snake_key": 1, "headers": {"User-Agent": "X"}}]
        res_list = responder.success(data=list_payload, preserve_data_keys=True)
        self.assertIsInstance(res_list["data"], responder.PreservedList)
        retranslated = responder._translate_keys(dict(res_list))
        self.assertEqual(retranslated["data"], list_payload)
        self.assertEqual(json.loads(json.dumps(res_list))["data"], list_payload)

        # 2. _camel_to_snake preserves URL keys containing '://'
        url_key = "https://example.com/WatchVideo?fooBar=1"
        self.assertEqual(translator._camel_to_snake(url_key), url_key)

        # 3. export_playlists normalizes single-folder data keys, while export_data preserves folder IDs
        norm_export_pl = translator._normalize_message({
            "action": "export_playlists",
            "data": {"lastPlayedId": "ep1", "playlist": [{"resumeTime": 33}]},
        })
        self.assertEqual(norm_export_pl["data"]["last_played_id"], "ep1")
        self.assertEqual(norm_export_pl["data"]["playlist"][0]["resume_time"], 33)

        norm_export_data = translator._normalize_message({
            "action": "export_data",
            "data": {"MyCustomFolder": {"lastPlayedId": "ep2", "playlist": [{"resumeTime": 44}]}},
        })
        self.assertIn("MyCustomFolder", norm_export_data["data"])
        self.assertEqual(norm_export_data["data"]["MyCustomFolder"]["last_played_id"], "ep2")

        # 4. User folders literally named "folders" or "domains" still translate inner fields in both directions
        tricky_in = {
            "folders": {
                "folders": {"lastPlayedId": "f-inner", "playlist": [{"resumeTime": 12}]},
                "domains": {"lastPlayedId": "d-inner"},
            }
        }
        norm_tricky = translator._normalize_message(tricky_in)
        self.assertEqual(norm_tricky["folders"]["folders"]["last_played_id"], "f-inner")
        self.assertEqual(norm_tricky["folders"]["folders"]["playlist"][0]["resume_time"], 12)
        self.assertEqual(norm_tricky["folders"]["domains"]["last_played_id"], "d-inner")

        back_tricky = responder._translate_keys(norm_tricky)
        self.assertEqual(back_tricky["folders"]["folders"]["lastPlayedId"], "f-inner")
        self.assertEqual(back_tricky["folders"]["folders"]["playlist"][0]["resumeTime"], 12)
        self.assertEqual(back_tricky["folders"]["domains"]["lastPlayedId"], "d-inner")

        # 5. handle_get_metadata_cache returns preserve_data_keys=True
        ctx = MagicMock()
        ctx.metadata_cache.get_shard.return_value = {
            "https://example.com/v1": {"use_ytdl_mpv": True, "headers": {"User-Agent": "UA"}}
        }
        dh = DataHandler(ctx)
        cache_reply = dh.handle_get_metadata_cache(native_link.DataSyncRequest(action="get_metadata_cache", shard="example.com"))
        self.assertIn("https://example.com/v1", cache_reply["data"])
        self.assertIn("use_ytdl_mpv", cache_reply["data"]["https://example.com/v1"])

    def test_task_manager_cancellation_race_and_control_actions(self):
        """Section 2.1: cancel_job enters 'cancelling', ignores progress-only updates, and cancel_task is in CONTROL_ACTIONS."""
        import native_host
        from utils.native_link.task_manager import TaskManager

        self.assertIn("cancel_task", native_host.CONTROL_ACTIONS)

        sent = []
        tm = TaskManager(sent.append)
        job_id = tm.create_job("append_batch", "Appending", total=5)
        tm.update_job(job_id, status="processing")
        tm.cancel_job(job_id)

        self.assertTrue(tm.is_cancelled(job_id))
        self.assertEqual(sent[-1]["task"]["status"], "cancelling")

        # Progress-only update after cancel_job must NOT clear cancellation or remove the job
        before_len = len(sent)
        tm.update_job(job_id, progress=2)
        self.assertTrue(tm.is_cancelled(job_id))
        self.assertEqual(len(sent), before_len)

        # Explicit terminal status cleans up the job and cancellation flag
        tm.update_job(job_id, status="cancelled")
        self.assertFalse(tm.is_cancelled(job_id))
        self.assertTrue(sent[-1]["removed"])
        self.assertEqual(sent[-1]["task"]["status"], "cancelled")

    def test_metadata_cache_external_stream_poisoning_and_missing_shard(self):
        """Section 2.2: Externally resolved streams are not cached; valid entries keep disable_http_persistent/mark_watched; missing shards create no lock."""
        from utils.native_link.metadata_cache import MetadataCache
        from utils.item_processor import ItemProcessor

        cache = MetadataCache(self.test_dir, file_io)

        # 1. Missing or traversal shards return {} without creating .lock files
        self.assertEqual(cache.get_shard("nonexistent.example"), {})
        self.assertEqual(cache.get_shard(".."), {})
        self.assertEqual(cache.get_shard(""), {})
        lock_files = [f for f in os.listdir(cache.cache_dir) if f.endswith(".lock")]
        self.assertEqual(lock_files, [])

        # 2. Externally resolved landing page (processed_url != url and not use_ytdl) must NOT be cached
        mock_services = MagicMock()
        mock_services.apply_bypass_script.return_value = (
            "https://cdn.example.com/ephemeral-token.m3u8",
            {"User-Agent": "TestUA"},
            None,
            False,  # use_ytdl_mpv=False
            False,
            None,
            False,
            None,
            False,
            None,
            None,
        )
        proc = ItemProcessor(mock_services, MagicMock(), file_io, metadata_cache=cache)
        page_url = "https://anime-site.example/watch/ep1"
        res = proc.enrich_single_item({"url": page_url, "title": "Ep 1"}, settings={"enable_url_analysis": True}, quiet=True)
        self.assertEqual(res[0]["url"], "https://cdn.example.com/ephemeral-token.m3u8")
        self.assertIsNone(cache.get(page_url), "Externally resolved ephemeral stream must not poison MetadataCache")

        # 3. Valid ytdl item persists and restores disable_http_persistent and mark_watched
        yt_url = "https://www.youtube.com/watch?v=abc12345678"
        mock_services.apply_bypass_script.return_value = (
            yt_url,
            {"User-Agent": "TestUA"},
            None,
            True,   # use_ytdl_mpv=True
            True,
            None,
            True,   # disable_http_persistent=True
            None,
            True,   # mark_watched=True
            "best",
            "chrome",
        )
        res_yt = proc.enrich_single_item({"url": yt_url, "title": "YT Ep"}, settings={"enable_url_analysis": True}, quiet=True)
        self.assertTrue(res_yt[0]["disable_http_persistent"])
        self.assertTrue(res_yt[0]["mark_watched"])

        # Second call hits cache without invoking apply_bypass_script again
        mock_services.apply_bypass_script.reset_mock()
        res_cached = proc.enrich_single_item({"url": yt_url, "title": "YT Ep"}, settings={"enable_url_analysis": True}, quiet=True)
        mock_services.apply_bypass_script.assert_not_called()
        self.assertTrue(res_cached[0]["disable_http_persistent"])
        self.assertTrue(res_cached[0]["mark_watched"])

    def test_services_cli_and_data_handler_hardening(self):
        """Section 2.5: force_sanitize_headers copy/case-dedup/hostname check, cli already_active guard, BaseHandler laziness, export guards."""
        from utils.handlers.data_handler import DataHandler

        # 1. force_sanitize_headers: non-mutating, case-insensitive dedup, strict hostname check
        orig_headers = {"referer": "https://stale.example/", "ORIGIN": "https://stale.example", "User-Agent": "UA"}
        sanitized = services.force_sanitize_headers("https://vault-01.owocdn.top/stream/1/uwu.m3u8", orig_headers)
        self.assertEqual(orig_headers["referer"], "https://stale.example/")  # caller dict not mutated
        self.assertEqual(sanitized["Referer"], "https://kwik.cx/")
        self.assertEqual(sanitized["Origin"], "https://kwik.cx")
        self.assertNotIn("referer", sanitized)
        self.assertNotIn("ORIGIN", sanitized)

        # Must NOT match kwik.cx inside query string of unrelated host
        untouched = services.force_sanitize_headers("https://evil.example/?ref=kwik.cx", {"Referer": "https://keep.example/"})
        self.assertEqual(untouched["Referer"], "https://keep.example/")

        # 2. cli._cli_play_folder skips Pass 2 when Pass 1 returns already_active=True
        mock_args = MagicMock(folder_id="test_folder")
        valid_items = [{"id": "i1", "url": "https://example.com/1.mp4", "title": "V1"}]
        mock_mpv = MagicMock()
        mock_mpv.start.return_value = {"success": True, "already_active": True}
        mock_mpv.pid = None
        orig_cli_deps = {
            "file_io": getattr(cli, "file_io", None),
            "mpv_session": getattr(cli, "mpv_session", None),
            "ipc_utils": getattr(cli, "ipc_utils", None),
        }
        try:
            cli.inject_dependencies({"file_io": file_io, "mpv_session": mock_mpv, "ipc_utils": MagicMock()})
            with patch("builtins.print"), \
                 patch.object(file_io, "get_all_folders_from_file", return_value={"test_folder": {"playlist": valid_items}}):
                cli._cli_play_folder(mock_args)
            mock_mpv.start.assert_called_once()
        finally:
            cli.inject_dependencies(orig_cli_deps)

        # 3. BaseHandler lazily initializes item_processor and server_token
        ctx = MagicMock()
        ctx.io = file_io
        dh = DataHandler(ctx)
        self.assertIsNone(dh._item_processor)
        self.assertIsNone(dh._server_token)

        # 4. handle_export_all_separately skips non-dict folder entries and handles empty safe_name
        req = native_link.DataSyncRequest(
            action="export_all_playlists_separately",
            data={
                "not_a_dict": "bad",
                "!!!": {"playlist": [{"id": "1", "url": "https://example.com/1.mp4"}]},
            },
        )
        res = dh.handle_export_all_separately(req)
        self.assertTrue(res.get("success"))
        self.assertIn("1 playlists", res.get("message", ""))

    def test_cookie_negative_cache_and_storage_hardening(self):
        """Sections 3.2, 3.3, 3.6 & 4.5: Cookie negative cache, M3U fragment regex, merge coercion, FileLock release, SmartReorder, settings cleanup."""
        from utils import url_analyzer
        from utils.mpv_command_builder import MpvCommandBuilder
        from utils.file_lock import FileLock
        from utils.smart_reorder import SmartReorder

        # 1. Cookie 60s negative cache prevents repeated subprocess storms
        with url_analyzer._COOKIES_CACHE_LOCK:
            url_analyzer._COOKIES_CACHE["path"] = None
            url_analyzer._COOKIES_CACHE["browser"] = None
            url_analyzer._COOKIES_CACHE["timestamp"] = 0
            url_analyzer._COOKIES_CACHE["failed_at"] = {}

        with patch("utils.url_analyzer.subprocess.run") as mock_run, \
             patch.object(url_analyzer.VolatileCookieManager, "extract_with_shadow_copy", return_value=False):
            r1 = url_analyzer.get_cookies_file("chrome", "https://www.youtube.com/watch?v=12345678901")
            r2 = url_analyzer.get_cookies_file("chrome", "https://www.youtube.com/watch?v=12345678901")
            self.assertIsNone(r1)
            self.assertIsNone(r2)
            self.assertEqual(mock_run.call_count, 1, "Second call within 60s must hit negative cache")
        url_analyzer.VolatileCookieManager.cleanup_volatile_dir()

        # 2. _LOCAL_M3U_SERVER_RE allows optional #mpv_organizer_id=... fragment
        self.assertTrue(MpvCommandBuilder._is_allowed_command_url(
            "http://127.0.0.1:43210/playlist.m3u?token=deadbeef1234#mpv_organizer_id=item-99"
        ))

        # 3. _merge_playlists safely coerces None/invalid last_modified timestamps
        merged = file_io._merge_playlists(
            [{"id": "a", "title": "Old", "last_modified": None}],
            [{"id": "a", "title": "New", "last_modified": "not-a-number"}],
        )
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["title"], "New")

        # 4. _safe_json_load catches UnicodeDecodeError gracefully
        bad_utf8 = os.path.join(self.test_dir, "bad_utf8.json")
        with open(bad_utf8, "wb") as f:
            f.write(b"\xff\xfe\xfd")
        self.assertEqual(file_io._safe_json_load(bad_utf8), {})

        # 5. FileLock releases thread_lock when BaseException occurs inside __enter__
        lock_target = os.path.join(self.test_dir, "interrupt_test.json")
        fl = FileLock(lock_target, timeout=1.0)
        with patch("os.open", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                fl.__enter__()
        # Thread lock must be released and re-acquirable immediately
        with FileLock(lock_target, timeout=1.0) as fl2:
            self.assertTrue(fl2.is_file_locked)

        # 6. SmartReorder groups & orders using precomputed norm_title + quick_ratio
        sr = SmartReorder(threshold=0.85)
        ordered = sr.organize([
            {"title": "Show Alpha Episode 03"},
            {"title": "Other Series Ep 2"},
            {"title": "Show Alpha Episode 01"},
            {"title": "Other Series Ep 1"},
        ])
        self.assertEqual([x["title"] for x in ordered], [
            "Show Alpha Episode 01",
            "Show Alpha Episode 03",
            "Other Series Ep 1",
            "Other Series Ep 2",
        ])

        # 7. Section 4.5 Python settings cleanup parity
        py_settings = file_io.get_settings()
        for removed_key in ("os_platform", "ultra_video_sync", "enable_per_item_mark_watched", "clear_on_item_finish"):
            self.assertNotIn(removed_key, py_settings)
        for removed_allow_key in ("os_platform", "ultra_video_sync", "enable_per_item_mark_watched", "volume", "speed"):
            self.assertNotIn(removed_allow_key, security.ALLOWED_SETTINGS_KEYS)

if __name__ == '__main__':
    unittest.main()
