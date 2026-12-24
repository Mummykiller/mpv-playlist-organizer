---
name: youtube-tools-subextension
description: Architecture, standalone-first workflow, and auto-porting guide for Shinku's YouTube Tools (yt-tools/, yt-tools-standalone/, yt-tools/port_to_main.py, yt-tools/export_standalone.py, background/yt_tools_service.js, popup/popup_youtube.js).
---

# Shinku's YouTube Tools (Sub-Extension)

An isolated, opt-in "extension within the extension" for YouTube playback comfort, anti-distraction filtering, hover-preview protection, and Watch Later bookmarking—kept completely separate from MPV playback/IPC so YouTube can be developed standalone and ported cleanly into the main extension.

## Core Architecture
- **Disabled by default in main extension**: Controlled by `shinkuYtToolsEnabled` (boolean, default `false` in main extension; defaults to `true` on install in standalone `yt-tools-standalone/`). In `yt-tools/yt_bridge.js`, `toolsEnabled` defaults to `false` until `initSettings()` confirms enablement, gating `SHINKU__saveToLibrary`, `SHINKU__requestLibrary`, and `storage.onChanged[LIBRARY_KEY]`.
- **Scoped Dynamic Registration & Tab Icon Sync** (`background/yt_tools_service.js`):
  - Uses `chrome.scripting.registerContentScripts` / `unregisterContentScripts` (`persistAcrossSessions: true`, serialized via `registrationQueue`) without modifying `manifest.json` or reloading the extension.
  - Registers `yt-tools/yt_defaults.js` → `yt_diag.js` → `yt_bridge_data.js` → `yt_bridge_transport.js` → `yt_bridge.js` in `ISOLATED` world, and `yt-tools/yt_diag.js` → `yt_core.js` → `yt_shadow_resume.js` → `yt_player.js` → `yt_feed_filter.js` → `yt_hover_guard.js` → `yt_thumbnails.js` → `yt_subscriptions.js` → `yt_content.js` in `MAIN` world on `YT_TOOLS_MATCHES` (`["https://www.youtube.com/*", "https://m.youtube.com/*", "https://youtube.com/*"]`), with host guards excluding `music`/`studio`/`accounts`/`tv.youtube.com`.
  - Also injects into already-open matching tabs via `injectIntoOpenMatchingTabs()` when enabled or on extension reload.
  - **Dominant Action Icon (`initYtToolsActionIconSync`, `syncTabActionIcon`, `syncAllTabActionIcons`):** When `shinkuYtToolsEnabled` and `playlist-manager["yt-dominant-on-youtube"]` are enabled, switches the browser toolbar icon and title to `YT_ACTION_ICONS` (`"Shinku's YouTube Tools"`) on YouTube tabs and restores `MPV_ACTION_ICONS` (`"MPV Playlist Organizer"`) on non-YouTube tabs (skipped in standalone builds).
- **Centralized Library Queue, Context Menu & Live Save** (`utils/contextMenu.js`, `background.js`, `background/yt_tools_service.js:handleYtLibraryMutation`, `handleSaveYouTubeLinkToLibrary`):
  - All `shinkuLibrary` mutations from `yt_bridge.js`, `popup/popup_youtube.js`, and context-menu saves route through `action: "shinku_yt_library_mutate"` serialized on `libraryWriteQueue` in `background/yt_tools_service.js`, preventing three-way cross-context RMW clobbers.
  - Enforces strict `thumbnail` (`https://i.ytimg.com/` / `https://i9.ytimg.com/`, `<= 256` chars) and `url` (`https://(www.|m.)?youtube.com/` or `https://youtu.be/`, `<= 512` chars) allowlists, validates video IDs via `extractYouTubeVideoId` (`VALID_VIDEO_ID_RE`, blocking `FORBIDDEN_KEYS`), and caps storage at `MAX_LIBRARY_ENTRIES = 1000` (`enforceLibraryEntryCap`).
  - Adds `"Save to Shinku YT Library"` (`shinku-yt-save-library`) on YouTube pages/links when `shinkuYtToolsEnabled` is true. `shinku_yt_save_current_video` awaits a correlated `SHINKU__saveToLibrary` reply from `yt_content.js` (800ms timeout) before reporting `{ success: true, saved: true }`, reliably falling back to YouTube oEmbed (`https://www.youtube.com/oembed`) if torn down or mid-navigation.
- **Player Audio Boost & Feed Observer Hygiene (`yt-tools/yt_content.js`):**
  - `syncVolumeBoost` stores `{ audioCtx, gainNode }` on non-enumerable `video.__shinkuAudioBoost` so OFF→ON re-injection reuses the existing `MediaElementAudioSourceNode` without `InvalidStateError`.
  - `feedObserver` ignores mutations strictly inside `#movie_player` (unless touching endscreen nodes) or `ytd-live-chat-frame`.
- **Settings Backup & Restore Integration** (`background/handlers/import_export.js:handleExportSettings`, `_importSettingsLogic`):
  - Settings backups (`mpv_playlist_organizer_settings`) automatically export and restore `youtubeTools: { enabled, settings, library, channelFilterRules }` (`shinkuYtToolsEnabled`, `shinkuExtensionSettings`, `shinkuLibrary`, `shinkuChannelFilterRules`), with `SUBTREE_PRESERVE_KEYS` in `utils/commUtils.module.js`, `utils/native_link/translator.py`, and `responder.py` preserving hyphenated keys, video IDs, and channel rule keys verbatim.
- **Per-Channel Filter-Proofing & Subscription Sync** (`yt-tools/yt_feed_filter.js:classifyFeedItemReasons`, `syncChannelFilterProofButton`, `yt-tools/yt_subscriptions.js:scrapeSubscribedChannels`, `yt-tools/yt_bridge.js`, `background/yt_tools/channels.js:handleChannelRuleMutation`, `handleSyncYouTubeSubscriptions`, `popup/youtube_channels.js`):
  - `shinkuChannelFilterRules` stores per-channel exemptions (`exemptFilters`: `"all"` or any subset of `live`, `streamed`, `upcoming`, `shorts`, `members`, `watched`, `posts`, `mixes`, `duration`, `keyword`; capped at `MAX_CHANNEL_RULES = 500`), matched on individual feed cards by `channelId` (`UC...`), `@handle`, or display name.
  - One-click **Filter-Proof** button (`#shinku-channel-filter-proof-btn`) is injected on `/watch` (channel/subscribe row) and `/@handle` / `/channel/UC*` headers, toggling `"all"` via serialized `shinku_yt_channel_rule_mutate` (preserving existing granular rules when toggling off) and syncing live with the popup `Channels` tab.
  - Popup-only `shinku_yt_sync_subscriptions` queries an open YouTube tab, triggers `shinku_yt_scrape_subscriptions` → `SHINKU__scrapeSubscriptions` (fetching `/feed/channels` with logged-in credentials + InnerTube continuations, falling back to DOM), sanitizes channel entries (strict `yt3.ggpht.com` / `yt3.googleusercontent.com` HTTPS avatar allowlist, capped at `MAX_SUBSCRIBED_CHANNELS = 2000`), and stores them in `shinkuSubscribedChannels`.
- **Peek Hidden & Duration Feed Filter** (`yt-tools/yt_defaults.js`, `yt-tools/yt_bridge.js`, `yt-tools/yt_content.js:classifyFeedItemReasons`, `syncPeekHiddenStyles`, `extractCardDurationSeconds`, `popup/popup_youtube.js`):
  - **Peek Hidden** (`#yt-peek-hidden-btn`, synced via `shinkuPeekHidden` / `SHINKU__peekHidden`, default OFF) temporarily unhides `[data-shinku-hidden]` cards with a dashed outline, reduced opacity, and XSS-safe reason pill (`Hidden: <reasons>`), restoring normal hiding immediately when turned off.
  - **Min/Max Duration Filter** (`duration-filter-enable`, `min-duration-sec`, `max-duration-sec`) hides non-Short/non-Live feed cards outside the configured `MM:SS` / `HH:MM:SS` bounds and supports per-channel `duration` exemptions.
- **Shadow Resume → MPV Handoff (Main Extension Only)** (`background/shadow_resume_handoff.js:resolveShadowResumeTimestamp`, `applyShadowResumeHandoffToItem`, `utils/nativeLink.js`, `background/handlers/playback.js`):
  - When sending a YouTube `/watch` URL to `mpv` with `resumeTime < 10s` and no explicit `?t=` / `?start=` / `#t=` timestamp, falls back to the active (non-completed, non-expired) `shinkuShadowResume` timestamp while yielding to active `shinkuLibrary` bookmarks. Kept strictly outside `yt-tools-standalone/`.
- **Popup UI & Overarching Settings Categories** (`popup.html`, `popup.css`, `popup.js`, `popup/popup_youtube.js`):
  - Top-level tab bar (`#popup-extension-tabs`): **MPV Organizer** | **YouTube Tools** (with `yt-tools/icons/icon16.png` and `#yt-tools-status-dot`). Persists `popupActiveExtTab` and `popupYtSubview` (`"library" | "channels" | "settings"`) in `chrome.storage.local`.
  - `UIModeManager` in `popup.js` respects `isMpvViewHidden` so async MPV syncs and status-bar logs don't overwrite `#youtube-tools-view`, and `onHideMpvView` cancels active keybinding recording (`optionsManager.stopRecording()`), playlist reorder mode (`cancelReorderMode()`), and quick-action modes (`resetQuickActionModes()`).
  - Library renders `shinkuLibrary` safely using `createElement` + `textContent` (never `innerHTML` with video metadata).
  - Settings render from `SHINKU_YT_UI_SCHEMA` (`yt-tools/yt_defaults.js`) across overarching categories, each with a header master switch that enables/disables all child features plus an independent collapse chevron:
    1. `frame-removal-settings` (`#yt-frame-removal-settings`, master: `frame-removal`)
    2. `distraction-settings` (`#yt-distraction-settings`, master: `distraction-master`)
    3. `video-player-settings` (`#yt-video-player-settings`, master: `video-settings`, with automatic migration from legacy `Video-settings`)
    4. `thumbnail-title-settings` (`#yt-thumbnail-title-settings`, master: `thumbnail-master`)
    5. `playlist-manager` (`#yt-playlist-manager-settings`, master: `playlist-manager`)
    6. `shadow-resume-settings` (`#yt-shadow-resume-settings`, master: `shadow-resume-master`, configurable completion % / remaining-seconds thresholds, completed retention days, and `shadow-resume-thumbnail-overlays` for thumbnail progress bar & `"Done"` badge overlays; In-progress/Completed counts + Clear Completed & Clear Shadow History buttons + collapsed-by-default `Recent Shadow (N)` drawer showing up to 10 active entries with **Open at MM:SS** and **Promote to Library**). Ephemeral shadow entries live in `shinkuShadowResume` (in-progress `{ videoId, title?, time, duration, updatedAt }` with optional sanitized title capped at 120 chars, and completed `{ videoId, time, duration, updatedAt, completed: true, completedAt }`, each bucket TTL-pruned + capped at `MAX_SHADOW_RESUME_ENTRIES = 200` / `MAX_SHADOW_COMPLETED_ENTRIES = 200`, mutated via `shinku_yt_shadow_resume_mutate`, excluded from settings backup/restore); completed entries never auto-resume/toast and re-activate if re-watched past 15s below the completion threshold, and active entries yield to `applyFastResume` when a video is bookmarked in `shinkuLibrary`.

## Standalone-First & Auto-Porting Workflow
YouTube Tools can be developed independently in `yt-tools-standalone/` (loaded directly as an unpacked Chrome extension) and automatically ported into the main MPV Playlist Organizer extension—or exported back out to `yt-tools-standalone/` (and `yt-tools-standalone.zip`):

- **Port Standalone → Main (`python3 -B yt-tools/port_to_main.py [--source DIR] [--dry-run]`):**
  1. Validates `yt-tools/*.js` (`YT_TOOL_FILES`), `popup/popup_youtube.js` + `popup/youtube_*.js` (`POPUP_YT_FILES`), `background/yt_tools/*.js` (`YT_SERVICE_SUBMODULES`), and `background/yt_tools_service.js` in the source directory.
  2. Copies `yt-tools/*.js` into `yt-tools/`, `images/icon{16,32,48,128}.png` (or `icons/icon*.png`) into `yt-tools/icons/`, `popup/popup_youtube.js` + `popup/youtube_*.js` into `popup/`, and `background/yt_tools/*.js` into `background/yt_tools/`.
  3. Maps `const logger = console;` back to `import { logger } from "../utils/SystemLogger.module.js";` when writing `background/yt_tools_service.js`.
  4. Syncs the `<div id="yt-tools-settings-panel" ...>...</div>` group containers from `popup.html` and the `/* BEGIN SHINKU YT TOOLS */` … `/* END SHINKU YT TOOLS */` CSS section from `popup.css` into the main extension.
- **Export Main → Standalone (`python3 -B yt-tools/export_standalone.py [--out DIR] [--zip]`):**
  1. Copies `yt-tools/*.js`, `yt-tools/icons/icon*.png`, `popup/popup_youtube.js` + `popup/youtube_*.js`, and `background/yt_tools/*.js` into `yt-tools-standalone/`.
  2. Adapts `background/yt_tools_service.js` (`logger` → `console`), writes standalone `manifest.json` (`permissions: ["storage", "unlimitedStorage", "scripting", "contextMenus"]` — no `"tabs"`, `host_permissions` scoped to `www`/`m`/`youtube.com`), `background.js` (routing `shinku_yt_library_mutate` without `syncAllTabActionIcons`), `popup.html`, `popup.js`, and extracts the `:root` block and `/* BEGIN SHINKU YT TOOLS */` … `/* END SHINKU YT TOOLS */` CSS block from `popup.css` alongside theme variable aliases hardcoded in `STANDALONE_CSS_BASE` inside `yt-tools/export_standalone.py` (not dynamically read from `shared.css`).

## Key Files
- **Live Sub-Extension (Main Repo)**:
  - `yt-tools/yt_defaults.js`, `yt-tools/yt_diag.js` — Defaults/UI schema and rate-limited MAIN/ISOLATED diagnostic reporter
  - `yt-tools/yt_bridge_data.js`, `yt-tools/yt_bridge_transport.js`, `yt-tools/yt_bridge.js` — `ISOLATED` world sanitizers/normalizers, MessageChannel/RPC/nav transport, and storage/message bridge
  - `yt-tools/yt_core.js`, `yt-tools/yt_shadow_resume.js`, `yt-tools/yt_player.js`, `yt-tools/yt_feed_filter.js`, `yt-tools/yt_hover_guard.js`, `yt-tools/yt_thumbnails.js`, `yt-tools/yt_subscriptions.js`, `yt-tools/yt_content.js` — `MAIN` world core namespace, feature modules, and lifecycle orchestrator
  - `yt-tools/icons/icon{16,32,48,128}.png` — Dedicated YouTube Tools icons
  - `yt-tools/port_to_main.py` — Auto-porter from standalone extension into the main extension
  - `yt-tools/export_standalone.py` — Exporter from main extension to standalone extension + zip
  - `background/yt_tools_service.js` + `background/yt_tools/{common,action_icon,registration,library,channels,shadow_resume,diagnostics}.js` — Dynamic script registration, library/channel/shadow queues, bounded diagnostic aggregator (`shinkuDiagnosticLog`), & context menu save handler
  - `popup/popup_youtube.js` + `popup/diagnostic_log_ui.js` + `popup/youtube_{helpers,library,channels,shadow_resume,settings}.js` — YouTube Tools tab controller (enable toggle, Library, Channels, Settings, Shadow Resume, Diagnostics card)
- **Standalone Build (`yt-tools-standalone/`)**:
  - Self-contained Chrome MV3 extension ready to load unpacked or zip for distribution.
- **Archived Reference (`yt-tools-legacy/`)**:
  - Moved from the standalone `Shinku-yt-fix` extension; **not loaded** by the extension.

## Invariants & Guardrails
1. **Disabled by default in main extension:** `shinkuYtToolsEnabled` must default to `false` in the main extension so YouTube Tools stays opt-in and isolated from MPV playback.
2. **Dynamic registration only:** Never add static `yt-tools/*` entries to the main `manifest.json` `content_scripts`; always manage injection via `chrome.scripting` in `background/yt_tools_service.js`.
3. **XSS-safe library rendering:** Always render `shinkuLibrary` in `popup/popup_youtube.js` using `createElement` + `textContent`; never use `innerHTML` with video titles or metadata.
4. **Keep legacy reference isolated:** `yt-tools-legacy/` is archival documentation only and must never be imported or referenced by runtime code.
5. **Keep standalone logger-free:** `background/yt_tools_service.js` must use `import { logger } from "../utils/SystemLogger.module.js";` in the main repo and `const logger = console;` in `yt-tools-standalone/`.
6. **File-size budget discipline (`testing_tools/file_size_budget.py`):** Respect the 3-tier caps (Production JS/Py: Warn `> 400` / Hard Fail `> 700`; `testing_tools/scripts/`: Warn `> 600` / Hard Fail `> 1,000`; CSS/HTML: Warn `> 500` / Hard Fail `> 1,000`). Never append a new feature to a YouTube Tools module already in the **Warn** band without first extracting a cohesive submodule (and registering it in `yt-tools/port_to_main.py` / `yt-tools/export_standalone.py`), and never raise a ceiling in `testing_tools/file_size_allowlist.json` without explicit user approval.
7. **YouTube DOM Warning Triage:** After any YouTube browser test cycle or DOM-filter change, inspect `shinkuDiagnosticLog` (via Settings → Diagnostics JSON or `inspect_runtime(target="browser_diagnostics")`) for `yt_main` / `yt_bridge` entries. Triage each recurring entry as **Real Bug**, **Brittle DOM Selector / Timing Edge Case** (YouTube SPA/polymer layout drift), or **Benign Environment Noise**, and fix valid issues rather than letting silent warnings pile up.
