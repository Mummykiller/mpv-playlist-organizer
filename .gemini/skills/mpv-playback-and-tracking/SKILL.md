---
name: mpv-playback-and-tracking
description: >-
  Governs MPV player launch modes, JSON-IPC sockets/pipes, handshake files, Lua hooks,
  monotonic playback progress math, session health state machine, detached fallback sync,
  and async queue enrichment. Load whenever modifying `mpv_session.py`, `playlist_tracker.py`,
  `utils/tracker_watch_sync.py`, `utils/smart_resume.py`, `utils/session_ipc_ops.py`, `utils/session_health.py`,
  `utils/session_services.py`, `utils/ipc_utils.py`, `utils/mpv_command_builder.py`,
  `utils/m3u_server.py`, `utils/fallback_sync.py`, `background/playback_storage_sync.js`,
  `utils/PlaybackStateManager.js`, or `mpv_scripts/*.lua`.
---

# MPV Playback, IPC & Tracking Architecture

> [!IMPORTANT]
> For handshake JSON schemas, `session_ipc_ops.py` / `session_health.py` method tables, and Lua hook details (`adaptive_headers.lua`, `on_completion.lua`), see [references/IPC_AND_LUA_HOOKS.md](references/IPC_AND_LUA_HOOKS.md).

---

## 1. Playback Launch Modes (`mpv_session.py`, `utils/handlers/playback_handler.py`)
1. **Mode A — Extractor-Backed Streams (YouTube, Portals, Kwik Landing Pages):** `use_ytdl_mpv=True`. Passes `--cookies-from-browser <browser>` directly to MPV for single videos; uses `utils/url_analyzer.py:VolatileCookieManager` (`0700` per-PID `/dev/shm` dir + SQLite shadow copy) only when Python-side expansion or cookie fallback is required. Always run subprocesses with `utils/security.py:get_scrubbed_env()`.
2. **Mode B — Direct Streams & Local M3U Server (HLS `.m3u8`, Direct Media):** `use_ytdl_mpv=False` with headers enforced by `services.py:force_sanitize_headers` and `mpv_scripts/adaptive_headers.lua`. Managed multi-item sessions launch item #1 directly and append batches via `EnrichmentService` (`batch_*.m3u`, `0o600`); `utils/m3u_server.py:M3UServer` (`playlist_server.py`, `server_<pid>.m3u`, `127.0.0.1:0`, `MPV_PLAYLIST_TOKEN`) is started only when `enriched_items_list` is `None`.
3. **Mode C — Unmanaged / Detached Launch (`play_new_instance` / ⚡):** Spawns an independent MPV process (`PlaybackHandler._launch_unmanaged_mpv`) without binding the primary IPC socket, using `handshake_unmanaged_<uuid>.json` (cleaned up on spawn error or after 10s). Multi-item/long unmanaged launches write a temporary `0o600` `unmanaged_<hex>.m3u` playlist file instead of exceeding OS CLI limits.

---

## 2. IPC Socket & Handshake Lifecycle (`utils/ipc_utils.py`, `services.py`)
- **IPC Path & Permissions (`ipc_utils.get_ipc_path`):**
  - Linux/macOS: `XDG_RUNTIME_DIR/mpv_playlist_organizer_ipc/mpv-socket-<pid>-<gen>` (fallback `~/.mpv_playlist_organizer_ipc/`) with dir `0700`, socket `0600`.
  - Windows: `\\.\pipe\mpv-playlist-organizer-ipc-<pid>-<gen>` (monotonic generation prevents teardown collisions across back-to-back sessions).
- **Handshake File (`services.create_handshake_file`):** Writes initial metadata (`python_executable`, sanitized top-level `headers`/`cookies_browser`, `lua_options`) to `DATA_DIR/flags/handshake_<uuid>.json` (`0o600`, forward-slash normalized on Windows) and passes separate `--script-opts-append=mpv_organizer-handshake=<path>` and `--script-opts-append=on_completion-flag_dir=<dir>` flags via `MpvCommandBuilder` so commas in directory paths never break MPV option parsing.
- **Unified Exit Finalization (`utils/session_health.py:finalize_session_exit`, `mpv_scripts/on_completion.lua`):** `on_completion.lua` writes `mpv_natural_completion_<pid>.flag` in `DATA_DIR/flags` and exits with code `99` (`quit 99`) when the final item reaches EOF. `finalize_session_exit` (invoked by `start_health_watcher`, `LauncherService._start_exit_watcher`, and `start_restored_process_watcher`, guarded by `sync_lock` + `dispatched_exit_generations`) reads `_safe_read_flag_file(pid)` (`os.O_RDONLY | os.O_NOFOLLOW`, 256-byte cap), preserves tracker `stats`, clears the session once, and dispatches `action: "mpv_exited"` exactly once per `session_generation`.

---

## 3. Progress Math, Health Machine & Fallback Sync
- **Monotonic Forward Math & Smart Resume (`playlist_tracker.py`, `utils/smart_resume.py`):** Accumulate `current_session_duration` and per-item `item_watched_time` **only** when `0 < delta < 2.0`. Never accumulate seeks/rewinds (`abs(delta)`). Reset `_last_resume_save_bucket = None` on track transitions. Keep `completed_this_session` (EOF only via `end-file` `reason == "eof"` and `item_natural_completion*`; manual skips before EOF never auto-complete regardless of percentage) separate from `watched_this_session` (30s watch-sync), so `smart_resume.evaluate_track_transition` always preserves `resume_time` on skips, promotes `new_id` immediately only after EOF on a forward transition, and `played_ids` emitted on shutdown contains only EOF-completed items. Likewise, `background/handlers/playback.js` (`getDirectionalFinishedIds`, `handleMpvQuitting`, `handleMpvExited`) treats only EOF-completed items and explicitly `markedAsWatched` items as finished—never items merely flagged `watched` via the 30s threshold. `smart_resume.resolve_smart_resume_index` uses canonical case-insensitive `index.json` lookup and falls back to the first unwatched item if `last_played_id` is missing.
- **2-Second Staged `lastPlayedId` Commit & Off-Thread Watch Sync (`utils/tracker_watch_sync.py`):** Commit `pending_last_played_id` to disk only after `current_session_duration >= 2`. Watch threshold triggers at `>= 30s`; `tracker_watch_sync.check_mark_watched` runs lazy `url_analyzer.get_cookies_file` extraction and YouTube mark-watched strictly on a background daemon thread (never blocking the IPC loop), capping retries at `MAX_MARK_WATCHED_ATTEMPTS = 2` with exponential backoff and backed by a 60s per-browser negative cache (`_COOKIES_NEGATIVE_CACHE_TTL`). `update_item_watch_status` passes `notify_ui=False` to suppress echo events.
- **Dual-Tier Disk Throttling:** Update in-memory resume position every 5s of media time (`int(current_time) % 5 == 0`), throttle physical disk commits to 10s (`commit_interval`), and flush trailing JS resume updates on `mpv_quitting`, `mpv_exited`, and pause (`background/playback_storage_sync.js:flushPendingResumeUpdates`).
- **Late EOF Attribution:** If `end-file` (`reason == "eof"`) arrives when `current_session_duration < 1.0`, attribute it to `previous_id` rather than `current_id`.
- **Health Watcher (`utils/session_health.py:start_health_watcher`):** Polls `pid` over IPC every 500ms (`0.3s` timeout), guarded by `session_generation` (`current_gen != gen`). Transitions `OK` → (1–2 timeouts) `STALE` → (3rd timeout) `DEAD`, dispatching `action: "playback_health_changed"`. While `DEAD`, checks `not ipc_utils.is_pid_running(pid) or not ipc_utils.verify_mpv_process(pid, ipc_path=ipc_path)` every 1.0s, calling `finalize_session_exit` once the PID is gone, zombied, or reused (or recovering to `OK` if IPC resumes after wake).
- **Detached Fallback Sync (`mpv_scripts/python_loader.lua`, `utils/fallback_sync.py`):** Reads `user-data/*` via `mp.get_property_native(...)` (preserving apostrophes and Windows backslashes), tracks `startup_time` + `has_received_heartbeat` (3s attach grace on managed startup), and spawns detached `fallback_sync.py` (with its own `FileLock`) only after **> 12 seconds** without `tracker_heartbeat`.
- **Async Queue Enrichment (`utils/session_services.py`):** `LauncherService` plays the target item immediately; `EnrichmentService` enriches remaining items in `batch_size = 5` using its bounded `EnrichmentService.executor` (`ThreadPoolExecutor`).

---

## 4. Audit Guardrails
1. **Stale-socket detection (`IPCSocketManager._is_socket_stale`):** Only `ECONNREFUSED` / `ENOENT` indicates a stale socket. A timeout means MPV is *busy*, never dead—never unlink on timeout. `cleanup_stale_sockets` scans only `IPC_DIR_LINUX`, never `/tmp`; probe closes pass `sweep_stale=False`.
2. **Verify PID before signaling (`ipc_utils.verify_mpv_process`):** Confirm PID ownership via IPC `pid` probe, exact `ipc_path` match in `/proc/<pid>/cmdline`, `psutil`, Windows `QueryFullProcessImageNameW`, or `ps` before signaling.
3. **Restore cleanup & ad-hoc support (`session_health.restore_session`):** Probe IPC and read `file_io` shards before acquiring `sync_lock`. Support ad-hoc/missing-folder sessions (`play_m3u`) without raising `RuntimeError`; on persistent IPC failure, reset in-memory fields while preserving `session.json` if `verify_mpv_process` confirms MPV is alive.
4. **Shrink `sync_lock` & guard `launch_cancelled`:** Never hold `sync_lock` across `self.clear()`, slow disk reads, sleeps (`hot_swap_item`), or multi-step IPC loops (`reorder_playlist` aborts on first IPC timeout). Reset `launch_cancelled = False` inside `MpvSessionManager.start()` under `sync_lock` only when `not self._is_launching`, and terminate `session.process` in `LauncherService.close()` if `_is_launching` is `True`.
5. **Re-index Lua metadata after moves/removals:** Re-send `script-message set_url_options` after playlist moves; `adaptive_headers.lua` updates/clears `indexed_options` on `remove_item` and `clear_live_playlist`.
6. **Prevent global property leakage & Lua quoting bugs:** `adaptive_headers.lua` (`on_load` priority `-100`) resets `user-agent`, `referrer` (`""`), `http-header-fields`, and neutral `ytdl-raw-options` per track, reads `user-data/id` & `user-data/is-unmanaged` via `mp.get_property_native`, scopes `unmanaged_fallback_opts` to `playlist_pos == 0`, and gates `bypass_active` on `not opts.use_ytdl_mpv`. `on_completion.lua` resets track state on `start-file` and never invokes `cmd /c mkdir` on Windows. `LauncherService._sync_initial_state` clears `user-data/hot-swap-options` after initial load.
