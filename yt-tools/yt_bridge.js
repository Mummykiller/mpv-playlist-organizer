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
  const SHADOW_RESUME_KEY = "shinkuShadowResume";
  const CHANNEL_RULES_KEY = "shinkuChannelFilterRules";
  const PEEK_HIDDEN_KEY = "shinkuPeekHidden";
  const TARGET_ORIGIN = window.location.origin;
  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const VALID_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
  const ALLOWED_THUMBNAIL_HOSTS = new Set(["i.ytimg.com", "i9.ytimg.com"]);
  const ALLOWED_VIDEO_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"]);
  const MAX_THUMBNAIL_URL_LEN = 256;
  const MAX_VIDEO_URL_LEN = 512;
  const SAVE_CURRENT_VIDEO_TIMEOUT_MS = 800;
  const SYNC_SUBSCRIPTIONS_TIMEOUT_MS = 12000;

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
  let cachedChannelRules = {};
  let cachedShadowResume = {};
  let cachedLibrary = null;
  let cachedPeekHidden = false;
  let lastNavSignature = "";
  let initRetryTimer1 = null;
  let initRetryTimer2 = null;
  let toolsEnabled = false;
  let mainContentAlive = false;
  let bridgePort = null;
  let portAcked = false;
  const pendingBridgePorts = [];
  let initEpoch = 0;
  let libraryWriteQueue = Promise.resolve();
  let saveRequestCounter = 0;
  const pendingSaveCurrentVideoRequests = new Map();
  let syncSubsRequestCounter = 0;
  const pendingSyncSubscriptionsRequests = new Map();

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
          category === "video-player-settings" &&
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

  function postToMain(type, data, extra) {
    try {
      const payload = extra ? { ...extra, type, data } : { type, data };
      if (portAcked && bridgePort) {
        bridgePort.postMessage(payload);
      } else {
        window.postMessage(payload, TARGET_ORIGIN);
      }
    } catch (_err) {
      console.debug("[Shinku YT Bridge] postToMain failed:", _err?.message || _err);
    }
  }

  function closePortSafe(port) {
    if (!port) return;
    try {
      port.onmessage = null;
      port.close?.();
    } catch (_err) {
      console.debug("[Shinku YT Bridge] closePortSafe skipped:", _err?.message || _err);
    }
  }

  function clearPendingBridgePorts(keepPort) {
    while (pendingBridgePorts.length > 0) {
      const p = pendingBridgePorts.pop();
      if (p && p !== keepPort) {
        closePortSafe(p);
      }
    }
  }

  function closeBridgePort() {
    if (bridgePort) {
      closePortSafe(bridgePort);
      bridgePort = null;
    }
    clearPendingBridgePorts(null);
    portAcked = false;
  }

  function sendBridgeReady() {
    try {
      if (typeof MessageChannel === "function") {
        const bridgeChannel = new MessageChannel();
        const port1 = bridgeChannel.port1;
        while (pendingBridgePorts.length >= 3) {
          closePortSafe(pendingBridgePorts.shift());
        }
        pendingBridgePorts.push(port1);
        port1.onmessage = (e) => {
          if (!isContextValid()) {
            teardownInvalidatedBridge();
            return;
          }
          handleMainMessage(e.data, true, port1);
        };
        port1.start?.();
        window.postMessage({ type: "SHINKU__bridgeReady", data: {} }, TARGET_ORIGIN, [bridgeChannel.port2]);
      } else {
        window.postMessage({ type: "SHINKU__bridgeReady", data: {} }, TARGET_ORIGIN);
      }
    } catch (_err) {
      console.debug("[Shinku YT Bridge] sendBridgeReady failed:", _err?.message || _err);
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
  let initSettingsInFlight = false;
  let isWritingInitSettings = false;
  let pendingInitSettingsJson = null;

  function settlePendingSaveCurrentVideo(saveRequestId, response) {
    const pending = pendingSaveCurrentVideoRequests.get(saveRequestId);
    if (!pending) return;
    pendingSaveCurrentVideoRequests.delete(saveRequestId);
    clearTimeout(pending.timer);
    let finalResponse = response;
    if (
      response &&
      response.saved &&
      pending.videoId &&
      response.videoId &&
      response.videoId !== pending.videoId
    ) {
      finalResponse = {
        success: false,
        saved: false,
        error: "Video changed before save completed"
      };
    }
    if (typeof pending.sendResponse === "function") {
      try {
        pending.sendResponse(finalResponse);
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

  function settlePendingSyncSubscriptions(syncRequestId, response) {
    const pending = pendingSyncSubscriptionsRequests.get(syncRequestId);
    if (!pending) return;
    pendingSyncSubscriptionsRequests.delete(syncRequestId);
    clearTimeout(pending.timer);
    if (typeof pending.sendResponse === "function") {
      try {
        pending.sendResponse(response);
      } catch (_err) {
        console.debug("[Shinku YT Bridge] sync sendResponse skipped:", _err?.message || _err);
      }
    }
  }

  function clearPendingSyncSubscriptionsRequests() {
    for (const [reqId] of [...pendingSyncSubscriptionsRequests.entries()]) {
      settlePendingSyncSubscriptions(reqId, {
        success: false,
        error: "YouTube Tools bridge disconnected"
      });
    }
  }

  function normalizeChannelRulesObject(raw) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return out;
    }
    for (const [k, v] of Object.entries(raw)) {
      if (FORBIDDEN_KEYS.has(k) || !v || typeof v !== "object" || Array.isArray(v)) continue;
      out[k] = v;
    }
    return out;
  }

  function parseFiniteNumber(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : Number.NaN;
    if (typeof raw === "string" && raw.trim() !== "") {
      const n = Number(raw);
      return Number.isFinite(n) ? n : Number.NaN;
    }
    return Number.NaN;
  }

  function normalizeShadowResumeObject(raw, settings = null) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return out;
    }
    const cfg = settings?.["shadow-resume-settings"] || {};
    const parsedRetention = parseFiniteNumber(cfg["shadow-resume-retention-days"]);
    const retentionDays = Number.isFinite(parsedRetention) ? Math.min(90, Math.max(1, parsedRetention)) : 7;
    const parsedCompletedRetention = parseFiniteNumber(cfg["shadow-resume-completed-retention-days"]);
    const completedRetentionDays = Number.isFinite(parsedCompletedRetention)
      ? Math.min(30, Math.max(0, parsedCompletedRetention))
      : 3;
    const now = Date.now();
    const activeCutoffMs = now - retentionDays * 86400 * 1000;
    const completedCutoffMs = now - completedRetentionDays * 86400 * 1000;

    for (const [k, item] of Object.entries(raw)) {
      if (!isValidVideoId(k) || !item || typeof item !== "object" || Array.isArray(item)) continue;
      const time = Number(item.time);
      const duration = Number(item.duration);
      const updatedAt = Number(item.updatedAt);
      if (
        !Number.isFinite(time) ||
        time < 0 ||
        !Number.isFinite(duration) ||
        duration < 0 ||
        !Number.isFinite(updatedAt) ||
        updatedAt <= 0
      ) {
        continue;
      }
      if (item.completed === true) {
        if (completedRetentionDays <= 0) continue;
        const completedAt =
          Number.isFinite(Number(item.completedAt)) && Number(item.completedAt) > 0
            ? Number(item.completedAt)
            : updatedAt;
        if (completedAt < completedCutoffMs) continue;
        out[k] = { videoId: k, time, duration, updatedAt, completed: true, completedAt };
      } else {
        if (updatedAt < activeCutoffMs) continue;
        const title =
          typeof item.title === "string" ? item.title.replace(/\s+/g, " ").trim().slice(0, 120) : "";
        const entry = { videoId: k, time, duration, updatedAt };
        if (title) entry.title = title;
        out[k] = entry;
      }
    }
    return out;
  }

  function handleSaveShadowResume(payload) {
    if (!toolsEnabled || !payload || typeof payload !== "object") {
      return;
    }
    const videoId = payload.videoId;
    if (!isValidVideoId(videoId)) return;

    const mutateMsg =
      payload.remove === true
        ? {
            action: "shinku_yt_shadow_resume_mutate",
            op: "delete",
            videoId,
            remove: true
          }
        : payload.completed === true
          ? {
              action: "shinku_yt_shadow_resume_mutate",
              op: "complete",
              videoId,
              time: Math.floor(Number(payload.time) || 0),
              duration: Math.floor(Number(payload.duration) || 0)
            }
          : {
              action: "shinku_yt_shadow_resume_mutate",
              op: "save",
              videoId,
              time: Math.floor(Number(payload.time) || 0),
              duration: Math.floor(Number(payload.duration) || 0),
              ...(typeof payload.title === "string" && payload.title.trim()
                ? { title: payload.title.replace(/\s+/g, " ").trim().slice(0, 120) }
                : {})
            };

    chrome.runtime
      .sendMessage(mutateMsg)
      .catch((err) => console.debug("[Shinku YT Bridge] handleSaveShadowResume failed:", err?.message || err));
  }

  function handleToggleChannelFilterProof(payload) {
    if (!toolsEnabled || !payload || typeof payload !== "object") {
      return;
    }
    const channelId = typeof payload.channelId === "string" ? payload.channelId.trim().slice(0, 64) : "";
    const handle = typeof payload.handle === "string" ? payload.handle.trim().slice(0, 128) : "";
    const name = typeof payload.name === "string" ? payload.name.replace(/\s+/g, " ").trim().slice(0, 160) : "";
    if (!channelId && !handle && !name) {
      return;
    }
    chrome.runtime
      .sendMessage({
        action: "shinku_yt_channel_rule_mutate",
        op: "toggle_all",
        channelId,
        handle,
        name
      })
      .catch((err) => console.debug("[Shinku YT Bridge] handleToggleChannelFilterProof failed:", err?.message || err));
  }

  function teardownInvalidatedBridge() {
    clearInitRetries();
    stopNavInterval();
    clearPendingSaveCurrentVideoRequests();
    clearPendingSyncSubscriptionsRequests();
    closeBridgePort();
    window.removeEventListener("message", onWindowMessage);
    window.removeEventListener("yt-navigate-finish", checkAndNotifyNavigation);
    window.removeEventListener("popstate", checkAndNotifyNavigation);
    try {
      if (chrome?.storage?.onChanged?.removeListener && onStorageChanged) {
        chrome.storage.onChanged.removeListener(onStorageChanged);
      }
    } catch (_err) {
      console.debug("[Shinku YT Bridge] remove storage listener skipped:", _err?.message || _err);
    }
    try {
      if (chrome?.runtime?.onMessage?.removeListener && onRuntimeMessage) {
        chrome.runtime.onMessage.removeListener(onRuntimeMessage);
      }
    } catch (_err) {
      console.debug("[Shinku YT Bridge] remove runtime listener skipped:", _err?.message || _err);
    }
    window.__shinkuYtBridgeLoaded = false;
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
    postToMain("SHINKU__NEW_YOUTUBE_URL", { videoId, url: window.location.href }, { videoId });
  }

  function scheduleInitRetries() {
    clearInitRetries();
    const runRetry = () => {
      if (!isContextValid()) {
        teardownInvalidatedBridge();
        return;
      }
      if (!portAcked && typeof MessageChannel === "function") {
        sendBridgeReady();
      }
      if (toolsEnabled) {
        postToMain("SHINKU__userSetting", cachedSettings);
        postToMain("SHINKU__channelFilterRules", cachedChannelRules);
        if (cachedLibrary !== null) {
          postToMain("SHINKU__Library", cachedLibrary);
        }
        postToMain("SHINKU__shadowResume", cachedShadowResume);
        postToMain("SHINKU__peekHidden", { enabled: cachedPeekHidden });
      }
    };
    initRetryTimer1 = setTimeout(() => {
      initRetryTimer1 = null;
      runRetry();
    }, 150);
    initRetryTimer2 = setTimeout(() => {
      initRetryTimer2 = null;
      runRetry();
    }, 600);
  }

  async function initSettings() {
    const myEpoch = ++initEpoch;
    initSettingsInFlight = true;
    try {
      const result = await chrome.storage.local.get([
        SETTINGS_KEY,
        "shinkuYtToolsEnabled",
        CHANNEL_RULES_KEY,
        SHADOW_RESUME_KEY,
        LIBRARY_KEY,
        PEEK_HIDDEN_KEY
      ]);
      if (myEpoch !== initEpoch || !isContextValid()) {
        return;
      }
      initSettingsDone = true;
      cachedChannelRules = normalizeChannelRulesObject(result[CHANNEL_RULES_KEY]);
      cachedLibrary = normalizeLibraryObject(result[LIBRARY_KEY]);
      cachedPeekHidden = Boolean(result[PEEK_HIDDEN_KEY]);
      if (result.shinkuYtToolsEnabled !== true) {
        cachedShadowResume = normalizeShadowResumeObject(result[SHADOW_RESUME_KEY], result[SETTINGS_KEY]);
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
      cachedShadowResume = normalizeShadowResumeObject(result[SHADOW_RESUME_KEY], merged);

      if (changed) {
        isWritingInitSettings = true;
        try {
          pendingInitSettingsJson = JSON.stringify(merged);
        } catch (_err) {
          pendingInitSettingsJson = null;
        }
        try {
          await chrome.storage.local.set({ [SETTINGS_KEY]: merged });
        } finally {
          isWritingInitSettings = false;
          pendingInitSettingsJson = null;
        }
        if (myEpoch !== initEpoch || !isContextValid()) {
          return;
        }
      }

      // Post immediately and retry briefly in case MAIN-world script attaches slightly later
      postToMain("SHINKU__userSetting", cachedSettings || merged);
      postToMain("SHINKU__channelFilterRules", cachedChannelRules);
      postToMain("SHINKU__Library", cachedLibrary);
      postToMain("SHINKU__shadowResume", cachedShadowResume);
      postToMain("SHINKU__peekHidden", { enabled: cachedPeekHidden });
      scheduleInitRetries();
    } catch (_err) {
      if (myEpoch === initEpoch) {
        initSettingsDone = false;
      }
      console.debug("[Shinku YT Bridge] initSettings skipped:", _err?.message || _err);
    } finally {
      if (myEpoch === initEpoch) {
        initSettingsInFlight = false;
      }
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

    if (payload.saveRequestId) {
      const pending = pendingSaveCurrentVideoRequests.get(payload.saveRequestId);
      if (pending && pending.videoId && videoId !== pending.videoId) {
        settlePendingSaveCurrentVideo(payload.saveRequestId, {
          success: false,
          saved: false,
          error: "Video changed before save completed"
        });
        return Promise.resolve(false);
      }
    }

    const nextWrite = libraryWriteQueue.then(async () => {
      if (!toolsEnabled || !isContextValid()) {
        if (payload.saveRequestId) {
          settlePendingSaveCurrentVideo(payload.saveRequestId, { success: false, saved: false });
        }
        return false;
      }
      let ok = false;
      try {
        let mutateMsg;
        if (payload.remove === true) {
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
      if (!toolsEnabled || !isContextValid()) return;
      const library = normalizeLibraryObject(result[LIBRARY_KEY]);
      postToMain("SHINKU__Library", library);
    } catch (_err) {
      console.debug("[Shinku YT Bridge] handleRequestLibrary failed:", _err?.message || _err);
      if (!toolsEnabled || !isContextValid()) return;
      postToMain("SHINKU__Library", {});
    }
  }

  function handleMainMessage(msg, fromPort, sourcePort) {
    if (!msg || typeof msg.type !== "string") {
      return;
    }

    if (fromPort && msg.type === "SHINKU__portAck") {
      if (portAcked && bridgePort && sourcePort && sourcePort !== bridgePort) {
        closePortSafe(sourcePort);
        return;
      }
      if (sourcePort) {
        bridgePort = sourcePort;
      }
      portAcked = true;
      mainContentAlive = true;
      clearPendingBridgePorts(bridgePort);
      return;
    }

    if (fromPort && portAcked && bridgePort && sourcePort && sourcePort !== bridgePort) {
      return;
    }

    if (fromPort && msg.type === "SHINKU__contentTeardown") {
      closeBridgePort();
      mainContentAlive = false;
      sendBridgeReady();
      scheduleInitRetries();
      return;
    }

    if (msg.type === "SHINKU__saveToLibraryFailed") {
      if (msg.data?.saveRequestId) {
        settlePendingSaveCurrentVideo(msg.data.saveRequestId, {
          success: false,
          saved: false,
          videoId: msg.data.videoId || null
        });
      }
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
    } else if (msg.type === "SHINKU__requestChannelFilterRules") {
      mainContentAlive = true;
      if (!toolsEnabled) return;
      postToMain("SHINKU__channelFilterRules", cachedChannelRules);
    } else if (msg.type === "SHINKU__requestShadowResume") {
      mainContentAlive = true;
      if (!toolsEnabled) return;
      postToMain("SHINKU__shadowResume", cachedShadowResume);
    } else if (msg.type === "SHINKU__saveShadowResume") {
      mainContentAlive = true;
      if (!toolsEnabled) return;
      handleSaveShadowResume(msg.data || msg);
    } else if (msg.type === "SHINKU__toggleChannelFilterProof") {
      mainContentAlive = true;
      if (!toolsEnabled) return;
      handleToggleChannelFilterProof(msg.data || msg);
    } else if (msg.type === "SHINKU__requestPeekHidden") {
      mainContentAlive = true;
      if (!toolsEnabled) return;
      postToMain("SHINKU__peekHidden", { enabled: cachedPeekHidden });
    } else if (msg.type === "SHINKU__subscriptionsScraped") {
      mainContentAlive = true;
      const payload = msg.data || {};
      if (payload.syncRequestId) {
        settlePendingSyncSubscriptions(payload.syncRequestId, {
          success: payload.success !== false,
          channels: Array.isArray(payload.channels) ? payload.channels : [],
          source: typeof payload.source === "string" ? payload.source : "",
          diagnostics: payload.diagnostics || undefined,
          stage: typeof payload.stage === "string" ? payload.stage : undefined,
          error: typeof payload.error === "string" ? payload.error : undefined
        });
      }
    } else if (msg.type === "SHINKU__requestSettings") {
      mainContentAlive = true;
      if (!initSettingsDone) {
        if (!initSettingsInFlight) {
          initSettings();
        }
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

  // Listen for MAIN-world messages (only accept RPCs on raw window.postMessage
  // when MessageChannel is unavailable in stripped test environments).
  function onWindowMessage(event) {
    if (!isContextValid()) {
      teardownInvalidatedBridge();
      return;
    }
    if (event.source !== window || event.origin !== TARGET_ORIGIN) {
      return;
    }
    if (typeof MessageChannel === "function") {
      if (!portAcked && event.data?.type === "SHINKU__requestSettings") {
        sendBridgeReady();
      }
      return;
    }
    handleMainMessage(event.data, false);
  }
  window.addEventListener("message", onWindowMessage);

  // Watch chrome.storage changes and forward to MAIN world
  const onStorageChanged = (changes, areaName) => {
    if (areaName !== "local") {
      return;
    }
    let settingsUpdated = false;
    let isInitSelfWrite = false;
    if (changes[SETTINGS_KEY]) {
      const { merged } = mergeSettingsWithDefaults(changes[SETTINGS_KEY].newValue);
      if (isWritingInitSettings && pendingInitSettingsJson !== null) {
        try {
          isInitSelfWrite = JSON.stringify(merged) === pendingInitSettingsJson;
        } catch (_err) {
          isInitSelfWrite = false;
        }
      }
      cachedSettings = merged;
      settingsUpdated = true;
    }
    let sentToolsEnabled = false;
    if (changes.shinkuYtToolsEnabled) {
      ++initEpoch;
      initSettingsDone = true;
      if (changes.shinkuYtToolsEnabled.newValue === true) {
        toolsEnabled = true;
        startNavInterval();
        if (cachedSettings) {
          if (!portAcked && typeof MessageChannel === "function") {
            sendBridgeReady();
            scheduleInitRetries();
          } else {
            cachedShadowResume = normalizeShadowResumeObject(cachedShadowResume, cachedSettings);
            postToMain("SHINKU__channelFilterRules", cachedChannelRules);
            if (cachedLibrary !== null) {
              postToMain("SHINKU__Library", cachedLibrary);
            }
            postToMain("SHINKU__shadowResume", cachedShadowResume);
            postToMain("SHINKU__peekHidden", { enabled: cachedPeekHidden });
            postToMain("SHINKU__toolsEnabled", cachedSettings);
            sentToolsEnabled = true;
          }
        } else {
          initSettings();
        }
      } else {
        toolsEnabled = false;
        clearInitRetries();
        stopNavInterval();
        clearPendingSaveCurrentVideoRequests();
        clearPendingSyncSubscriptionsRequests();
        postToMain("SHINKU__toolsDisabled", {});
      }
    }
    if (settingsUpdated && toolsEnabled && !sentToolsEnabled && !isInitSelfWrite && initSettingsDone) {
      postToMain("SHINKU__updateUserSetting", cachedSettings);
    }
    if (settingsUpdated && !changes[SHADOW_RESUME_KEY]) {
      const prevShadowSig = JSON.stringify(cachedShadowResume);
      const nextShadow = normalizeShadowResumeObject(cachedShadowResume, cachedSettings);
      if (JSON.stringify(nextShadow) !== prevShadowSig) {
        cachedShadowResume = nextShadow;
        if (toolsEnabled && !sentToolsEnabled && initSettingsDone) {
          postToMain("SHINKU__updatingShadowResume", cachedShadowResume);
        }
      }
    }
    if (changes[CHANNEL_RULES_KEY]) {
      cachedChannelRules = normalizeChannelRulesObject(changes[CHANNEL_RULES_KEY].newValue);
      if (toolsEnabled) {
        postToMain("SHINKU__updateChannelFilterRules", cachedChannelRules);
      }
    }
    if (changes[SHADOW_RESUME_KEY]) {
      cachedShadowResume = normalizeShadowResumeObject(changes[SHADOW_RESUME_KEY].newValue, cachedSettings);
      if (toolsEnabled) {
        postToMain("SHINKU__updatingShadowResume", cachedShadowResume);
      }
    }
    if (changes[LIBRARY_KEY]) {
      cachedLibrary = normalizeLibraryObject(changes[LIBRARY_KEY].newValue);
      if (toolsEnabled) {
        postToMain("SHINKU__updatingLibrary", cachedLibrary);
      }
    }
    if (changes[PEEK_HIDDEN_KEY]) {
      cachedPeekHidden = Boolean(changes[PEEK_HIDDEN_KEY].newValue);
      if (toolsEnabled) {
        postToMain("SHINKU__peekHidden", { enabled: cachedPeekHidden });
      }
    }
  };
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(onStorageChanged);
  }

  // Listen for extension runtime messages (e.g. context menu save)
  const onRuntimeMessage = (message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") {
      return false;
    }
    const action = message.action || message.type;
    if (action === "shinku_yt_set_peek_hidden") {
      cachedPeekHidden = Boolean(message.enabled);
      if (toolsEnabled && mainContentAlive) {
        postToMain("SHINKU__peekHidden", { enabled: cachedPeekHidden });
      }
      if (typeof sendResponse === "function") {
        sendResponse({ success: true, enabled: cachedPeekHidden });
      }
      return false;
    }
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
    if (action === "shinku_yt_scrape_subscriptions") {
      const dispatchScrape = () => {
        if (!toolsEnabled || !mainContentAlive) {
          if (typeof sendResponse === "function") {
            sendResponse({
              success: false,
              stage: "bridge",
              error: `YouTube Tools bridge not ready on this tab (enabled=${toolsEnabled}, mainAlive=${mainContentAlive}, portAcked=${portAcked})`
            });
          }
          return;
        }
        const syncRequestId = `subs_${++syncSubsRequestCounter}_${Date.now()}`;
        const timer = setTimeout(() => {
          settlePendingSyncSubscriptions(syncRequestId, {
            success: false,
            stage: "bridge-timeout",
            error: "Timed out waiting for YouTube tab to read subscriptions (12s)"
          });
        }, SYNC_SUBSCRIPTIONS_TIMEOUT_MS);
        pendingSyncSubscriptionsRequests.set(syncRequestId, { timer, sendResponse });
        postToMain("SHINKU__scrapeSubscriptions", { syncRequestId });
      };

      if (!toolsEnabled || !mainContentAlive) {
        // Give freshly-injected bridge/content scripts a brief window to finish handshake
        if (!portAcked && typeof MessageChannel === "function") {
          sendBridgeReady();
        }
        if (!initSettingsDone && !initSettingsInFlight) {
          initSettings();
        }
        setTimeout(() => {
          if (!isContextValid()) {
            if (typeof sendResponse === "function") {
              sendResponse({
                success: false,
                stage: "bridge",
                error: "YouTube Tools bridge context invalidated"
              });
            }
            return;
          }
          dispatchScrape();
        }, 400);
        return true;
      }
      dispatchScrape();
      return true;
    }
    return false;
  };
  if (chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
  }

  // YouTube SPA navigation detection
  lastNavSignature = getNavSignature();
  window.addEventListener("yt-navigate-finish", checkAndNotifyNavigation);
  window.addEventListener("popstate", checkAndNotifyNavigation);

  // Initialize settings and announce bridge readiness for MAIN-world handshake
  sendBridgeReady();
  initSettings();
})();
