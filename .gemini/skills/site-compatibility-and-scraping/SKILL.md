---
name: site-compatibility-and-scraping
description: >-
  Governs per-source header isolation (`mpv_scripts/adaptive_headers.lua`), browser SQLite cookie
  shadow copying (`VolatileCookieManager`), direct-vs-extractor stream routing, domain-sharded
  metadata caching, URL normalization, and in-page scraping/M3U8 scanning. Load whenever modifying
  `utils/url_analyzer.py`, `services.py` (`force_sanitize_headers`, `construct_lua_options`),
  `utils/native_link/metadata_cache.py`, `utils/PageScraper.js`, `background/handlers/m3u8_scanner.js`,
  `mpv_scripts/adaptive_headers.lua`, or debugging 403/cookie-lock/scraping issues.
---

# Site Compatibility, Source Swapping & Scraping

## 1. Source Swapping & Header Isolation (`mpv_scripts/adaptive_headers.lua`, `services.py`)
Compatibility rules are applied dynamically per source/CDN (there is no `Site_Compatibility.json`):
- **Global Property Leakage Trap:** MPV global properties persist across playlist items. If YouTube cookies/headers or Track 1's `--referrer` leak into an AnimePahe/Kwik stream, CDNs return `403 Forbidden`.
- **Hook Priority `-100`:** `adaptive_headers.lua` registers `mp.add_hook("on_load", -100, ...)` so it runs before MPV's built-in `ytdl-hook` (priority `15`).
- **Master Reset & Native Property Lookup:** On every file load, reset `user-agent`, `referrer` (`""`), `http-header-fields`, and neutral `ytdl-raw-options` baseline before applying per-source rules (`ytdl=yes` for YouTube; `ytdl=no` + `Referer: https://kwik.cx/` for `owocdn.top`/`uwucdn.top`/`kwik.cx`). Read `user-data/id` and `user-data/is-unmanaged` via `mp.get_property_native(...)` and gate `bypass_active` on `not opts.use_ytdl_mpv` so extractor-backed non-YouTube pages (`kwik.cx/e/...`, Twitch, Vimeo) retain `ytdl-raw-options`/`cookies-file`.
- **Hot-Swap Manifest:** Force-plays from the browser set `user-data/hot-swap-options` so Lua reads options synchronously during `on_load` without async IPC races.
- **Server-Side Header Enforcement (`services.py:force_sanitize_headers`):** Copies `headers`, deletes case-insensitive existing `referer`/`origin` keys, and forces `Referer: https://kwik.cx/` and `Origin: https://kwik.cx` whenever `urlparse(url).hostname` matches `.owocdn.top`, `.uwucdn.top`, or `kwik.cx`. Direct streams (`.m3u8`, `.mp4`, `.mkv`) bypass `yt-dlp` (`use_ytdl_mpv=False`); portal pages (YouTube, Twitch) use `use_ytdl_mpv=True`.

---

## 2. SQLite Cookie Shadow Copying & Negative Caching (`utils/url_analyzer.py`, `utils/tracker_watch_sync.py`)
Active Chromium browsers lock their `Cookies` / `Network/Cookies` SQLite DB, breaking `yt-dlp --cookies-from-browser`:
- `VolatileCookieManager.extract_with_shadow_copy` discovers candidate profiles (system, Flatpak `~/.var/app/`, Snap, `Default`/`Profile *`), creates a `0700` per-PID temp dir in `/dev/shm`, copies the locked DB via `shutil.copy2`, runs `yt-dlp --cookies-from-browser <browser>:<shadow_profile_dir> --cookies <volatile_output> --skip-download -- <url>` with `get_scrubbed_env()`, and always purges the shadow profile in a `finally` block.
- `_COOKIES_CACHE` (`_COOKIES_CACHE_LOCK`) keeps a 60-second per-browser negative-result cache (`_COOKIES_NEGATIVE_CACHE_TTL`) so missing/unauthenticated browsers never trigger repeated `yt-dlp` subprocess storms; `utils/tracker_watch_sync.py:check_mark_watched` runs lazy extraction strictly on a background daemon thread with a 2-attempt cap.
- `run_bypass_logic` uses yt-dlp's native `+` delimiter (`youtube:player_client=android+ios`), validates expanded YouTube playlist URLs with `is_safe_web_url`, and short-circuits non-`http(s)://` allowed schemes before `yt-dlp --get-url`.

---

## 3. URL Normalization, Playlist Detection & Metadata Cache
- **Strict Host Validation (`utils/commUtils.module.js:isYouTubeUrl`, `utils/url_analyzer.py:YOUTUBE_RE`):** Always validate `http:`/`https:` scheme and exact `youtube.com` / `*.youtube.com` / `youtu.be` hosts—never loose `.includes()` (also enforced in `utils/PageScraper.js` and `utils/janitor.js`).
- **Tracking Param Stripping (`normalize_url`, `normalizeYouTubeUrl`):** Strip `t`, `index`, `start`, `ab_channel`, `attr_tag`, `si`, `feature`, `pp` while preserving `v` and `list`.
- **Dedicated Playlist Detection (`utils/url_analyzer.py:is_youtube_playlist_url`):** Returns `True` **only** for `/playlist` with non-empty `list`—never `/watch?v=...&list=...`. `MpvCommandBuilder.build` uses this to pass `no-playlist=` for single videos and uses `line.rsplit('|', 1)` when parsing playlist expansion output so titles containing `|` do not corrupt URLs.
- **Safe oEmbed (`utils/playlistManager.js:buildYouTubeOEmbedUrl`):** Validates video IDs against `/^[a-zA-Z0-9_-]{1,64}$/`.
- **Metadata Cache (`utils/native_link/metadata_cache.py:MetadataCache`):** Per-domain files in `DATA_DIR/metadata_cache/<domain>.json` (per-shard `FileLock`, no coarse instance lock), synced to `chrome.storage.local` (`mpv_meta_cache_<domain>`). Skips caching externally resolved ephemeral stream URLs (`resolved_url != url and not use_ytdl_mpv`) and validates shard names + `os.path.exists` before locking.

---

## 4. In-Page Scraping & M3U8 Scanner
- **`utils/PageScraper.js` & `utils/ControllerView.js`:** `ControllerView.getEffectiveAddUrl()` and `ui_state.js:handleReportPageUrl` normalize YouTube `/watch`, `/shorts/`, `/live/` URLs via `normalizeYouTubeUrl` so `.url-in-playlist` matches regardless of tracking query params. `PageScraper.scrapePageDetails` uses modern YouTube watch & Shorts selectors (`ytd-watch-metadata h1 yt-formatted-string`, `ytd-reel-player-header-renderer`), omits `meta[property="og:site_name"]` from `channelSelectors`, and avoids stale `og:title` after SPA navigations. Right-click capture supports both classic (`ytd-*-renderer`) and modern (`yt-lockup-view-model`) YouTube DOM selectors.
- **`background/handlers/m3u8_scanner.js` & `content.js`:** Validates target URLs with `isSafeWebUrl`, resolves `promiseInfo` before the 2000ms `lastDetectedUrls` duplicate-broadcast check, persists active scanner windows in `chrome.storage.session` with `chrome.alarms` cleanup (`scanner-window-cleanup-<tabId>`), and isolates `mpv_playlist_scanner=true` tabs in `content.js` (skipping `_loadStyles()`/`PlaybackStateManager` and responding only to `ping` & `scrape_and_get_details`).
