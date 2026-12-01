---
name: storage-and-state-sync
description: >-
  Governs state persistence, granular bucket storage, file concurrency locking, sharding,
  and settings synchronization drift guards. Load this skill whenever modifying
  `utils/storageManager.js`, `file_io.py`, `utils/file_lock.py`,
  adding or editing settings in either JS or Python, or working on watched item state.
---

# Storage, Persistence & State Synchronization

This skill defines the dual browser/native persistence architecture, cross-process file locking, playlist sharding, settings drift prevention, and watched-state separation.

> [!IMPORTANT]
> For `chrome.storage.local` bucket schemas, `DATA_DIR` file layout, `FileLock` / `_atomic_json_dump` implementation details, and `watched` vs. `marked_as_watched` specifications, see [references/STORAGE_SCHEMA_AND_LOCKING.md](references/STORAGE_SCHEMA_AND_LOCKING.md).

---

## 1. Dual-Layer Storage Architecture

- **Browser Storage (`utils/storageManager.js:StorageManager`):** Authoritative source of truth for the extension UI and playlist membership (item additions/deletions). Partitions data across granular `chrome.storage.local` buckets (`mpv_folder_index`, `mpv_folder_data_<folderId>`, `mpv_settings`, `mpv_meta_cache_<domain>`) and serializes writes through `this.writeQueue` / `this.withLock(...)` (including `StorageManager.runJanitorTasks` when `!fromInit`, so concurrent folder creations/imports are never pruned as orphans). Folder names enforce `MAX_FOLDER_NAME_LENGTH = 128` across storage, folder management, import/export, and popup.
- **Locked Playback Storage Sync (`background/playback_storage_sync.js`):** Extracted from `background/handlers/playback.js`; wraps all playback telemetry/status read-modify-write paths (`handleMpvExited`, `_handlePlayM3ULogic`, `handleUpdateLastPlayed`, `handleUpdateItemResumeTime`, `handlePlaybackStatusChanged`, `handleUpdateItemMarkedAsWatchedInternal`, `handleSessionRestored`) inside `storage.withLock(...)` while keeping external IPC and UI broadcasts outside the lock. Buffers throttled resume writes in `pendingResumeUpdates` with a trailing flush on `mpv_quitting`, `mpv_exited`, and pause (`isPaused === true`).
- **Debounced Native Sync (`background/core_services.js:debouncedSyncToNativeHostFile`):** Persists `mpv_pending_sync_state` in `chrome.storage.local` (surviving browser restarts), tracks per-folder generations in `pendingSyncFolders` until `nativeLink.syncToFile(folderId)` succeeds, schedules `SYNC_ALARM_NAME`, and returns the `syncQueue` promise on immediate sync.
- **Native Disk Storage (`file_io.py`, `utils/file_lock.py:FileLock`):** Local disk backup and IPC state mirror inside `file_io.DATA_DIR` (created `0o700` on POSIX). Uses sharded playlists (`DATA_DIR/playlists/<folderId>.json`), `FileLock` advisory locking, and `_atomic_json_dump` (`.tmp` → `fsync` → validated `.bak` → `os.replace`).
- **Metadata Cache (`utils/native_link/metadata_cache.py:MetadataCache`):** Per-domain JSON shards using per-shard `FileLock(path)` directly (no coarse instance-wide lock). Skips caching externally resolved ephemeral stream URLs (`resolved_url != url and not use_ytdl_mpv`), persists `disable_http_persistent`/`mark_watched`, and validates shard names + checks `os.path.exists` in `get_shard` before locking.
- **Last-Write-Wins Merge (`file_io.py:_merge_playlists`):** Reconciles item-level metadata (`resume_time`, `watched`, `marked_as_watched`, `title`) using coerced `int(last_modified)` millisecond timestamps while respecting browser playlist membership.
- **Settings & YouTube Tools Backup/Restore (`background/handlers/import_export.js`, `utils/handlers/data_handler.py:handle_import_from_file`):** Settings exports bundle `youtubeTools: { enabled, settings, library }` alongside `settings`, and `import_from_file` / `get_metadata_cache` return `preserve_data_keys=True` (`PreservedPayload` + `TranslatedEnvelope`) so folder names, domain overrides, list imports, and YouTube Tools keys are restored without case mutation.

---

## 2. Settings Synchronization Drift Guard (`testing_tools/scripts/test_robustness.py`)

`test_robustness.py:test_settings_synchronization` enforces parity between Python backend defaults and JavaScript default settings:
- Extracts all keys from `file_io.py:get_settings()` (`default_settings`) and `utils/security.py:ALLOWED_SETTINGS_KEYS` (dead Python keys and mutable `os_platform` are removed; runtime OS uses `platform.system()`).
- Extracts all keys from `utils/storageManager.js:_getDefaultData()` (`settings.uiPreferences.global`), converts `camelCase` to `snake_case`, and asserts every key is synchronized across both layers (except explicit UI-only keys declared in `test_robustness.py` / `background/handlers/ui_state.js:UI_ONLY_KEYS`, including `clearOnCompletion` and `clearOnItemFinish`).
- `background/handlers/ui_state.js:handleSetUiPreferences` hydrates native installer-configured keys (`enableUrlAnalysis`, `browserForUrlAnalysis`, `enableYoutubeAnalysis`, `userAgentString`) before syncing `globalPrefs` so cold defaults never overwrite `config.json`.

> [!CAUTION]
> **Rule When Adding a New Setting:**
> Any new backend-synced setting **must** be added simultaneously to:
> 1. `file_io.py:get_settings()` (`default_settings`)
> 2. `utils/security.py:ALLOWED_SETTINGS_KEYS`
> 3. `utils/storageManager.js:_getDefaultData()` (`settings.uiPreferences.global`)

---

## 3. Audit Guardrails

1. **No unlocked read-modify-write:** On Python, wrap index/shard RMW inside `file_io.py:update_shard` (always acquiring `INDEX_FILE` → `shard_path`). On JS, wrap all multi-step storage RMW (including playback telemetry in `background/playback_storage_sync.js` and `StorageManager.runJanitorTasks`) inside `storage.withLock(...)`, keeping IPC/UI broadcasts outside the lock.
2. **OS advisory locks (`utils/file_lock.py:FileLock`):** Always use `FileLock` (`fcntl.flock` on POSIX with `fstat`/`stat` inode verification; `msvcrt.locking` on Windows) rather than raw PID files. `__enter__` releases `thread_lock` on `BaseException`, and Windows `__exit__` does not spin on `PermissionError` unlinking the lockfile.
3. **Never overwrite user config on read failure:** Distinguish a *missing* `config.json` (initialize defaults) from a *corrupt/unreadable* file (keep file on disk, restore from `.bak`, and preserve user data). `get_settings()` caches by `os.path.getmtime(CONFIG_FILE)`.
4. **Guard destructive shard pruning (`file_io.py:save_library_batch`):** Refuse empty `folders_to_save` payloads when `index.json` is non-empty, and move removed shards into `DATA_DIR/playlists/trash/` (`_move_orphan_to_trash`) with a timestamp suffix rather than unlinking them immediately.
5. **Validate before backing up (`_atomic_json_dump`):** Only copy the existing primary file to `.bak` after verifying it parses as non-empty valid JSON.
6. **Restore snapshots on commit failure (`playlist_tracker.py`):** If a periodic disk commit fails, merge the in-flight snapshot back into the in-memory tracking state so resume positions and watched flags are never lost.
7. **Separate `watched` from `marked_as_watched`:** Local viewing completion (`watched`) must never be rolled back if remote `yt-dlp --mark-watched` synchronization (`marked_as_watched`) fails.
