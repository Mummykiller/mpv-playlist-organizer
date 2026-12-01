# MPV Handshake Schema, IPC Operations & Lua Hooks Reference

This reference documents the JSON handshake file schema, extracted session modules (`utils/session_ipc_ops.py` and `utils/session_health.py`), and custom MPV Lua scripts (`mpv_scripts/adaptive_headers.lua` and `mpv_scripts/on_completion.lua`).

---

## 1. Temporary JSON Handshake Mechanism (`services.py:create_handshake_file`)

Passing complex per-item headers, Lua options, and folder metadata via CLI arguments risks hitting Windows command-line length limits (7,500 chars enforced in `MpvCommandBuilder.build`). Instead, Python writes an atomic JSON file in `DATA_DIR/flags/`:

1. Creates `handshake_<uuid>.json` (or `handshake_unmanaged_<uuid>.json` for detached ⚡ launches) with `0o600` permissions.
2. Normalizes Windows backslashes to forward slashes (`C:/path/to/flags/handshake_...`) so MPV/Lua `--script-opts-append` parsing does not strip escape characters.
3. Launches MPV with separate `--script-opts-append=mpv_organizer-handshake=<normalized_path>` and `--script-opts-append=on_completion-flag_dir=<dir>` flags (one per option so commas in user paths never break parsing).
4. Lua scripts read and parse the file synchronously on startup via `mp.utils.parse_json()`.

### Handshake JSON Schema
```json
{
  "folder_id": "Anime",
  "project_root": "/path/to/project",
  "flag_dir": "/path/to/data/flags",
  "python_executable": "/path/to/python",
  "playlist_start_index": 0,
  "is_youtube": false,
  "use_ytdl_mpv": false,
  "title": "Episode 1",
  "id": "item_123",
  "original_url": "https://example.com/watch",
  "headers": { "Referer": "https://kwik.cx/", "Origin": "https://kwik.cx" },
  "cookies_browser": "chrome",
  "lua_options": { "...": "constructed by services.construct_lua_options" },
  "is_unmanaged": false
}
```
*(Top-level `"headers"` and `"cookies_browser"` are populated directly from sanitized `lua_opts`.)*

---

## 2. Extracted Session IPC, Health & Tracking Modules

| Module | Functions | Responsibility |
| :--- | :--- | :--- |
| **`utils/session_ipc_ops.py`** | `generate_m3u_content`, `sync_playlist_from_mpv`, `perform_cookie_fallback`, `append_batch_internal`, `remove_item`, `reorder_playlist`, `clear_live_playlist`, `hot_swap_item` | Live playlist mutations over JSON-IPC, M3U generation (`batch_*.m3u` `0o600`, skipping unsafe URLs, `#mpv_organizer_id=<id>` fragments), cookie-extraction fallback on `ytdl_error_detected`, abort-on-timeout reordering, and lock-free-sleep track hot-swapping. |
| **`utils/session_health.py`** | `finalize_session_exit`, `start_health_watcher`, `persist_session_atomic`, `trim_oversized_reply`, `restore_session` | Single idempotent exit finalizer (preserving tracker `stats`, reading completion flag code `99`, emitting `mpv_exited` once per `session_generation`), 500ms IPC `pid` health polling, `0o600` atomic `session.json` persistence, 800 KB outbound preview/log trimming, and ad-hoc-safe session restoration. |
| **`utils/tracker_watch_sync.py`** | `check_mark_watched`, `MAX_MARK_WATCHED_ATTEMPTS` | Extracted YouTube cookie lazy-extraction and mark-watched orchestrator running strictly on background daemon workers (never blocking `PlaylistTracker` IPC), capped at 2 attempts with exponential backoff and backed by `utils/url_analyzer.py:_COOKIES_NEGATIVE_CACHE_TTL` (60s). |
| **`utils/ipc_utils.py`** | `IPCSocketManager`, `get_ipc_path`, `is_pid_running`, `is_process_alive`, `verify_mpv_process` | Persistent Unix domain socket (`mpv-socket-<pid>-<gen>` in `IPC_DIR_LINUX` or `~/.mpv_playlist_organizer_ipc`) and Windows named pipe (`\\.\pipe\mpv-playlist-organizer-ipc-<pid>-<gen>`, reading `PeekNamedPipe` `bytes_avail` chunks via `os.read`), `close(sweep_stale=False)` probing, and exact `ipc_path` PID identity verification. |

---

## 3. Custom MPV Lua Scripts (`mpv_scripts/`)

### `mpv_scripts/adaptive_headers.lua` (Header Isolation & Source Swapping)
Manages transitions between heterogeneous streaming sources within the same MPV playlist:
1. **Early Hook Priority (`priority -100`):** Registered via `mp.add_hook("on_load", -100, ...)` so it executes before MPV's built-in `ytdl_hook` (priority `15`).
2. **Per-Item State Reset (Anti-Poisoning):** Resets `user-agent`, `referrer` (`""`), `http-header-fields`, and neutral `ytdl-raw-options` baseline on every track load (stripping Track 1 CLI referrer/cookies from `initial_*`) so YouTube/Kwik flags never leak across tracks.
3. **Native `user-data/*` & Index Hygiene:** Reads `user-data/id` and `user-data/is-unmanaged` via `mp.get_property_native(...)` (avoiding JSON-quoting mismatches), restricts `unmanaged_fallback_opts` to `playlist_pos == 0`, and updates/clears `indexed_options` on `remove_item` and `clear_live_playlist`.
4. **Source Routing & Cache Application:**
   - Gates `bypass_active` (`all-none-yt` / `animepahe`) on `not opts.use_ytdl_mpv` so extractor-backed non-YouTube pages (`kwik.cx/e/...`, Twitch, Vimeo) retain `ytdl-raw-options`, `cookies-file`, and `ytdl-format`, while applying user cache/buffer settings in both branches.
   - Direct AnimePahe/Kwik vault `.m3u8` streams (`owocdn.top`, `uwucdn.top`): forces `Referer: https://kwik.cx/`, `Origin: https://kwik.cx`, and `ytdl=no` (backed on Python by `services.py:force_sanitize_headers`).
5. **Synchronous Hot-Swap Manifest:** Reads `user-data/hot-swap-options` during `on_load` when the user force-switches tracks from the browser UI.

### `mpv_scripts/python_loader.lua` (Detached Fallback Sync)
Reads `user-data/*` via `mp.get_property_native(...)` (preserving apostrophes in folder names and Windows backslashes in `project_root`), tracks `startup_time` + `has_received_heartbeat` (3s startup attach grace), and launches `utils/fallback_sync.py` after `> 12s` without a tracker heartbeat.

### `mpv_scripts/on_completion.lua` (Natural Completion & Exit Code 99)
1. **Track State Reset & EOF Detection:** Resets `playing_pos`/`playing_id`/`playing_path` on `start-file` and listens for `end-file` events where `event.reason == "eof"`.
2. **Completion Flag File:** Writes `mpv_natural_completion_<pid>.flag` inside `flag_dir` (`DATA_DIR/flags`, pre-created by Python—never invoking `cmd /c mkdir` on Windows). Python reads this file via `utils/session_services.py:_safe_read_flag_file` (`os.O_RDONLY | os.O_NOFOLLOW`, 256-byte cap).
3. **Exit Code `99`:** When the final playlist item finishes naturally, waits 0.5s for flag flushing and runs `mp.command("quit 99")` so `finalize_session_exit` recognizes natural playlist completion vs. manual close or crash.
