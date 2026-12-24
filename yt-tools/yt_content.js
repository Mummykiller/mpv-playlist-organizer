/**
 * MAIN-world YouTube Tools orchestrator.
 * Owns feedObserver, session lifecycle, watch-page init, hot-reload,
 * bridge message routing, and teardownAll.
 * Loaded last after yt_core.js and all feature modules.
 */
(function () {
  "use strict";

  const ctx = window.__SHINKU_YT_INTERNAL;
  if (!ctx) {
    return;
  }

  window.__shinkuYtContentLoaded = true;

  const { state, constants, dom, settings, bridge, modules } = ctx;
  const {
    TARGET_ORIGIN,
    PROGRESS_CONTAINER_ID,
    PROGRESS_FILL_ID,
    PLUS_BUTTON_ID,
    HOVER_SHIELD_CLASS,
    THUMB_BOOKMARK_BTN_CLASS,
    SHADOW_THUMB_BAR_CLASS,
    SHADOW_THUMB_FILL_CLASS,
    SHADOW_DONE_BADGE_CLASS,
    PEEK_BADGE_CLASS,
    CHANNEL_EXEMPT_BTN_CLASS,
    SHADOW_MAX_START_SECONDS
  } = constants;
  const {
    extractVideoId,
    isWatchPage,
    isShadowWatchPage,
    isChannelHeaderPage,
    getPlayer,
    getVideo,
    isPlayerVideoMismatch
  } = dom;
  const {
    isFrameMasterOn,
    isDistractionMasterOn,
    isThumbnailMasterOn,
    isHoverGuardOn,
    isThumbnailBookmarkOn,
    isShadowThumbnailOverlaysOn
  } = settings;
  const { postToBridge } = bridge;

  let feedObserver = null;
  let feedScanTimer = null;
  let initWatchRetryTimer = null;

  function updateGlobalListeners() {
    modules.player?.updateListeners();
    modules.thumbnails?.updateCopyListener();
  }

  // ---------------------------------------------------------------------------
  // Feed MutationObserver & Debounced Scan
  // ---------------------------------------------------------------------------

  function scheduleContentFilter() {
    if (feedScanTimer !== null) {
      return;
    }
    feedScanTimer = setTimeout(() => {
      feedScanTimer = null;
      modules.feedFilter?.applyContentFilter();
      modules.feedFilter?.applyHomeToSubsRedirect();
      modules.feedFilter?.syncLiveChatRemoval();
      modules.thumbnails?.applyTitleAndThumbnailTransforms();
      modules.hoverGuard?.syncHoverPreviewGuards();
      modules.thumbnails?.syncThumbnailBookmarkButtons();
      modules.shadowResume?.syncShadowThumbnailOverlays();
      modules.feedFilter?.syncChannelFilterProofButton();
    }, 150);
  }

  function disconnectFeedObserver() {
    if (feedObserver) {
      feedObserver.disconnect();
      feedObserver = null;
    }
  }

  const ENDSCREEN_MUTATION_SELECTOR =
    ".html5-endscreen, .ytp-endscreen-content, .ytp-fullscreen-grid, .ytp-fullscreen-grid-stills-container, .ytp-modern-videowall-still, .ytp-videowall-still, a.ytp-suggestion-link, .ytp-ce-element";

  function nodeTouchesEndscreen(node) {
    if (!node || node.nodeType !== 1) return false;
    if (typeof node.matches === "function" && node.matches(ENDSCREEN_MUTATION_SELECTOR)) {
      return true;
    }
    if (typeof node.closest === "function" && node.closest(ENDSCREEN_MUTATION_SELECTOR)) {
      return true;
    }
    if (typeof node.querySelector === "function" && node.querySelector(ENDSCREEN_MUTATION_SELECTOR)) {
      return true;
    }
    return false;
  }

  function isShinkuOwnNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (
      node.id &&
      (node.id.startsWith("shinku-") ||
        node.id === PLUS_BUTTON_ID ||
        node.id === PROGRESS_CONTAINER_ID ||
        node.id === PROGRESS_FILL_ID)
    ) {
      return true;
    }
    if (node.classList) {
      if (
        node.classList.contains(HOVER_SHIELD_CLASS) ||
        node.classList.contains("shinku-hover-indicator") ||
        node.classList.contains(THUMB_BOOKMARK_BTN_CLASS) ||
        node.classList.contains(SHADOW_THUMB_BAR_CLASS) ||
        node.classList.contains(SHADOW_THUMB_FILL_CLASS) ||
        node.classList.contains(SHADOW_DONE_BADGE_CLASS) ||
        node.classList.contains(PEEK_BADGE_CLASS) ||
        node.classList.contains(CHANNEL_EXEMPT_BTN_CLASS)
      ) {
        return true;
      }
    }
    return false;
  }

  function isSelfOnlyMutation(m) {
    const addedCount = m.addedNodes ? m.addedNodes.length : 0;
    const removedCount = m.removedNodes ? m.removedNodes.length : 0;
    if (addedCount === 0 && removedCount === 0) return false;
    if (m.addedNodes) {
      for (const node of m.addedNodes) {
        if (!isShinkuOwnNode(node)) return false;
      }
    }
    if (m.removedNodes) {
      for (const node of m.removedNodes) {
        if (!isShinkuOwnNode(node)) return false;
      }
    }
    return true;
  }

  function isRelevantFeedMutation(mutations) {
    if (!Array.isArray(mutations) || mutations.length === 0) return true;
    for (const m of mutations) {
      const target = m.target && m.target.nodeType === 1 ? m.target : m.target?.parentElement;
      if (!target || typeof target.closest !== "function") return true;
      if (
        isShinkuOwnNode(target) ||
        target.closest(
          `.${HOVER_SHIELD_CLASS}, .${THUMB_BOOKMARK_BTN_CLASS}, #${PROGRESS_CONTAINER_ID}, [id^="shinku-"]`
        )
      ) {
        continue;
      }
      if (isSelfOnlyMutation(m)) {
        continue;
      }
      if (target.closest("ytd-live-chat-frame")) {
        continue;
      }
      if (target.closest("#movie_player")) {
        if (nodeTouchesEndscreen(target)) return true;
        let touchesEndscreen = false;
        if (m.addedNodes) {
          for (const node of m.addedNodes) {
            if (nodeTouchesEndscreen(node)) {
              touchesEndscreen = true;
              break;
            }
          }
        }
        if (touchesEndscreen) return true;
        continue;
      }
      return true;
    }
    return false;
  }

  function initContentFilter() {
    if (!state.toolsEnabled) {
      return;
    }
    modules.player?.applyConvertShortsToWatch();
    modules.player?.syncCodecPreference();
    if (!document.body) {
      document.addEventListener("DOMContentLoaded", initContentFilter, { once: true });
      return;
    }
    modules.feedFilter?.syncDistractionStyle();
    modules.feedFilter?.applyHomeToSubsRedirect();
    modules.feedFilter?.syncLiveChatRemoval();
    modules.feedFilter?.applyContentFilter();
    modules.thumbnails?.applyTitleAndThumbnailTransforms();
    modules.hoverGuard?.syncHoverPreviewGuards();
    modules.thumbnails?.syncThumbnailBookmarkButtons();
    modules.shadowResume?.syncShadowThumbnailOverlays();
    modules.feedFilter?.syncChannelFilterProofButton();
    modules.player?.syncTabPlaybackChannel();
    modules.player?.syncIdleCheckTimer();
    if (feedObserver) {
      return;
    }
    feedObserver = new MutationObserver((mutations) => {
      if (
        state.toolsEnabled &&
        (isFrameMasterOn() ||
          isHoverGuardOn() ||
          isThumbnailBookmarkOn() ||
          isShadowThumbnailOverlaysOn() ||
          isThumbnailMasterOn() ||
          isDistractionMasterOn() ||
          isWatchPage() ||
          isChannelHeaderPage()) &&
        isRelevantFeedMutation(mutations)
      ) {
        scheduleContentFilter();
      }
    });
    feedObserver.observe(document.body, { childList: true, subtree: true });
  }

  // ---------------------------------------------------------------------------
  // Session Lifecycle & Hot-Reload
  // ---------------------------------------------------------------------------

  function sessionCleanup() {
    modules.player?.resetSessionState();
    modules.shadowResume?.resetSessionState();
    modules.feedFilter?.removeChannelFilterProofButton();
    modules.hoverGuard?.resetSessionState();

    if (initWatchRetryTimer !== null) {
      clearTimeout(initWatchRetryTimer);
      initWatchRetryTimer = null;
    }
    if (feedScanTimer !== null) {
      clearTimeout(feedScanTimer);
      feedScanTimer = null;
    }
  }

  function initWatchPage(attempt = 0) {
    if (initWatchRetryTimer !== null) {
      clearTimeout(initWatchRetryTimer);
      initWatchRetryTimer = null;
    }
    if (!state.toolsEnabled || !state.userSetting || !isWatchPage()) {
      return;
    }

    const player = getPlayer();
    const video = getVideo();
    const isStalePlayer = isPlayerVideoMismatch(player, false);

    if (!player || !video || isStalePlayer) {
      if (attempt < 15) {
        initWatchRetryTimer = setTimeout(() => initWatchPage(attempt + 1), 250);
      }
      return;
    }

    modules.player?.initWatchControls(video);
    modules.feedFilter?.syncChannelFilterProofButton();
    modules.feedFilter?.syncLiveChatRemoval();
    if (video.readyState >= 1) {
      modules.shadowResume?.applyShadowResume();
    }
    modules.shadowResume?.scheduleShadowResumeTracker();
  }

  function applySettingsHotReload() {
    updateGlobalListeners();
    modules.feedFilter?.syncDistractionStyle();
    modules.feedFilter?.applyHomeToSubsRedirect();
    modules.feedFilter?.syncLiveChatRemoval();
    modules.feedFilter?.applyContentFilter();
    modules.thumbnails?.applyTitleAndThumbnailTransforms();
    modules.hoverGuard?.syncHoverPreviewGuards();
    modules.thumbnails?.syncThumbnailBookmarkButtons();
    modules.shadowResume?.syncShadowThumbnailOverlays();
    modules.feedFilter?.syncChannelFilterProofButton();
    modules.player?.onHotReload();
    modules.shadowResume?.onHotReload();
  }

  // ---------------------------------------------------------------------------
  // Bridge Message Handling & Teardown
  // ---------------------------------------------------------------------------

  function disableToolsState() {
    state.toolsEnabled = false;
    state.peekHidden = false;
    state.shadowResumeLoaded = false;
    state.shinkuShadowResume = {};
    modules.shadowResume?.removeShadowResumeToast();
    modules.shadowResume?.disconnectShadowAdWatcher();
    document.removeEventListener("DOMContentLoaded", initContentFilter);
    // Reset playback rate before sessionCleanup() clears speedAppliedForId
    modules.player?.applyPlaybackSpeed(true);
    sessionCleanup();
    disconnectFeedObserver();
    modules.feedFilter?.resetFilterSignatures();
    modules.hoverGuard?.removeAllHoverGuards();
    modules.thumbnails?.removeAllThumbnailBookmarkButtons();
    modules.shadowResume?.removeAllShadowThumbnailOverlays();
    modules.feedFilter?.removeChannelFilterProofButton();
    modules.feedFilter?.syncPeekHiddenStyles();
    applySettingsHotReload();
  }

  function handleBridgeMessage(msg) {
    if (!msg || typeof msg.type !== "string") {
      return;
    }

    switch (msg.type) {
      case "SHINKU__bridgeReady": {
        state.bridgeConnected = true;
        if (!state.userSetting || !state.toolsEnabled) {
          postToBridge("SHINKU__requestSettings");
        }
        postToBridge("SHINKU__requestLibrary");
        postToBridge("SHINKU__requestChannelFilterRules");
        postToBridge("SHINKU__requestShadowResume");
        postToBridge("SHINKU__requestPeekHidden");
        break;
      }
      case "SHINKU__toolsDisabled": {
        state.bridgeConnected = true;
        disableToolsState();
        break;
      }
      case "SHINKU__toolsEnabled": {
        state.bridgeConnected = true;
        state.toolsEnabled = true;
        if (msg.data && typeof msg.data === "object") {
          state.userSetting = msg.data;
          state.userSettingSig = JSON.stringify(state.userSetting);
        }
        postToBridge("SHINKU__requestLibrary");
        if (!state.shadowResumeLoaded) {
          postToBridge("SHINKU__requestShadowResume");
        }
        updateGlobalListeners();
        initContentFilter();
        applySettingsHotReload();
        if (isWatchPage()) {
          initWatchPage(0);
        }
        break;
      }
      case "SHINKU__userSetting": {
        state.bridgeConnected = true;
        const isFirstInit = state.userSetting === null;
        const nextData = msg.data || {};
        const nextSig = JSON.stringify(nextData);
        if (!isFirstInit && state.toolsEnabled && nextSig === state.userSettingSig) {
          break;
        }
        state.toolsEnabled = true;
        state.userSetting = nextData;
        state.userSettingSig = nextSig;
        if (isFirstInit) {
          postToBridge("SHINKU__requestLibrary");
          updateGlobalListeners();
          initContentFilter();
          if (isWatchPage()) {
            initWatchPage(0);
          }
        } else {
          updateGlobalListeners();
          initContentFilter();
          applySettingsHotReload();
          if (isWatchPage()) {
            initWatchPage(0);
          }
        }
        break;
      }
      case "SHINKU__updateUserSetting": {
        state.bridgeConnected = true;
        const isFirstInit = state.userSetting === null;
        const wasDisabled = !state.toolsEnabled;
        const nextData = msg.data || {};
        const nextSig = JSON.stringify(nextData);
        state.toolsEnabled = true;
        state.userSetting = nextData;
        state.userSettingSig = nextSig;
        if (isFirstInit) {
          postToBridge("SHINKU__requestLibrary");
          updateGlobalListeners();
          initContentFilter();
          if (isWatchPage()) {
            initWatchPage(0);
          }
        } else if (wasDisabled) {
          postToBridge("SHINKU__requestLibrary");
          if (!state.shadowResumeLoaded) {
            postToBridge("SHINKU__requestShadowResume");
          }
          updateGlobalListeners();
          initContentFilter();
          applySettingsHotReload();
          if (isWatchPage()) {
            initWatchPage(0);
          }
        } else {
          applySettingsHotReload();
        }
        break;
      }
      case "SHINKU__Library":
      case "SHINKU__updatingLibrary": {
        state.bridgeConnected = true;
        state.shinkuLibrary = msg.data && typeof msg.data === "object" ? msg.data : {};
        modules.player?.updatePlusButtonState();
        modules.thumbnails?.updateAllThumbnailBookmarkButtons();
        if (state.toolsEnabled && isWatchPage()) {
          if (modules.shadowResume?.hasActiveLibraryResume(state.pageID)) {
            modules.shadowResume?.removeShadowResumeToast();
          }
          modules.player?.applyFastResume();
        }
        break;
      }
      case "SHINKU__saveToLibraryAck": {
        modules.player?.handleSaveToLibraryAck(msg.data?.saveId);
        break;
      }
      case "SHINKU__shadowResume":
      case "SHINKU__updatingShadowResume": {
        state.bridgeConnected = true;
        state.shinkuShadowResume =
          msg.data && typeof msg.data === "object" && !Array.isArray(msg.data) ? msg.data : {};
        state.shadowResumeLoaded = true;
        if (state.toolsEnabled && isShadowWatchPage()) {
          modules.shadowResume?.applyShadowResume();
        }
        if (state.toolsEnabled && state.userSetting) {
          modules.shadowResume?.syncShadowThumbnailOverlays();
        }
        break;
      }
      case "SHINKU__peekHidden": {
        state.bridgeConnected = true;
        state.peekHidden = Boolean(msg.data?.enabled);
        if (state.toolsEnabled && state.userSetting) {
          modules.feedFilter?.applyContentFilter();
          modules.feedFilter?.syncPeekHiddenStyles();
        } else {
          modules.feedFilter?.syncPeekHiddenStyles();
        }
        break;
      }
      case "SHINKU__NEW_YOUTUBE_URL": {
        const prevId = state.pageID;
        modules.player?.flushVideoProgress();
        modules.shadowResume?.recordShadowProgress(true);
        const nextId = msg.videoId || msg.data?.videoId || extractVideoId(window.location.href);
        const prevVideo = getVideo();
        const prevTime = prevVideo && Number.isFinite(prevVideo.currentTime) ? prevVideo.currentTime : -1;
        const isVideoSwitch = Boolean(prevId && nextId && prevId !== nextId);
        sessionCleanup();
        state.pageID = nextId;
        if (isVideoSwitch && prevVideo && prevTime >= SHADOW_MAX_START_SECONDS) {
          modules.shadowResume?.markNavResetPending(nextId, prevVideo);
        }
        if (state.toolsEnabled && state.userSetting) {
          updateGlobalListeners();
          initContentFilter();
          if (isWatchPage()) {
            initWatchPage(0);
          } else {
            applySettingsHotReload();
          }
        }
        break;
      }
      case "SHINKU__saveCurrentVideo": {
        modules.player?.bookmarkVideo(msg.data?.saveRequestId || null);
        break;
      }
      case "SHINKU__channelFilterRules":
      case "SHINKU__updateChannelFilterRules": {
        state.bridgeConnected = true;
        state.channelFilterRules =
          msg.data && typeof msg.data === "object" && !Array.isArray(msg.data) ? msg.data : {};
        modules.feedFilter?.rebuildChannelRulesIndex(state.channelFilterRules);
        if (state.toolsEnabled && state.userSetting) {
          modules.feedFilter?.applyContentFilter();
          modules.feedFilter?.syncChannelFilterProofButton();
        }
        break;
      }
      case "SHINKU__scrapeSubscriptions": {
        const syncRequestId = msg.data?.syncRequestId || null;
        const scrapePromise = modules.subscriptions
          ? modules.subscriptions.scrapeSubscribedChannels()
          : Promise.reject(new Error("Subscriptions module not loaded"));
        scrapePromise
          .then(({ channels, source, diagnostics }) => {
            postToBridge("SHINKU__subscriptionsScraped", {
              syncRequestId,
              success: true,
              channels,
              source,
              diagnostics
            });
          })
          .catch((err) => {
            globalThis.SHINKU_YT_DIAG?.warn?.("subscriptions", err?.message || "Failed to read subscriptions", { stack: err?.stack });
            postToBridge("SHINKU__subscriptionsScraped", {
              syncRequestId,
              success: false,
              channels: [],
              stage: "scrape",
              error: err?.message || "Failed to read subscriptions"
            });
          });
        break;
      }
      default:
        break;
    }
  }

  function onWindowMessage(event) {
    if (event.source !== window || event.origin !== TARGET_ORIGIN) {
      return;
    }
    const msg = event.data;
    if (!msg || typeof msg.type !== "string") {
      return;
    }
    if (msg.type === "SHINKU__bridgeReady" && event.ports && event.ports[0]) {
      if (state.bridgePort) {
        return;
      }
      state.bridgePort = event.ports[0];
      state.bridgePort.onmessage = (portEvent) => handleBridgeMessage(portEvent.data);
      if (typeof state.bridgePort.start === "function") {
        state.bridgePort.start();
      }
      try {
        state.bridgePort.postMessage({ type: "SHINKU__portAck" });
      } catch (_err) {
        console.debug("[Shinku YT] portAck failed:", _err?.message || _err);
      }
      globalThis.SHINKU_YT_DIAG?.setBridgeForwarder?.((entry) => postToBridge("SHINKU__diagReport", entry));
      handleBridgeMessage(msg);
      return;
    }
    if (state.bridgePort || typeof MessageChannel === "function") {
      return;
    }
    handleBridgeMessage(msg);
  }

  function onNavigateStart() {
    modules.player?.flushVideoProgress();
    modules.shadowResume?.recordShadowProgress(true);
  }

  function onPageHide(event) {
    modules.player?.flushVideoProgress();
    modules.shadowResume?.recordShadowProgress(true);
    if (event && event.persisted) {
      return;
    }
    modules.player?.closeAudioContextOnUnload();
  }

  function teardownAll() {
    disableToolsState();
    modules.player?.detachAudioContextOnTeardown();
    if (state.bridgePort) {
      try {
        state.bridgePort.postMessage({ type: "SHINKU__contentTeardown" });
      } catch (_err) {
        console.debug("[Shinku YT] contentTeardown post skipped:", _err?.message || _err);
      }
      try {
        state.bridgePort.close?.();
      } catch (_err) {
        console.debug("[Shinku YT] bridgePort close skipped:", _err?.message || _err);
      }
      state.bridgePort = null;
    }
    window.removeEventListener("message", onWindowMessage);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("yt-navigate-start", onNavigateStart);
    try {
      delete window.__shinkuYtContentLoaded;
      delete window.__shinkuYtContentTeardown;
      delete window.__SHINKU_YT_INTERNAL;
    } catch (_err) {
      window.__shinkuYtContentLoaded = false;
      window.__shinkuYtContentTeardown = null;
      window.__SHINKU_YT_INTERNAL = null;
    }
  }

  window.__shinkuYtContentTeardown = teardownAll;
  window.addEventListener("message", onWindowMessage);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("yt-navigate-start", onNavigateStart);

  // Request settings, library, channel filter rules & shadow resume in case bridge posted before MAIN script attached
  postToBridge("SHINKU__requestSettings");
  postToBridge("SHINKU__requestLibrary");
  postToBridge("SHINKU__requestChannelFilterRules");
  postToBridge("SHINKU__requestShadowResume");
  postToBridge("SHINKU__requestPeekHidden");
})();
