/**
 * Shared MAIN-world core state, constants, DOM utilities, settings predicates,
 * and bridge helper for Shinku YouTube Tools.
 * Loaded first before all feature modules and yt_content.js.
 */
(function () {
  "use strict";

  const EXCLUDED_YT_HOSTS = new Set([
    "music.youtube.com",
    "studio.youtube.com",
    "accounts.youtube.com",
    "tv.youtube.com"
  ]);
  if (EXCLUDED_YT_HOSTS.has(String(window.location.hostname || "").toLowerCase())) {
    return;
  }

  if (typeof window.__shinkuYtContentTeardown === "function") {
    try {
      window.__shinkuYtContentTeardown();
    } catch (_err) {
      console.debug("[Shinku YT] Previous instance teardown skipped:", _err?.message || _err);
    }
  }

  const TARGET_ORIGIN = window.location.origin;
  const THUMBNAIL_SELECTOR =
    "ytd-thumbnail, yt-thumbnail-view-model, yt-collection-thumbnail-view-model, ytd-playlist-thumbnail";
  const CARD_SELECTOR =
    "ytd-rich-item-renderer, ytd-rich-grid-media, ytd-video-renderer, ytd-grid-video-renderer, ytd-compact-video-renderer, yt-lockup-view-model, .ytp-modern-videowall-still, .ytp-videowall-still";
  const META_CARD_SELECTOR = `${CARD_SELECTOR}, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-reel-item-renderer, ytd-playlist-video-renderer`;

  const constants = {
    TARGET_ORIGIN,
    PROGRESS_CONTAINER_ID: "staticProgress-bar-container",
    PROGRESS_FILL_ID: "staticProgress-bar-fill",
    ON_PLAYER_STATUS_ID: "shinku-on-player-status",
    PLUS_BUTTON_ID: "Shinku-plus-button",
    SHADOW_RESUME_TOAST_ID: "shinku-shadow-resume-toast",
    ENDSCREEN_STYLE_ID: "shinku-hide-endscreens-style",
    DISTRACTION_STYLE_ID: "shinku-distraction-style",
    PLAYER_COMFORT_STYLE_ID: "shinku-player-comfort-style",
    STICKY_PLAYER_STYLE_ID: "shinku-sticky-player-style",
    THUMBNAIL_STYLE_ID: "shinku-thumbnail-style",
    CINEMA_BACKDROP_ID: "shinku-cinema-backdrop",
    SCREENSHOT_BUTTON_ID: "shinku-screenshot-button",
    LOOP_BUTTON_ID: "shinku-loop-button",
    HOVER_SHIELD_CLASS: "shinku-hover-shield",
    HOVER_GUARD_STYLE_ID: "shinku-hover-guard-style",
    HOVER_GUARD_LOCKED_CLASS: "shinku-hover-guard-locked",
    THUMB_BOOKMARK_BTN_CLASS: "shinku-thumb-bookmark-btn",
    SHADOW_THUMB_BAR_CLASS: "shinku-shadow-thumb-bar",
    SHADOW_THUMB_FILL_CLASS: "shinku-shadow-thumb-fill",
    SHADOW_DONE_BADGE_CLASS: "shinku-shadow-done-badge",
    PEEK_HIDDEN_CLASS: "shinku-peek-hidden",
    PEEK_BADGE_CLASS: "shinku-peek-reason-badge",
    PEEK_STYLE_ID: "shinku-peek-hidden-style",
    CHANNEL_EXEMPT_BTN_ID: "shinku-channel-filter-proof-btn",
    CHANNEL_EXEMPT_BTN_CLASS: "shinku-channel-filter-proof-btn",
    THUMBNAIL_SELECTOR,
    CARD_SELECTOR,
    META_CARD_SELECTOR,
    CHANNEL_FORBIDDEN_KEYS: new Set(["__proto__", "constructor", "prototype"]),
    TRACKER_INTERVAL_MS: 15000,
    SHADOW_TRACKER_INTERVAL_MS: 10000,
    SHADOW_MIN_RECORD_SECONDS: 15,
    SHADOW_MAX_START_SECONDS: 10,
    SHADOW_DEFAULT_COMPLETE_PERCENT: 95,
    SHADOW_DEFAULT_COMPLETE_REMAINING_SECONDS: 20,
    SHADOW_DEFAULT_COMPLETED_RETENTION_DAYS: 3
  };

  function extractVideoId(urlStr) {
    try {
      const url = new URL(urlStr || window.location.href);
      if (url.pathname === "/watch") {
        return url.searchParams.get("v") || null;
      }
      if (url.pathname.startsWith("/shorts/")) {
        return url.pathname.split("/")[2] || null;
      }
      if (url.pathname.startsWith("/live/")) {
        return url.pathname.split("/")[2] || null;
      }
      if (url.pathname.startsWith("/embed/")) {
        return url.pathname.split("/")[2] || null;
      }
      return null;
    } catch (_err) {
      return null;
    }
  }

  const state = {
    toolsEnabled: true,
    bridgeConnected: false,
    bridgePort: null,
    userSetting: null,
    userSettingSig: "",
    shinkuLibrary: {},
    shinkuShadowResume: {},
    shadowResumeLoaded: false,
    channelFilterRules: {},
    channelRulesIndex: null,
    pageID: extractVideoId(window.location.href),
    peekHidden: false,
    fastResumeAppliedForId: null
  };

  function isWatchPage() {
    const path = window.location.pathname;
    return (path === "/watch" || path.startsWith("/live/")) && Boolean(state.pageID);
  }

  function isShadowWatchPage() {
    return window.location.pathname === "/watch" && Boolean(state.pageID);
  }

  function isChannelHeaderPage() {
    const p = window.location.pathname || "";
    return /^\/(@[A-Za-z0-9._-]+|channel\/UC[A-Za-z0-9_-]{10,40})(\/|$)/.test(p);
  }

  function getPlayer() {
    return document.getElementById("movie_player");
  }

  function getVideo() {
    return (
      document.querySelector("#movie_player video.html5-main-video") ||
      document.querySelector("video.html5-main-video")
    );
  }

  function isAdPlaying() {
    const p = getPlayer();
    return Boolean(
      p && (p.classList.contains("ad-showing") || p.classList.contains("ad-interrupting"))
    );
  }

  function isPlayerVideoMismatch(player, requireVideoId = false) {
    if (!player || typeof player.getVideoData !== "function") {
      return false;
    }
    const vd = player.getVideoData();
    const playerVideoId =
      vd && typeof vd.video_id === "string" && vd.video_id ? vd.video_id : null;
    if (!playerVideoId) {
      return Boolean(requireVideoId);
    }
    return Boolean(state.pageID && playerVideoId !== state.pageID);
  }

  function seekToTimestamp(targetSeconds) {
    const player = getPlayer();
    const video = getVideo();
    if (player && typeof player.seekTo === "function") {
      player.seekTo(targetSeconds, true);
    } else if (video) {
      video.currentTime = targetSeconds;
    }
  }

  function getVideoTitle() {
    const titleEl =
      document.querySelector("h1.ytd-watch-metadata yt-formatted-string") ||
      document.querySelector("ytd-watch-metadata h1 yt-formatted-string");
    if (titleEl && titleEl.textContent) {
      return titleEl.textContent.trim();
    }
    return document.title.replace(/ - YouTube$/, "").trim() || state.pageID || "YouTube Video";
  }

  function getChannelName() {
    const channelEl =
      document.querySelector("ytd-watch-metadata #channel-name a") ||
      document.querySelector("#owner #channel-name a");
    return channelEl && channelEl.textContent ? channelEl.textContent.trim() : "";
  }

  function isVideoSaved(id) {
    return Boolean(
      id && state.shinkuLibrary && Object.prototype.hasOwnProperty.call(state.shinkuLibrary, id)
    );
  }

  function isYouTubeHost(hostname) {
    const host = String(hostname || "").toLowerCase();
    return (
      host === "youtube.com" ||
      host === "www.youtube.com" ||
      host === "m.youtube.com" ||
      host === "youtu.be"
    );
  }

  function parseFiniteNumber(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : Number.NaN;
    if (typeof raw === "string" && raw.trim() !== "") {
      const n = Number(raw);
      return Number.isFinite(n) ? n : Number.NaN;
    }
    return Number.NaN;
  }

  function formatTime(totalSeconds) {
    if (!Number.isFinite(totalSeconds) || totalSeconds < 0) {
      return "00:00";
    }
    const secs = Math.floor(totalSeconds);
    const hours = Math.floor(secs / 3600);
    const minutes = Math.floor((secs % 3600) / 60);
    const remSecs = secs % 60;
    const mm = String(minutes).padStart(2, "0");
    const ss = String(remSecs).padStart(2, "0");
    return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function formatShadowTimestamp(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function upsertStyleTag(id, cssText) {
    const existing = document.getElementById(id);
    if (!cssText) {
      if (existing) existing.remove();
      return;
    }
    if (existing) {
      if (existing.textContent !== cssText) existing.textContent = cssText;
      return;
    }
    const target = document.head || document.documentElement;
    if (target) {
      const style = document.createElement("style");
      style.id = id;
      style.textContent = cssText;
      target.appendChild(style);
    }
  }

  function saveInlineStyleProp(el, prop, dataKey) {
    if (!el || !el.dataset || !el.style) return;
    if (!Object.prototype.hasOwnProperty.call(el.dataset, dataKey)) {
      el.dataset[dataKey] = el.style[prop] || "";
    }
  }

  function restoreInlineStyleProp(el, prop, dataKey) {
    if (!el || !el.dataset || !el.style) return;
    if (Object.prototype.hasOwnProperty.call(el.dataset, dataKey)) {
      el.style[prop] = el.dataset[dataKey];
      delete el.dataset[dataKey];
    }
  }

  function ensurePositionedHost(el, dataKey) {
    if (!el || !el.style) return;
    if (typeof window.getComputedStyle === "function") {
      if (window.getComputedStyle(el).position === "static") {
        saveInlineStyleProp(el, "position", dataKey);
        el.style.position = "relative";
      }
    } else if (!el.style.position) {
      saveInlineStyleProp(el, "position", dataKey);
      el.style.position = "relative";
    }
  }

  function normalizeChannelHandle(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    const match = s.match(/@[A-Za-z0-9._-]+/);
    return match ? match[0].toLowerCase() : "";
  }

  function normalizeChannelId(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    const match = s.match(/UC[A-Za-z0-9_-]{10,40}/);
    return match ? match[0].toLowerCase() : "";
  }

  function normalizeChannelName(raw) {
    return String(raw || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function extractThumbnailVideoId(container) {
    const link =
      container.closest('a[href*="/watch"], a[href*="/shorts/"], a[href*="/live/"]') ||
      container.querySelector('a[href*="/watch"], a[href*="/shorts/"], a[href*="/live/"]') ||
      container
        .closest(CARD_SELECTOR)
        ?.querySelector('a[href*="/watch"], a[href*="/shorts/"], a[href*="/live/"]') ||
      container.closest("a[href]") ||
      container.querySelector("a[href]");
    const href = link?.getAttribute("href") || "";
    if (!href) return null;
    try {
      return extractVideoId(new URL(href, window.location.origin).href);
    } catch (_err) {
      return null;
    }
  }

  // Settings getters & master predicates
  function getPlayerSettings() {
    return state.userSetting?.["video-player-settings"] || {};
  }

  function getFrameSettings() {
    return state.userSetting?.["frame-removal-settings"] || {};
  }

  function getPlaylistSettings() {
    return state.userSetting?.["playlist-manager"] || {};
  }

  function getDistractionSettings() {
    return state.userSetting?.["distraction-settings"] || {};
  }

  function getThumbnailSettings() {
    return state.userSetting?.["thumbnail-title-settings"] || {};
  }

  function getShadowResumeSettings() {
    return state.userSetting?.["shadow-resume-settings"] || {};
  }

  function isPlayerMasterOn() {
    return state.toolsEnabled && Boolean(getPlayerSettings()["video-settings"]);
  }

  function isFrameMasterOn() {
    return state.toolsEnabled && Boolean(getFrameSettings()["frame-removal"]);
  }

  function isPlaylistMasterOn() {
    return state.toolsEnabled && Boolean(getPlaylistSettings()["playlist-manager"]);
  }

  function isDistractionMasterOn() {
    return state.toolsEnabled && Boolean(getDistractionSettings()["distraction-master"]);
  }

  function isThumbnailMasterOn() {
    return state.toolsEnabled && Boolean(getThumbnailSettings()["thumbnail-master"]);
  }

  function isShadowResumeMasterOn() {
    const s = getShadowResumeSettings();
    return state.toolsEnabled && s["shadow-resume-master"] !== false;
  }

  function isHoverGuardOn() {
    return isThumbnailMasterOn() && Boolean(getThumbnailSettings()["hover-preview-guard"]);
  }

  function getHoverGuardDelayMs() {
    const val = getThumbnailSettings()["hover-preview-delay"];
    if (val === undefined || val === null || val === "") {
      return 3000;
    }
    const raw = Number(val);
    const seconds = Number.isFinite(raw) && raw >= 0 ? raw : 3;
    return Math.round(seconds * 1000);
  }

  function isThumbnailBookmarkOn() {
    return isPlaylistMasterOn() && Boolean(getPlaylistSettings()["thumbnail-bookmark-btn"]);
  }

  function isShadowThumbnailOverlaysOn() {
    if (!isShadowResumeMasterOn()) return false;
    const cfg = getShadowResumeSettings();
    return cfg["shadow-resume-thumbnail-overlays"] !== false;
  }

  function getShadowConfig(cfg) {
    const source = cfg || getShadowResumeSettings();
    const parsedMinDur = parseFiniteNumber(source["shadow-resume-min-duration"]);
    const minDuration = Number.isFinite(parsedMinDur) ? Math.max(0, parsedMinDur) : 60;
    const parsedRetention = parseFiniteNumber(source["shadow-resume-retention-days"]);
    const retentionDays = Number.isFinite(parsedRetention)
      ? Math.min(90, Math.max(1, parsedRetention))
      : 7;
    const parsedPct = parseFiniteNumber(source["shadow-resume-complete-percent"]);
    const completePercent = Number.isFinite(parsedPct)
      ? Math.min(100, Math.max(50, parsedPct))
      : constants.SHADOW_DEFAULT_COMPLETE_PERCENT;
    const parsedRem = parseFiniteNumber(source["shadow-resume-complete-remaining-sec"]);
    const completeRemainingSec = Number.isFinite(parsedRem)
      ? Math.min(600, Math.max(0, parsedRem))
      : constants.SHADOW_DEFAULT_COMPLETE_REMAINING_SECONDS;
    const parsedCompletedDays = parseFiniteNumber(source["shadow-resume-completed-retention-days"]);
    const completedRetentionDays = Number.isFinite(parsedCompletedDays)
      ? Math.min(30, Math.max(0, parsedCompletedDays))
      : constants.SHADOW_DEFAULT_COMPLETED_RETENTION_DAYS;
    return {
      minDuration,
      retentionDays,
      completePercent,
      completeRemainingSec,
      completedRetentionDays
    };
  }

  function postToBridge(type, data) {
    try {
      if (state.bridgePort) {
        state.bridgePort.postMessage({ type, data });
      } else {
        window.postMessage({ type, data }, TARGET_ORIGIN);
      }
    } catch (_err) {
      console.debug("[Shinku YT] postToBridge failed:", _err?.message || _err);
    }
  }

  globalThis.SHINKU_YT_DIAG?.attachGlobalHandlers?.();

  const ctx = {
    state,
    constants,
    diag: globalThis.SHINKU_YT_DIAG || null,
    dom: {
      extractVideoId,
      isWatchPage,
      isShadowWatchPage,
      isChannelHeaderPage,
      getPlayer,
      getVideo,
      isAdPlaying,
      isPlayerVideoMismatch,
      seekToTimestamp,
      getVideoTitle,
      getChannelName,
      isVideoSaved,
      isYouTubeHost,
      parseFiniteNumber,
      formatTime,
      formatShadowTimestamp,
      upsertStyleTag,
      saveInlineStyleProp,
      restoreInlineStyleProp,
      ensurePositionedHost,
      normalizeChannelHandle,
      normalizeChannelId,
      normalizeChannelName,
      extractThumbnailVideoId
    },
    settings: {
      getPlayerSettings,
      getFrameSettings,
      getPlaylistSettings,
      getDistractionSettings,
      getThumbnailSettings,
      getShadowResumeSettings,
      isPlayerMasterOn,
      isFrameMasterOn,
      isPlaylistMasterOn,
      isDistractionMasterOn,
      isThumbnailMasterOn,
      isShadowResumeMasterOn,
      isHoverGuardOn,
      getHoverGuardDelayMs,
      isThumbnailBookmarkOn,
      isShadowThumbnailOverlaysOn,
      getShadowConfig
    },
    bridge: {
      postToBridge
    },
    modules: {}
  };

  Object.defineProperty(window, "__SHINKU_YT_INTERNAL", {
    value: ctx,
    writable: true,
    configurable: true,
    enumerable: false
  });
})();
