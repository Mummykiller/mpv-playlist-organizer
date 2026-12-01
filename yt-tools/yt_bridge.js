/**
 * ISOLATED-world bridge between chrome.storage / chrome.runtime and
 * the MAIN-world YouTube Tools script (yt_content.js).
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

  if (window.__shinkuYtBridgeLoaded) {
    return;
  }
  window.__shinkuYtBridgeLoaded = true;

  const SETTINGS_KEY = "shinkuExtensionSettings";
  const LIBRARY_KEY = "shinkuLibrary";
  const TARGET_ORIGIN = window.location.origin;
  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const VALID_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
  const ALLOWED_THUMBNAIL_HOSTS = new Set(["i.ytimg.com", "i9.ytimg.com"]);
  const ALLOWED_VIDEO_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"]);
  const MAX_THUMBNAIL_URL_LEN = 256;
  const MAX_VIDEO_URL_LEN = 512;
  const SAVE_CURRENT_VIDEO_TIMEOUT_MS = 800;

  function isValidVideoId(id) {
    return typeof id === "string" && VALID_VIDEO_ID_RE.test(id) && !FORBIDDEN_KEYS.has(id);
  }

  function isAllowedThumbnailUrl(value) {
    if (typeof value !== "string" || !value || value.length > MAX_THUMBNAIL_URL_LEN) return false;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "https:") return false;
      if (parsed.username || parsed.password || parsed.port) return false;
      return ALLOWED_THUMBNAIL_HOSTS.has(parsed.hostname.toLowerCase());
    } catch (_err) {
      return false;
    }
  }

  function isAllowedYouTubeUrl(value) {
    if (typeof value !== "string" || !value || value.length > MAX_VIDEO_URL_LEN) return false;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "https:") return false;
      if (parsed.username || parsed.password || parsed.port) return false;
      return ALLOWED_VIDEO_HOSTS.has(parsed.hostname.toLowerCase());
    } catch (_err) {
      return false;
    }
  }

  let cachedSettings = null;
  let lastNavSignature = "";
  let initRetryTimer1 = null;
  let initRetryTimer2 = null;
  let toolsEnabled = false;
  let mainContentAlive = false;
  let libraryWriteQueue = Promise.resolve();
  let saveRequestCounter = 0;
  const pendingSaveCurrentVideoRequests = new Map();

  function clearInitRetries() {
    if (initRetryTimer1 !== null) {
      clearTimeout(initRetryTimer1);
      initRetryTimer1 = null;
    }
    if (initRetryTimer2 !== null) {
      clearTimeout(initRetryTimer2);
      initRetryTimer2 = null;
    }
  }

  function getDefaults() {
    return globalThis.SHINKU_YT_DEFAULTS || {};
  }

  /**
   * Deep-merge saved settings with SHINKU_YT_DEFAULTS so newly added keys
   * are populated without overwriting existing user preferences.
   */
  function mergeSettingsWithDefaults(saved) {
    const defaults = getDefaults();
    const source = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    const merged = {};
    let changed = !saved || typeof saved !== "object" || Array.isArray(saved);

    for (const category of Object.keys(defaults)) {
      if (FORBIDDEN_KEYS.has(category)) continue;
      const defCat = defaults[category];
      const savedCat =
        Object.prototype.hasOwnProperty.call(source, category) &&
        source[category] &&
        typeof source[category] === "object" &&
        !Array.isArray(source[category])
          ? source[category]
          : null;
      if (!savedCat) {
        changed = true;
      }
      merged[category] = {};
      for (const key of Object.keys(defCat)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        if (savedCat && Object.prototype.hasOwnProperty.call(savedCat, key) && savedCat[key] !== undefined) {
          merged[category][key] = savedCat[key];
        } else if (
          key === "video-settings" &&
          savedCat &&
          Object.prototype.hasOwnProperty.call(savedCat, "Video-settings") &&
          savedCat["Video-settings"] !== undefined
        ) {
          merged[category][key] = savedCat["Video-settings"];
          changed = true;
        } else {
          merged[category][key] = defCat[key];
          changed = true;
        }
      }
      // Preserve any extra keys from savedCat (except migrated legacy Video-settings)
      if (savedCat) {
        for (const key of Object.keys(savedCat)) {
          if (FORBIDDEN_KEYS.has(key)) {
            changed = true;
            continue;
          }
          if (category === "video-player-settings" && key === "Video-settings") {
            continue;
          }
          if (!Object.prototype.hasOwnProperty.call(merged[category], key)) {
            merged[category][key] = savedCat[key];
          }
        }
      }
    }

    for (const category of Object.keys(source)) {
      if (FORBIDDEN_KEYS.has(category)) {
        changed = true;
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(merged, category)) {
        const rawCat = source[category];
        if (rawCat && typeof rawCat === "object" && !Array.isArray(rawCat)) {
          const cleanCat = {};
          for (const key of Object.keys(rawCat)) {
            if (FORBIDDEN_KEYS.has(key)) {
              changed = true;
              continue;
            }
            cleanCat[key] = rawCat[key];
          }
          merged[category] = cleanCat;
        } else {
          merged[category] = rawCat;
        }
      }
    }

    return { merged, changed };
  }

  function postToMain(type, data) {
    try {
      window.postMessage({ type, data }, TARGET_ORIGIN);
    } catch (_err) {
      console.debug("[Shinku YT Bridge] postToMain failed:", _err?.message || _err);
    }
  }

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

  function getNavSignature() {
    const url = new URL(window.location.href);
    const v = url.searchParams.get("v") || "";
    return `${url.pathname}|${v}`;
  }

  function isContextValid() {
    try {
      if (typeof chrome === "undefined" || !chrome?.runtime) return false;
      if ("id" in chrome.runtime && !chrome.runtime.id) return false;
      return true;
    } catch (_err) {
      return false;
    }
  }

  let navIntervalId = null;

  function startNavInterval() {
    if (navIntervalId === null) {
      navIntervalId = setInterval(checkAndNotifyNavigation, 500);
    }
  }

  function stopNavInterval() {
    if (navIntervalId !== null) {
      clearInterval(navIntervalId);
      navIntervalId = null;
    }
  }

  let initSettingsDone = false;

  function settlePendingSaveCurrentVideo(saveRequestId, response) {
    const pending = pendingSaveCurrentVideoRequests.get(saveRequestId);
    if (!pending) return;
    pendingSaveCurrentVideoRequests.delete(saveRequestId);
    clearTimeout(pending.timer);
    if (typeof pending.sendResponse === "function") {
      try {
        pending.sendResponse(response);
      } catch (_err) {
        console.debug("[Shinku YT Bridge] sendResponse skipped:", _err?.message || _err);
      }
    }
  }

  function clearPendingSaveCurrentVideoRequests() {
    for (const [reqId] of [...pendingSaveCurrentVideoRequests.entries()]) {
      settlePendingSaveCurrentVideo(reqId, { success: false, saved: false });
    }
  }

  function teardownInvalidatedBridge() {
    clearInitRetries();
    stopNavInterval();
    clearPendingSaveCurrentVideoRequests();
    window.removeEventListener("message", onWindowMessage);
    window.removeEventListener("yt-navigate-finish", checkAndNotifyNavigation);
    window.removeEventListener("popstate", checkAndNotifyNavigation);
  }

  function checkAndNotifyNavigation() {
    if (!isContextValid()) {
      teardownInvalidatedBridge();
      return;
    }
    if (!toolsEnabled) {
      return;
    }
    const sig = getNavSignature();
    if (sig === lastNavSignature) {
      return;
    }
    lastNavSignature = sig;
    const videoId = extractVideoId(window.location.href);
    window.postMessage(
      {
        type: "SHINKU__NEW_YOUTUBE_URL",
        videoId,
        data: { videoId, url: window.location.href }
      },
      TARGET_ORIGIN
    );
  }

  async function initSettings() {
    try {
      const result = await chrome.storage.local.get([SETTINGS_KEY, "shinkuYtToolsEnabled"]);
      initSettingsDone = true;
      if (result.shinkuYtToolsEnabled !== true) {
        toolsEnabled = false;
        clearInitRetries();
        stopNavInterval();
        postToMain("SHINKU__toolsDisabled", {});
        return;
      }
      toolsEnabled = true;
      startNavInterval();
      const { merged, changed } = mergeSettingsWithDefaults(result[SETTINGS_KEY]);
      cachedSettings = merged;

      if (changed) {
        await chrome.storage.local.set({ [SETTINGS_KEY]: merged });
      }

      // Post immediately and retry briefly in case MAIN-world script attaches slightly later
      clearInitRetries();
      postToMain("SHINKU__userSetting", merged);
      initRetryTimer1 = setTimeout(() => {
        initRetryTimer1 = null;
        if (toolsEnabled) postToMain("SHINKU__userSetting", cachedSettings);
      }, 150);
      initRetryTimer2 = setTimeout(() => {
        initRetryTimer2 = null;
        if (toolsEnabled) postToMain("SHINKU__userSetting", cachedSettings);
      }, 600);
    } catch (_err) {
      initSettingsDone = true;
      console.debug("[Shinku YT Bridge] initSettings skipped:", _err?.message || _err);
    }
  }

  function normalizeLibraryObject(rawLibrary) {
    const out = {};
    if (Array.isArray(rawLibrary)) {
      for (const item of rawLibrary) {
        if (!item || typeof item !== "object") continue;
        const vid = String(item.id || item.videoId || "");
        if (!vid || FORBIDDEN_KEYS.has(vid)) continue;
        out[vid] = { ...item, id: vid, videoId: vid };
      }
      return out;
    }
    if (rawLibrary && typeof rawLibrary === "object") {
      for (const [k, item] of Object.entries(rawLibrary)) {
        if (FORBIDDEN_KEYS.has(k) || !item || typeof item !== "object" || Array.isArray(item)) continue;
        const vid = String(item.id || item.videoId || k);
        if (!vid || FORBIDDEN_KEYS.has(vid)) continue;
        out[k] = item;
      }
    }
    return out;
  }

  function pickSanitizedEntryFields(source) {
    const clean = {};
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      return clean;
    }
    const stringFields = [
      ["title", 500],
      ["channel", 200],
      ["uploader", 200],
      ["author", 200],
      ["status", 64],
      ["note", 2000]
    ];
    for (const [field, maxLen] of stringFields) {
      if (Object.prototype.hasOwnProperty.call(source, field) && typeof source[field] === "string") {
        clean[field] = source[field].slice(0, maxLen);
      }
    }
    if (Object.prototype.hasOwnProperty.call(source, "thumbnail") && isAllowedThumbnailUrl(source.thumbnail)) {
      clean.thumbnail = source.thumbnail;
    }
    if (Object.prototype.hasOwnProperty.call(source, "url") && isAllowedYouTubeUrl(source.url)) {
      clean.url = source.url;
    }
    for (const numField of ["currentTime", "duration"]) {
      if (Object.prototype.hasOwnProperty.call(source, numField)) {
        const num = Number(source[numField]);
        if (Number.isFinite(num) && num >= 0) {
          clean[numField] = num;
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(source, "progress")) {
      const prog = Number(source.progress);
      if (Number.isFinite(prog) && prog >= 0 && prog <= 100) {
        clean.progress = prog;
      }
    }
    for (const boolField of ["done", "pinned"]) {
      if (Object.prototype.hasOwnProperty.call(source, boolField) && typeof source[boolField] === "boolean") {
        clean[boolField] = source[boolField];
      }
    }
    if (Object.prototype.hasOwnProperty.call(source, "doneAt")) {
      if (source.doneAt === null) {
        clean.doneAt = null;
      } else {
        const num = Number(source.doneAt);
        if (Number.isFinite(num) && num > 0) {
          clean.doneAt = num;
        }
      }
    }
    for (const tsField of ["addedAt", "updatedAt", "lastWatched", "timestamp"]) {
      if (Object.prototype.hasOwnProperty.call(source, tsField)) {
        const num = Number(source[tsField]);
        if (Number.isFinite(num) && num > 0) {
          clean[tsField] = num;
        }
      }
    }
    return clean;
  }

  function handleSaveToLibrary(payload) {
    if (!toolsEnabled || !payload || typeof payload !== "object") {
      return Promise.resolve(false);
    }
    const videoId = payload.videoId;
    if (!isValidVideoId(videoId)) {
      if (payload.saveRequestId) {
        settlePendingSaveCurrentVideo(payload.saveRequestId, { success: false, saved: false });
      }
      return Promise.resolve(false);
    }

    const nextWrite = libraryWriteQueue.then(async () => {
      let ok = false;
      try {
        let mutateMsg;
        if (payload.remove) {
          mutateMsg = {
            action: "shinku_yt_library_mutate",
            op: "save",
            videoId,
            remove: true
          };
        } else {
          const entryData =
            payload.entry && typeof payload.entry === "object" && !Array.isArray(payload.entry)
              ? payload.entry
              : payload;
          const sanitizedIncoming = pickSanitizedEntryFields(entryData);
          mutateMsg = {
            action: "shinku_yt_library_mutate",
            op: "save",
            videoId,
            entry: {
              ...sanitizedIncoming,
              id: videoId,
              videoId,
              updatedAt: sanitizedIncoming.updatedAt || Date.now()
            }
          };
        }

        const resp = await chrome.runtime.sendMessage(mutateMsg);
        ok = Boolean(resp && resp.success !== false);
        if (ok && payload.saveId) {
          postToMain("SHINKU__saveToLibraryAck", { saveId: payload.saveId, videoId });
        }
      } catch (_err) {
        console.debug("[Shinku YT Bridge] handleSaveToLibrary failed:", _err?.message || _err);
      }
      if (payload.saveRequestId) {
        settlePendingSaveCurrentVideo(payload.saveRequestId, {
          success: ok,
          saved: ok,
          videoId
        });
      }
      return ok;
    });
    libraryWriteQueue = nextWrite.catch(() => {});
    return nextWrite;
  }

  async function handleRequestLibrary() {
    if (!toolsEnabled) {
      return;
    }
    try {
      const result = await chrome.storage.local.get([LIBRARY_KEY]);
      if (!toolsEnabled) return;
      const library = normalizeLibraryObject(result[LIBRARY_KEY]);
      postToMain("SHINKU__Library", library);
    } catch (_err) {
      console.debug("[Shinku YT Bridge] handleRequestLibrary failed:", _err?.message || _err);
      postToMain("SHINKU__Library", {});
    }
  }

  // Listen for MAIN-world messages
  function onWindowMessage(event) {
    if (!isContextValid()) {
      teardownInvalidatedBridge();
      return;
    }
    if (event.source !== window || event.origin !== TARGET_ORIGIN) {
      return;
    }
    const msg = event.data;
    if (!msg || typeof msg.type !== "string") {
      return;
    }

    if (msg.type === "SHINKU__saveToLibrary") {
      mainContentAlive = true;
      if (!toolsEnabled) return;
      handleSaveToLibrary(msg.data || msg);
    } else if (msg.type === "SHINKU__requestLibrary") {
      mainContentAlive = true;
      if (!toolsEnabled) return;
      handleRequestLibrary();
    } else if (msg.type === "SHINKU__requestSettings") {
      mainContentAlive = true;
      if (!initSettingsDone) {
        return;
      }
      if (!toolsEnabled) {
        postToMain("SHINKU__toolsDisabled", {});
      } else if (cachedSettings) {
        postToMain("SHINKU__userSetting", cachedSettings);
      } else {
        initSettings();
      }
    }
  }
  window.addEventListener("message", onWindowMessage);

  // Watch chrome.storage changes and forward to MAIN world
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") {
        return;
      }
      if (changes.shinkuYtToolsEnabled) {
        initSettingsDone = true;
        if (changes.shinkuYtToolsEnabled.newValue) {
          toolsEnabled = true;
          startNavInterval();
          postToMain("SHINKU__toolsEnabled", cachedSettings || getDefaults());
        } else {
          toolsEnabled = false;
          clearInitRetries();
          stopNavInterval();
          clearPendingSaveCurrentVideoRequests();
          postToMain("SHINKU__toolsDisabled", {});
        }
      }
      if (changes[SETTINGS_KEY]) {
        const { merged } = mergeSettingsWithDefaults(changes[SETTINGS_KEY].newValue);
        cachedSettings = merged;
        if (toolsEnabled) {
          postToMain("SHINKU__updateUserSetting", merged);
        }
      }
      if (changes[LIBRARY_KEY]) {
        if (!toolsEnabled) return;
        const lib = normalizeLibraryObject(changes[LIBRARY_KEY].newValue);
        postToMain("SHINKU__updatingLibrary", lib);
      }
    });
  }

  // Listen for extension runtime messages (e.g. context menu save)
  if (chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message !== "object") {
        return false;
      }
      const action = message.action || message.type;
      if (action === "shinku_yt_save_current_video") {
        const currentVideoId = extractVideoId(window.location.href);
        if (!toolsEnabled || !mainContentAlive || !currentVideoId) {
          if (typeof sendResponse === "function") {
            sendResponse({ success: false, saved: false });
          }
          return false;
        }
        const saveRequestId = `ctx_${++saveRequestCounter}_${Date.now()}`;
        const timer = setTimeout(() => {
          settlePendingSaveCurrentVideo(saveRequestId, {
            success: false,
            saved: false,
            error: "Timeout waiting for content script save"
          });
        }, SAVE_CURRENT_VIDEO_TIMEOUT_MS);
        pendingSaveCurrentVideoRequests.set(saveRequestId, { timer, sendResponse, videoId: currentVideoId });
        postToMain("SHINKU__saveCurrentVideo", { saveRequestId });
        return true;
      }
      return false;
    });
  }

  // YouTube SPA navigation detection
  lastNavSignature = getNavSignature();
  window.addEventListener("yt-navigate-finish", checkAndNotifyNavigation);
  window.addEventListener("popstate", checkAndNotifyNavigation);

  // Initialize settings and announce bridge readiness for MAIN-world handshake
  postToMain("SHINKU__bridgeReady", {});
  initSettings();
})();
