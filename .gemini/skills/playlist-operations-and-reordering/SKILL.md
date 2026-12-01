---
name: playlist-operations-and-reordering
description: >-
  Governs playlist item schema normalization, auto-add stream ingestion, duplicate handling,
  SmartReorder similarity clustering, and drag-and-drop live MPV reordering. Load whenever
  modifying `utils/playlistManager.js`, `utils/item_processor.js`, `utils/item_processor.py`,
  `utils/smart_reorder.py`, `utils/PlaylistUI.js`, `utils/contextMenu.js`, or `background.js` auto-add.
---

# Playlist Operations, Reordering & Ingestion

## 1. Item Schema & Processing (`utils/item_processor.js`, `utils/item_processor.py`)
All playlist items must pass through `processPlaylistItem` (`{ url, title, id, settings, lastModified, currentlyPlaying, watched, resumeTime, markedAsWatched }`):
- **Sanitization & Ingestion SSRF Gate:** Always run `sanitizeString()`, `normalizeYouTubeUrl()`, and `isSafeUrl` (`utils/item_processor.js:processPlaylistItem`) so control-character injection and private/loopback SSRF URLs are rejected at browser ingestion. On Python, `utils/native_link/translator.py:_strip_untrusted_enriched` strips browser-supplied `"enriched"` flags, and `ItemProcessor.enrich_single_item` always validates `is_safe_url` before checking `enriched`.
- **ID Preservation:** Never overwrite an existing `item.id` during title updates or reordering unless `forceNewId: true`. Breaking UUID stability breaks `lastPlayedId` tracking in running sessions.
- **LWW Timestamp:** Always update `lastModified` when mutating items so `file_io.py:_merge_playlists` reconciles changes accurately.
- **Playlist Expansion (`ItemProcessor.enrich_single_item`, `mpv_session.py`):** Dedicated YouTube playlist URLs (`url_analyzer.is_youtube_playlist_url`) expand into multiple items; `MpvSessionManager.start` splices the enriched slice (`_url_items_list[playlist_start_index:playlist_start_index + 1] = start_item_enriched`) so the placeholder is replaced cleanly.
- **Context Menu Canonicalization (`utils/contextMenu.js`, `background.js`):** "Add Playlist to MPV" matches both `/playlist?list=*` and `/watch?*list=*`, canonicalizing `/watch?...&list=<id>` to `https://www.youtube.com/playlist?list=<id>` and validating via `isSafeWebUrl` before calling `playlistManager.handleAddFromContextMenu`.

---

## 2. Auto-Add Ingestion & Duplicate Matrix (`background.js`, `utils/playlistManager.js`)
- **Two-Stage Provisional Add & Title Persistence:** Capture `(title, url, tabId)` snapshot → commit provisional item (`isProvisional: true`) immediately for zero-latency UI feedback → run background DOM scraper locked to `tabId` → surgically update via `handleUpdateItemTitle`, which calls `debouncedSyncToNativeHostFile(outcome.actualFolderId, false)` so upgraded titles persist to disk shards. `MpvController._getPlaylistFingerprint` includes `folderId` and `item.title` so upgraded titles render in refocused tabs; `ControllerActions.refreshPlaylist` uses a monotonic `_refreshSeqId` to discard stale rapid folder-switch renders.
- **5000ms URL Cooldown (`autoAddCooldowns`):** Persisted across service worker restarts to prevent `.m3u8` chunk cycling from flooding playlists.
- **Duplicate Handling (`settings.uiPreferences.global.duplicateUrlBehavior`):**
  - `"ask"`: Prompt via `promptUserConfirmation` on manual adds; silent reject (`return { success: true }`) on auto-add.
  - `"never"`: Reject without modal on both manual and auto-add.
  - `"always"`: Append with a newly generated UUID (`generateItemId()`).

---

## 3. Smart Reorder & Order Persistence (`utils/smart_reorder.py`, `utils/playlistManager.js`)
- **Normalization (`SmartReorder.normalize_title`, `extract_metadata`):**
  1. Strip season tags via `SEASON_REGEX`.
  2. Strip explicit episode tags via `EXPLICIT_EPISODE_REGEX`.
  3. If no explicit tag exists, match `STANDALONE_EPISODE_REGEX` and strip **only the last** standalone number so numbered show titles (`"86 - 05"`, `"Mob Psycho 100 - 05"`) are preserved.
- **Clustering & Sorting:** Group normalized titles via precomputed `norm_title` + `difflib.SequenceMatcher(threshold=0.85)` (`quick_ratio()` pre-check), then sort clusters ascending by `(season, episode)`.
- **Locked Reconciliation (`handleGetSmartReorder`, `handleSetPlaylistOrder`):** `handleGetSmartReorder` awaits `debouncedSyncToNativeHostFile(folderId, true)` before calling `nativeLink.getSmartReorder(folderId)`, then merges the reordered ID sequence inside `storage.withLock` against `freshData` (preserving fresher `title`/`resumeTime`/`watched` fields by `lastModified`, dropping concurrently deleted items, and appending concurrently added items). `handleSetPlaylistOrder` validates `Array.isArray(request.data?.order)`, runs items through `processPlaylist`, and preserves fresher authoritative fields by `lastModified`.

---

## 4. Quick-Action Exclusivity & Live MPV Reorder (`utils/PlaylistUI.js`, `popup/popup_playback.js`)
- **Mutually Exclusive Modes:** Pick Start (`#btn-osc-quick-a` / `isPickStartModeActive`), Live Reorder (`#btn-osc-quick-c` / `isLiveReorderModeActive`), and Selection Mode (`.btn-disconnected-toggle` / `isSelectionModeActive`) are strictly mutually exclusive—activating one **must** deactivate the other two and call `_refreshQuickActionsBar()`. Call `PlaylistUI.resetInteractiveModes()` / `popup_playback.js:resetQuickActionModes()` on folder switches, Smart Reorder, and tab hides.
- **2000ms `reorder_live` Debounce:** Local DOM and Chrome storage update immediately on drop, but live MPV IPC sync (`sendCommandToBackground("reorder_live", folderId, { new_order: itemIds })`) **must** be debounced by 2000ms (`reorderDebounceTimer`) and cancelled via `PlaylistUI.cancelPendingLiveReorder()` whenever Live Reorder turns off, the folder changes, or any add/remove/clear/Smart Reorder runs.
