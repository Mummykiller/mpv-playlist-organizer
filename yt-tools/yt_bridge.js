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

  const DATA = globalThis.SHINKU_YT_BRIDGE_DATA;
  const TRANSPORT = globalThis.SHINKU_YT_BRIDGE_TRANSPORT;
  const DIAG = globalThis.SHINKU_YT_DIAG;
  DIAG?.attachGlobalHandlers?.();
  if (!DATA || !TRANSPORT) {
    window.__shinkuYtBridgeLoaded = false;
    return;
  }

  const {
    isValidVideoId,
    extractVideoId,
    mergeSettingsWithDefaults,
    normalizeChannelRulesObject,
    normalizeShadowResumeObject,
    normalizeLibraryObject,
    pickSanitizedEntryFields
  } = DATA;

  const SETTINGS_KEY = "shinkuExtensionSettings";
  const LIBRARY_KEY = "shinkuLibrary";
  const SHADOW_RESUME_KEY = "shinkuShadowResume";
  const CHANNEL_RULES_KEY = "shinkuChannelFilterRules";
  const PEEK_HIDDEN_KEY = "shinkuPeekHidden";
  const TARGET_ORIGIN = window.location.origin;
  const SAVE_CURRENT_VIDEO_TIMEOUT_MS = 800;
  const SYNC_SUBSCRIPTIONS_TIMEOUT_MS = 12000;

  let cachedSettings = null;
  let cachedChannelRules = {};
  let cachedShadowResume = {};
  let cachedLibrary = null;
  let cachedPeekHidden = false;
  let toolsEnabled = false;
  let mainContentAlive = false;
  let initEpoch = 0;
  let libraryWriteQueue = Promise.resolve();
  let initSettingsDone = false;
  let initSettingsInFlight = false;
  let isWritingInitSettings = false;
  let pendingInitSettingsJson = null;

  function isContextValid() {
    try {
      if (typeof chrome === "undefined" || !chrome?.runtime) return false;
      if ("id" in chrome.runtime && !chrome.runtime.id) return false;
      return true;
    } catch (_err) {
      return false;
    }
  }

  const pendingSaveCurrentVideo = TRANSPORT.createPendingRequestMap({
    prefix: "ctx",
    timeoutMs: SAVE_CURRENT_VIDEO_TIMEOUT_MS,
    timeoutResponse: {
      success: false,
      saved: false,
      error: "Timeout waiting for content script save"
    },
    cancelResponse: { success: false, saved: false },
    debugLabel: "sendResponse",
    validateResponse: (pending, response) => {
      if (
        response &&
        response.saved &&
        pending.videoId &&
        response.videoId &&
        response.videoId !== pending.videoId
      ) {
        return {
          success: false,
          saved: false,
          error: "Video changed before save completed"
        };
      }
      return response;
    }
  });

  const pendingSyncSubscriptions = TRANSPORT.createPendingRequestMap({
    prefix: "subs",
    timeoutMs: SYNC_SUBSCRIPTIONS_TIMEOUT_MS,
    timeoutResponse: {
      success: false,
      stage: "bridge-timeout",
      error: "Timed out waiting for YouTube tab to read subscriptions (12s)"
    },
    cancelResponse: {
      success: false,
      error: "YouTube Tools bridge disconnected"
    },
    debugLabel: "sync sendResponse"
  });

  const transport = TRANSPORT.createPortTransport({
    targetOrigin: TARGET_ORIGIN,
    isContextValid,
    onInvalidated: teardownInvalidatedBridge,
    onMessage: handleMainMessage
  });

  const navTracker = TRANSPORT.createNavTracker({
    isContextValid,
    isToolsEnabled: () => toolsEnabled,
    onInvalidated: teardownInvalidatedBridge,
    extractVideoId,
    onNavigate: (videoId, url) => {
      transport.postToMain("SHINKU__NEW_YOUTUBE_URL", { videoId, url }, { videoId });
    }
  });

  function pushCachedStateToMain() {
    transport.postToMain("SHINKU__channelFilterRules", cachedChannelRules);
    if (cachedLibrary !== null) {
      transport.postToMain("SHINKU__Library", cachedLibrary);
    }
    transport.postToMain("SHINKU__shadowResume", cachedShadowResume);
    transport.postToMain("SHINKU__peekHidden", { enabled: cachedPeekHidden });
  }

  function scheduleBridgeInitRetries() {
    transport.scheduleInitRetries(() => {
      if (toolsEnabled) {
        transport.postToMain("SHINKU__userSetting", cachedSettings);
        pushCachedStateToMain();
      }
    });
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
    transport.clearInitRetries();
    navTracker.teardown();
    pendingSaveCurrentVideo.clearAll();
    pendingSyncSubscriptions.clearAll();
    transport.closeBridgePort();
    transport.detachWindowListener();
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
        transport.clearInitRetries();
        navTracker.stopInterval();
        transport.postToMain("SHINKU__toolsDisabled", {});
        return;
      }
      toolsEnabled = true;
      navTracker.startInterval();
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
      transport.postToMain("SHINKU__userSetting", cachedSettings || merged);
      pushCachedStateToMain();
      scheduleBridgeInitRetries();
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

  function handleSaveToLibrary(payload) {
    if (!toolsEnabled || !payload || typeof payload !== "object") {
      return Promise.resolve(false);
    }
    const videoId = payload.videoId;
    if (!isValidVideoId(videoId)) {
      if (payload.saveRequestId) {
        pendingSaveCurrentVideo.settle(payload.saveRequestId, { success: false, saved: false });
      }
      return Promise.resolve(false);
    }

    if (payload.saveRequestId) {
      const pending = pendingSaveCurrentVideo.get(payload.saveRequestId);
      if (pending && pending.videoId && videoId !== pending.videoId) {
        pendingSaveCurrentVideo.settle(payload.saveRequestId, {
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
          pendingSaveCurrentVideo.settle(payload.saveRequestId, { success: false, saved: false });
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
          transport.postToMain("SHINKU__saveToLibraryAck", { saveId: payload.saveId, videoId });
        }
      } catch (_err) {
        DIAG?.warn?.("library_save", _err?.message || "handleSaveToLibrary failed", { stack: _err?.stack });
        console.debug("[Shinku YT Bridge] handleSaveToLibrary failed:", _err?.message || _err);
      }
      if (payload.saveRequestId) {
        pendingSaveCurrentVideo.settle(payload.saveRequestId, {
          success: ok,
          saved: ok,
          videoId
        });
      }
      return ok;
    });
    libraryWriteQueue = nextWrite.catch((err) => {
      void err;
    });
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
      transport.postToMain("SHINKU__Library", library);
    } catch (_err) {
      DIAG?.warn?.("library_read", _err?.message || "handleRequestLibrary failed", { stack: _err?.stack });
      console.debug("[Shinku YT Bridge] handleRequestLibrary failed:", _err?.message || _err);
      if (!toolsEnabled || !isContextValid()) return;
      transport.postToMain("SHINKU__Library", {});
    }
  }

  function handleMainMessage(msg, fromPort, sourcePort) {
    if (!msg || typeof msg.type !== "string") {
      return;
    }

    if (fromPort && msg.type === "SHINKU__portAck") {
      if (transport.handlePortAck(sourcePort)) {
        mainContentAlive = true;
      }
      return;
    }

    if (fromPort && transport.isStalePort(sourcePort)) {
      return;
    }

    if (fromPort && msg.type === "SHINKU__contentTeardown") {
      transport.closeBridgePort();
      mainContentAlive = false;
      transport.sendBridgeReady();
      scheduleBridgeInitRetries();
      return;
    }

    if (msg.type === "SHINKU__diagReport") {
      DIAG?.forwardFromMain?.(msg.data);
      return;
    }

    if (msg.type === "SHINKU__saveToLibraryFailed") {
      if (msg.data?.saveRequestId) {
        pendingSaveCurrentVideo.settle(msg.data.saveRequestId, {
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
      transport.postToMain("SHINKU__channelFilterRules", cachedChannelRules);
    } else if (msg.type === "SHINKU__requestShadowResume") {
      mainContentAlive = true;
      if (!toolsEnabled) return;
      transport.postToMain("SHINKU__shadowResume", cachedShadowResume);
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
      transport.postToMain("SHINKU__peekHidden", { enabled: cachedPeekHidden });
    } else if (msg.type === "SHINKU__subscriptionsScraped") {
      mainContentAlive = true;
      const payload = msg.data || {};
      if (payload.syncRequestId) {
        pendingSyncSubscriptions.settle(payload.syncRequestId, {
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
        transport.postToMain("SHINKU__toolsDisabled", {});
      } else if (cachedSettings) {
        transport.postToMain("SHINKU__userSetting", cachedSettings);
      } else {
        initSettings();
      }
    }
  }

  transport.attachWindowListener();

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
        navTracker.startInterval();
        if (cachedSettings) {
          if (!transport.isPortAcked() && typeof MessageChannel === "function") {
            transport.sendBridgeReady();
            scheduleBridgeInitRetries();
          } else {
            cachedShadowResume = normalizeShadowResumeObject(cachedShadowResume, cachedSettings);
            pushCachedStateToMain();
            transport.postToMain("SHINKU__toolsEnabled", cachedSettings);
            sentToolsEnabled = true;
          }
        } else {
          initSettings();
        }
      } else {
        toolsEnabled = false;
        transport.clearInitRetries();
        navTracker.stopInterval();
        pendingSaveCurrentVideo.clearAll();
        pendingSyncSubscriptions.clearAll();
        transport.postToMain("SHINKU__toolsDisabled", {});
      }
    }
    if (settingsUpdated && toolsEnabled && !sentToolsEnabled && !isInitSelfWrite && initSettingsDone) {
      transport.postToMain("SHINKU__updateUserSetting", cachedSettings);
    }
    if (settingsUpdated && !changes[SHADOW_RESUME_KEY]) {
      const prevShadowSig = JSON.stringify(cachedShadowResume);
      const nextShadow = normalizeShadowResumeObject(cachedShadowResume, cachedSettings);
      if (JSON.stringify(nextShadow) !== prevShadowSig) {
        cachedShadowResume = nextShadow;
        if (toolsEnabled && !sentToolsEnabled && initSettingsDone) {
          transport.postToMain("SHINKU__updatingShadowResume", cachedShadowResume);
        }
      }
    }
    if (changes[CHANNEL_RULES_KEY]) {
      cachedChannelRules = normalizeChannelRulesObject(changes[CHANNEL_RULES_KEY].newValue);
      if (toolsEnabled) {
        transport.postToMain("SHINKU__updateChannelFilterRules", cachedChannelRules);
      }
    }
    if (changes[SHADOW_RESUME_KEY]) {
      cachedShadowResume = normalizeShadowResumeObject(changes[SHADOW_RESUME_KEY].newValue, cachedSettings);
      if (toolsEnabled) {
        transport.postToMain("SHINKU__updatingShadowResume", cachedShadowResume);
      }
    }
    if (changes[LIBRARY_KEY]) {
      cachedLibrary = normalizeLibraryObject(changes[LIBRARY_KEY].newValue);
      if (toolsEnabled) {
        transport.postToMain("SHINKU__updatingLibrary", cachedLibrary);
      }
    }
    if (changes[PEEK_HIDDEN_KEY]) {
      cachedPeekHidden = Boolean(changes[PEEK_HIDDEN_KEY].newValue);
      if (toolsEnabled) {
        transport.postToMain("SHINKU__peekHidden", { enabled: cachedPeekHidden });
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
        transport.postToMain("SHINKU__peekHidden", { enabled: cachedPeekHidden });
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
      const saveRequestId = pendingSaveCurrentVideo.register(sendResponse, { videoId: currentVideoId });
      transport.postToMain("SHINKU__saveCurrentVideo", { saveRequestId });
      return true;
    }
    if (action === "shinku_yt_scrape_subscriptions") {
      const dispatchScrape = () => {
        if (!toolsEnabled || !mainContentAlive) {
          if (typeof sendResponse === "function") {
            sendResponse({
              success: false,
              stage: "bridge",
              error: `YouTube Tools bridge not ready on this tab (enabled=${toolsEnabled}, mainAlive=${mainContentAlive}, portAcked=${transport.isPortAcked()})`
            });
          }
          return;
        }
        const syncRequestId = pendingSyncSubscriptions.register(sendResponse);
        transport.postToMain("SHINKU__scrapeSubscriptions", { syncRequestId });
      };

      if (!toolsEnabled || !mainContentAlive) {
        // Give freshly-injected bridge/content scripts a brief window to finish handshake
        if (!transport.isPortAcked() && typeof MessageChannel === "function") {
          transport.sendBridgeReady();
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
  navTracker.init();

  // Initialize settings and announce bridge readiness for MAIN-world handshake
  transport.sendBridgeReady();
  initSettings();
})();
