/**
 * MAIN-world YouTube Tools script.
 * Handles player enhancements, static progress bar, on-player status badge,
 * seek/scroll overrides, feed filtering, and library bookmarking/sync.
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
  window.__shinkuYtContentLoaded = true;

  const TARGET_ORIGIN = window.location.origin;
  const PROGRESS_CONTAINER_ID = "staticProgress-bar-container";
  const PROGRESS_FILL_ID = "staticProgress-bar-fill";
  const ON_PLAYER_STATUS_ID = "shinku-on-player-status";
  const PLUS_BUTTON_ID = "Shinku-plus-button";
  const TRACKER_INTERVAL_MS = 15000;

  let toolsEnabled = true;
  let bridgeConnected = false;
  let bridgePort = null;
  let userSetting = null;
  let userSettingSig = "";
  let shinkuLibrary = {};
  let pageID = extractVideoId(window.location.href);
  let lastBlockedKeywordsSig = null;

  // Managed loop / timer handles
  let rafId = null;
  let trackerTimerId = null;
  let feedObserver = null;
  let feedScanTimer = null;
  let initWatchRetryTimer = null;
  let plusButtonRetryTimer = null;
  let autoNextSafetyTimer = null;
  let pendingAutoNextSaveId = null;
  let pendingAutoNextUrl = null;
  let saveAckCounter = 0;

  // Listener & per-video state
  let seekListenerAttached = false;
  let wheelListenerAttached = false;
  let scrollListenerAttached = false;
  let copyListenerAttached = false;
  let cinemaListenersAttached = false;
  let cinemaWatchObserver = null;
  let cinemaResizeObserver = null;
  let cinemaObservedPlayer = null;
  let cinemaObservedFlexy = null;
  let boundVideoEl = null;
  let endedHandledForId = null;
  let fastResumeAppliedForId = null;
  let autoPausedForId = null;
  let qualityAppliedForId = null;
  let lastAppliedQualityValue = null;
  let speedAppliedForId = null;
  let lastAppliedSpeedValue = null;
  let theaterAppliedForId = null;
  let autoplayDisabledForId = null;
  let audioTrackAppliedForId = null;
  let ambientDisabledForId = null;
  let idleCheckTimerId = null;
  let tabChannel = null;
  const tabToken = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let isReceivingTabPause = false;
  let origIsTypeSupported = null;
  let lastAppliedCodecPref = null;
  let audioCtx = null;
  let activeBoostedVideo = null;
  const hiddenCategories = new Set();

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

  function isWatchPage() {
    const path = window.location.pathname;
    return (path === "/watch" || path.startsWith("/live/")) && Boolean(pageID);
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

  function getPlayerSettings() {
    return userSetting?.["video-player-settings"] || {};
  }

  function getFrameSettings() {
    return userSetting?.["frame-removal-settings"] || {};
  }

  function getPlaylistSettings() {
    return userSetting?.["playlist-manager"] || {};
  }

  function getDistractionSettings() {
    return userSetting?.["distraction-settings"] || {};
  }

  function getThumbnailSettings() {
    return userSetting?.["thumbnail-title-settings"] || {};
  }

  function isPlayerMasterOn() {
    return toolsEnabled && Boolean(getPlayerSettings()["video-settings"]);
  }

  function isFrameMasterOn() {
    return toolsEnabled && Boolean(getFrameSettings()["frame-removal"]);
  }

  function isPlaylistMasterOn() {
    return toolsEnabled && Boolean(getPlaylistSettings()["playlist-manager"]);
  }

  function isDistractionMasterOn() {
    return toolsEnabled && Boolean(getDistractionSettings()["distraction-master"]);
  }

  function isThumbnailMasterOn() {
    return toolsEnabled && Boolean(getThumbnailSettings()["thumbnail-master"]);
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

  function postToBridge(type, data) {
    try {
      if (bridgePort) {
        bridgePort.postMessage({ type, data });
      } else {
        window.postMessage({ type, data }, TARGET_ORIGIN);
      }
    } catch (_err) {
      console.debug("[Shinku YT] postToBridge failed:", _err?.message || _err);
    }
  }

  // ---------------------------------------------------------------------------
  // Seek & Scroll Overrides
  // ---------------------------------------------------------------------------

  function getDeepActiveElement() {
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  }

  function isEditableTarget(el) {
    if (!el) return false;
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      return true;
    }
    return Boolean(el.isContentEditable);
  }

  function hijackedSeek(e) {
    if (!isPlayerMasterOn() || !isWatchPage() || isAdPlaying()) {
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) {
      return;
    }
    const composedTarget = typeof e.composedPath === "function" ? e.composedPath()[0] : null;
    if (isEditableTarget(composedTarget) || isEditableTarget(getDeepActiveElement())) {
      return;
    }
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") {
      return;
    }

    const ps = getPlayerSettings();
    let offsetSeconds = 0;

    if (e.shiftKey) {
      if (!ps["shift-seek-override-enable"]) {
        return;
      }
      offsetSeconds = Number(ps["shift-seek-override"]);
      if (!Number.isFinite(offsetSeconds) || offsetSeconds <= 0) {
        offsetSeconds = 20;
      }
    } else {
      if (!ps["seek-override-enable"]) {
        return;
      }
      offsetSeconds = Number(ps["seek-override"]);
      if (!Number.isFinite(offsetSeconds) || offsetSeconds <= 0) {
        offsetSeconds = 2;
      }
    }

    const video = getVideo();
    if (!video || !Number.isFinite(video.currentTime)) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    const delta = e.key === "ArrowRight" ? offsetSeconds : -offsetSeconds;
    const duration = Number.isFinite(video.duration) ? video.duration : Infinity;
    const target = Math.max(0, Math.min(duration, video.currentTime + delta));

    const player = getPlayer();
    if (player && typeof player.seekTo === "function") {
      player.seekTo(target, true);
    } else {
      video.currentTime = target;
    }
  }

  function handleWheelVolume(e) {
    if (!isPlayerMasterOn() || !isWatchPage()) {
      return;
    }
    const ps = getPlayerSettings();
    const allowShiftSpeed = Boolean(ps["shift-scroll-speed"]);
    const allowVolume = Boolean(ps["scroll-volume"]);
    if (e.shiftKey && allowShiftSpeed) {
      if (isAdPlaying()) return;
      const delta = e.deltaY !== 0 ? e.deltaY : e.deltaX;
      if (delta === 0) return;
      const player = getPlayer();
      if (!player || !player.contains(e.target)) return;
      const video = getVideo();
      if (!video) return;
      e.preventDefault();
      const step = 0.25;
      const direction = delta < 0 ? 1 : -1;
      const currentRate = Number.isFinite(video.playbackRate) ? video.playbackRate : 1;
      const availableRates =
        typeof player.getAvailablePlaybackRates === "function"
          ? player.getAvailablePlaybackRates()
          : null;
      const validRates = Array.isArray(availableRates)
        ? availableRates.filter((r) => typeof r === "number" && Number.isFinite(r) && r > 0)
        : [];
      const minRate = validRates.length > 0 ? Math.min(...validRates) : 0.25;
      const maxRate = Math.max(3, validRates.length > 0 ? Math.max(...validRates) : 2, currentRate);
      const nextRate = Math.max(
        minRate,
        Math.min(maxRate, Math.round((currentRate + direction * step) * 100) / 100)
      );
      if (typeof player.setPlaybackRate === "function") {
        player.setPlaybackRate(nextRate);
      }
      video.playbackRate = nextRate;
      return;
    }
    if (!allowVolume) {
      return;
    }
    if (e.deltaY === 0) {
      return;
    }
    const player = getPlayer();
    if (!player || !player.contains(e.target)) {
      return;
    }
    const video = getVideo();
    if (!video) {
      return;
    }

    e.preventDefault();
    const isUp = e.deltaY < 0;
    const key = isUp ? "ArrowUp" : "ArrowDown";
    const keyCode = isUp ? 38 : 40;

    // Pass through ArrowUp/ArrowDown to the player so YouTube adjusts volume
    // and displays its native on-screen volume feedback overlay.
    const keyEvent = new KeyboardEvent("keydown", {
      key,
      code: key,
      keyCode,
      which: keyCode,
      bubbles: true,
      cancelable: true
    });
    let handledByPlayer = false;
    if (player.dataset) {
      player.dataset.shinkuWheelKey = "1";
    }
    try {
      handledByPlayer = !player.dispatchEvent(keyEvent);
    } finally {
      if (player.dataset) {
        delete player.dataset.shinkuWheelKey;
      }
    }
    if (handledByPlayer) {
      return;
    }

    const step = 5;
    const direction = isUp ? 1 : -1;

    if (typeof player.getVolume === "function" && typeof player.setVolume === "function") {
      const current = player.getVolume();
      const next = Math.max(0, Math.min(100, current + direction * step));
      player.setVolume(next);
      if (next > 0 && typeof player.isMuted === "function" && player.isMuted()) {
        player.unMute?.();
      }
    } else {
      const next = Math.max(0, Math.min(1, video.volume + direction * (step / 100)));
      video.volume = next;
      if (next > 0 && video.muted) {
        video.muted = false;
      }
    }
  }

  function handleStickyMiniPlayerScroll() {
    syncStickyMiniPlayer();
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

  function stripTrackingFromUrlString(rawUrl) {
    try {
      const url = new URL(rawUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return rawUrl;
      }
      if (!isYouTubeHost(url.hostname)) {
        return rawUrl;
      }
      if (!url.searchParams.has("si") && !url.searchParams.has("pp")) {
        return rawUrl;
      }
      url.searchParams.delete("si");
      url.searchParams.delete("pp");
      return url.toString();
    } catch (_err) {
      return rawUrl;
    }
  }

  function stripTrackingFromText(text) {
    if (!text || typeof text !== "string" || (!text.includes("youtube.com") && !text.includes("youtu.be"))) {
      return text;
    }
    return text.replace(
      /https?:\/\/(?:www\.|m\.)?(?:youtube\.com|youtu\.be)\/[^\s<>"')]+/gi,
      (match) => stripTrackingFromUrlString(match)
    );
  }

  function handleCopyStripTracking(e) {
    if (!isThumbnailMasterOn() || !getThumbnailSettings()["strip-tracking-params"]) {
      return;
    }
    let sel = window.getSelection ? String(window.getSelection()) : "";
    if (!sel) {
      const active = document.activeElement;
      if (
        active &&
        (active.tagName === "INPUT" || active.tagName === "TEXTAREA") &&
        typeof active.selectionStart === "number" &&
        typeof active.selectionEnd === "number" &&
        active.selectionEnd > active.selectionStart
      ) {
        sel = String(active.value || "").slice(active.selectionStart, active.selectionEnd);
      }
    }
    if (!sel || (!sel.includes("youtube.com") && !sel.includes("youtu.be"))) {
      return;
    }
    const cleaned = stripTrackingFromText(sel);
    if (cleaned !== sel && e.clipboardData) {
      e.preventDefault();
      e.clipboardData.setData("text/plain", cleaned);
      const existingHtml =
        typeof e.clipboardData.getData === "function" ? e.clipboardData.getData("text/html") : "";
      if (existingHtml) {
        e.clipboardData.setData("text/html", stripTrackingFromText(existingHtml));
      }
    }
  }

  function updateGlobalListeners() {
    const ps = getPlayerSettings();
    const ts = getThumbnailSettings();
    const masterOn = isPlayerMasterOn();
    const wantSeek =
      masterOn && (Boolean(ps["seek-override-enable"]) || Boolean(ps["shift-seek-override-enable"]));
    const wantScroll =
      masterOn && (Boolean(ps["scroll-volume"]) || Boolean(ps["shift-scroll-speed"]));
    const wantStickyScroll = masterOn && Boolean(ps["sticky-mini-player"]) && isWatchPage();
    const wantCopyClean = isThumbnailMasterOn() && Boolean(ts["strip-tracking-params"]);

    if (wantSeek && !seekListenerAttached) {
      window.addEventListener("keydown", hijackedSeek, true);
      seekListenerAttached = true;
    } else if (!wantSeek && seekListenerAttached) {
      window.removeEventListener("keydown", hijackedSeek, true);
      seekListenerAttached = false;
    }

    if (wantScroll && !wheelListenerAttached) {
      window.addEventListener("wheel", handleWheelVolume, { passive: false, capture: true });
      wheelListenerAttached = true;
    } else if (!wantScroll && wheelListenerAttached) {
      window.removeEventListener("wheel", handleWheelVolume, { capture: true });
      wheelListenerAttached = false;
    }

    if (wantStickyScroll && !scrollListenerAttached) {
      window.addEventListener("scroll", handleStickyMiniPlayerScroll, { passive: true });
      scrollListenerAttached = true;
    } else if (!wantStickyScroll && scrollListenerAttached) {
      window.removeEventListener("scroll", handleStickyMiniPlayerScroll);
      scrollListenerAttached = false;
    }

    if (wantCopyClean && !copyListenerAttached) {
      document.addEventListener("copy", handleCopyStripTracking, true);
      copyListenerAttached = true;
    } else if (!wantCopyClean && copyListenerAttached) {
      document.removeEventListener("copy", handleCopyStripTracking, true);
      copyListenerAttached = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Static Progress Bar & On-Player Status Badge
  // ---------------------------------------------------------------------------

  function ensureProgressBar() {
    const ps = getPlayerSettings();
    const showBar = Boolean(ps["progress-bar"]);
    const showStatus = Boolean(ps["on-player-status"]);
    const shouldShowContainer = isPlayerMasterOn() && (showBar || showStatus) && isWatchPage();
    const existing = document.getElementById(PROGRESS_CONTAINER_ID);

    if (!shouldShowContainer) {
      if (existing) {
        existing.remove();
      }
      stopProgressBarLoop();
      return;
    }

    const player = getPlayer();
    if (!player) {
      return;
    }

    let container = existing;
    if (!container) {
      container = document.createElement("div");
      container.id = PROGRESS_CONTAINER_ID;
      Object.assign(container.style, {
        position: "absolute",
        left: "0",
        right: "0",
        top: "0",
        height: "3px",
        background: "rgba(255, 255, 255, 0.18)",
        pointerEvents: "none",
        zIndex: "40",
        overflow: "visible"
      });

      const fill = document.createElement("div");
      fill.id = PROGRESS_FILL_ID;
      Object.assign(fill.style, {
        width: "0%",
        height: "100%",
        background: "#ff0033",
        transition: "width 80ms linear",
        pointerEvents: "none"
      });

      const statusBadge = document.createElement("div");
      statusBadge.id = ON_PLAYER_STATUS_ID;
      Object.assign(statusBadge.style, {
        position: "absolute",
        right: "10px",
        top: "8px",
        padding: "2px 6px",
        borderRadius: "4px",
        background: "rgba(15, 15, 15, 0.78)",
        color: "#f1f1f1",
        fontSize: "11px",
        fontWeight: "600",
        fontFamily: "Roboto, Arial, sans-serif",
        fontVariantNumeric: "tabular-nums",
        lineHeight: "1.3",
        letterSpacing: "0.02em",
        pointerEvents: "none",
        whiteSpace: "nowrap",
        display: "none"
      });
      statusBadge.textContent = "00:00 / 00:00";

      container.appendChild(fill);
      container.appendChild(statusBadge);
      player.appendChild(container);
    } else if (!player.contains(container)) {
      player.appendChild(container);
    }

    container.style.background = showBar ? "rgba(255, 255, 255, 0.18)" : "transparent";
    const fillEl = document.getElementById(PROGRESS_FILL_ID);
    if (fillEl) {
      fillEl.style.display = showBar ? "block" : "none";
    }

    updateOnPlayerStatusVisibility();
    startProgressBarLoop();
  }

  function updateOnPlayerStatusVisibility() {
    const statusBadge = document.getElementById(ON_PLAYER_STATUS_ID);
    if (!statusBadge) return;
    const showStatus = isPlayerMasterOn() && Boolean(getPlayerSettings()["on-player-status"]);
    statusBadge.style.display = showStatus ? "block" : "none";
  }

  function syncProgressBarFrame() {
    rafId = null;
    const ps = getPlayerSettings();
    if (!isPlayerMasterOn() || (!ps["progress-bar"] && !ps["on-player-status"]) || !isWatchPage()) {
      return;
    }

    const video = getVideo();
    const fill = document.getElementById(PROGRESS_FILL_ID);
    const statusBadge = document.getElementById(ON_PLAYER_STATUS_ID);

    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) {
      if (fill && ps["progress-bar"] && fill.style.width !== "0%") {
        fill.style.width = "0%";
      }
      if (statusBadge && ps["on-player-status"]) {
        const nextText = video && video.duration === Infinity ? "LIVE" : "00:00 / 00:00";
        if (statusBadge.textContent !== nextText) {
          statusBadge.textContent = nextText;
        }
      }
      return;
    }

    const pct = Math.max(0, Math.min(100, (video.currentTime / video.duration) * 100));
    if (fill && ps["progress-bar"]) {
      const nextWidth = `${pct.toFixed(2)}%`;
      if (fill.style.width !== nextWidth) {
        fill.style.width = nextWidth;
      }
    }
    if (statusBadge && ps["on-player-status"]) {
      const nextText = `${formatTime(video.currentTime)} / ${formatTime(video.duration)}`;
      if (statusBadge.textContent !== nextText) {
        if (statusBadge.firstChild && statusBadge.firstChild.nodeType === 3 && statusBadge.childNodes.length === 1) {
          statusBadge.firstChild.nodeValue = nextText;
        } else {
          statusBadge.textContent = nextText;
        }
      }
    }

    if (!video.paused) {
      rafId = requestAnimationFrame(syncProgressBarFrame);
    }
  }

  function startProgressBarLoop() {
    stopProgressBarLoop();
    rafId = requestAnimationFrame(syncProgressBarFrame);
  }

  function stopProgressBarLoop() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Bookmark (+) Button & Library Save
  // ---------------------------------------------------------------------------

  function isVideoSaved(id) {
    return Boolean(id && shinkuLibrary && Object.prototype.hasOwnProperty.call(shinkuLibrary, id));
  }

  function updatePlusButtonState() {
    const btn = document.getElementById(PLUS_BUTTON_ID);
    if (!btn) return;
    const saved = isVideoSaved(pageID);
    btn.textContent = saved ? "✓" : "+";
    const label = saved ? "Saved in Shinku Watch Later" : "Save to Shinku Watch Later";
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.style.color = saved ? "#3ea6ff" : "#ffffff";
  }

  function areAllRightControlsMounted() {
    if (!isPlayerMasterOn() || !isWatchPage()) return true;
    const ps = getPlayerSettings();
    if (ps["button"] && !document.getElementById(PLUS_BUTTON_ID)) return false;
    if (ps["screenshot-btn"] && !document.getElementById(SCREENSHOT_BUTTON_ID)) return false;
    if (ps["loop-btn"] && !document.getElementById(LOOP_BUTTON_ID)) return false;
    return true;
  }

  function scheduleRightControlsRetry(attempt) {
    if (attempt >= 10 || plusButtonRetryTimer !== null) return;
    plusButtonRetryTimer = setTimeout(() => {
      plusButtonRetryTimer = null;
      ensurePlusButton(attempt + 1);
      ensureScreenshotButton(attempt + 1);
      ensureLoopButton(attempt + 1);
      applyAutoTheater();
      applyDisableNativeAutoplay();
      if (areAllRightControlsMounted() && plusButtonRetryTimer !== null) {
        clearTimeout(plusButtonRetryTimer);
        plusButtonRetryTimer = null;
      }
    }, 300);
  }

  function ensurePlusButton(attempt = 0) {
    const ps = getPlayerSettings();
    const shouldShow = isPlayerMasterOn() && Boolean(ps["button"]) && isWatchPage();
    const existing = document.getElementById(PLUS_BUTTON_ID);

    if (!shouldShow) {
      if (existing) {
        existing.remove();
      }
      return;
    }

    if (existing) {
      updatePlusButtonState();
      return;
    }

    const rightControls = document.querySelector("#movie_player .ytp-right-controls");
    if (!rightControls) {
      scheduleRightControlsRetry(attempt);
      return;
    }

    const btn = document.createElement("button");
    btn.id = PLUS_BUTTON_ID;
    btn.type = "button";
    btn.className = "ytp-button";
    Object.assign(btn.style, {
      fontSize: "20px",
      fontWeight: "700",
      lineHeight: "1",
      textAlign: "center",
      verticalAlign: "top",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      cursor: "pointer"
    });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      bookmarkVideo();
    });

    rightControls.insertBefore(btn, rightControls.firstChild);
    updatePlusButtonState();
  }

  function getVideoTitle() {
    const titleEl =
      document.querySelector("h1.ytd-watch-metadata yt-formatted-string") ||
      document.querySelector("ytd-watch-metadata h1 yt-formatted-string");
    if (titleEl && titleEl.textContent) {
      return titleEl.textContent.trim();
    }
    return document.title.replace(/ - YouTube$/, "").trim() || pageID || "YouTube Video";
  }

  function getChannelName() {
    const channelEl =
      document.querySelector("ytd-watch-metadata #channel-name a") ||
      document.querySelector("#owner #channel-name a");
    return channelEl && channelEl.textContent ? channelEl.textContent.trim() : "";
  }

  function bookmarkVideo(saveRequestId = null) {
    if (!toolsEnabled || !pageID) {
      if (saveRequestId) {
        postToBridge("SHINKU__saveToLibraryFailed", {
          saveRequestId,
          videoId: pageID || null
        });
      }
      return;
    }
    const video = getVideo();
    const currentTime = video && Number.isFinite(video.currentTime) ? Math.floor(video.currentTime) : 0;
    const duration = video && Number.isFinite(video.duration) ? Math.floor(video.duration) : 0;

    const channel = getChannelName();
    const entry = {
      id: pageID,
      videoId: pageID,
      title: getVideoTitle(),
      channel,
      uploader: channel || "YouTube",
      thumbnail: `https://i.ytimg.com/vi/${encodeURIComponent(pageID)}/mqdefault.jpg`,
      url: window.location.href,
      currentTime,
      duration,
      done: false,
      doneAt: null,
      updatedAt: Date.now()
    };

    shinkuLibrary = { ...shinkuLibrary, [pageID]: { ...(shinkuLibrary[pageID] || {}), ...entry } };
    updatePlusButtonState();
    postToBridge("SHINKU__saveToLibrary", {
      videoId: pageID,
      entry,
      ...(saveRequestId ? { saveRequestId } : {})
    });
  }

  // ---------------------------------------------------------------------------
  // Quality Lock, Auto-Pause, Fast Resume, Auto-Next
  // ---------------------------------------------------------------------------

  function applyQualityLock(force = false) {
    if (isAdPlaying()) {
      return;
    }
    const quality = getPlayerSettings()["quality-selection"];
    if (!isPlayerMasterOn() || !quality || quality === "off") {
      qualityAppliedForId = null;
      lastAppliedQualityValue = null;
      return;
    }
    if (!isWatchPage()) {
      return;
    }
    if (qualityAppliedForId === pageID && (!force || lastAppliedQualityValue === quality)) {
      return;
    }
    const player = getPlayer();
    if (!player) {
      return;
    }
    const playerVideoId =
      typeof player.getVideoData === "function"
        ? player.getVideoData()?.video_id
        : null;
    if (playerVideoId && pageID && playerVideoId !== pageID) {
      return;
    }

    let didApply = false;
    if (typeof player.setPlaybackQualityRange === "function") {
      player.setPlaybackQualityRange(quality, quality);
      didApply = true;
    }
    if (typeof player.setPlaybackQuality === "function") {
      player.setPlaybackQuality(quality);
      didApply = true;
    }
    if (didApply) {
      qualityAppliedForId = pageID;
      lastAppliedQualityValue = quality;
    }
  }

  function applyPlaybackSpeed(force = false) {
    if (isAdPlaying()) {
      return;
    }
    const raw = getPlayerSettings()["playback-speed"];
    if (!isPlayerMasterOn() || !raw || raw === "off") {
      if (speedAppliedForId !== null) {
        speedAppliedForId = null;
        lastAppliedSpeedValue = null;
        const player = getPlayer();
        const video = getVideo();
        if (player && typeof player.setPlaybackRate === "function") {
          player.setPlaybackRate(1);
        }
        if (video) {
          video.playbackRate = 1;
        }
      }
      return;
    }
    if (!isWatchPage()) {
      return;
    }
    if (speedAppliedForId === pageID && (!force || lastAppliedSpeedValue === raw)) {
      return;
    }
    const rate = Number(raw);
    if (!Number.isFinite(rate) || rate <= 0) {
      return;
    }
    const player = getPlayer();
    const video = getVideo();
    const playerVideoId =
      player && typeof player.getVideoData === "function"
        ? player.getVideoData()?.video_id
        : null;
    if (playerVideoId && pageID && playerVideoId !== pageID) {
      return;
    }
    let didApply = false;
    if (player && typeof player.setPlaybackRate === "function") {
      player.setPlaybackRate(rate);
      didApply = true;
    }
    if (video) {
      video.playbackRate = rate;
      didApply = true;
    }
    if (didApply) {
      speedAppliedForId = pageID;
      lastAppliedSpeedValue = raw;
    }
  }

  function applyAutoTheater() {
    if (!isPlayerMasterOn() || !getPlayerSettings()["auto-theater"] || !isWatchPage()) {
      return;
    }
    if (theaterAppliedForId === pageID) {
      return;
    }
    const watchFlexy = document.querySelector("ytd-watch-flexy");
    if (watchFlexy && watchFlexy.hasAttribute("theater")) {
      theaterAppliedForId = pageID;
      return;
    }
    const sizeBtn = document.querySelector("#movie_player .ytp-size-button");
    if (sizeBtn) {
      theaterAppliedForId = pageID;
      sizeBtn.click();
    }
  }

  function applyDisableNativeAutoplay() {
    if (!isPlayerMasterOn() || !getPlayerSettings()["disable-native-autoplay"] || !isWatchPage()) {
      return;
    }
    if (autoplayDisabledForId === pageID) {
      return;
    }
    const autonavBtn = document.querySelector("#movie_player .ytp-autonav-toggle-button");
    if (!autonavBtn) {
      return;
    }
    const ariaChecked = autonavBtn.getAttribute("aria-checked");
    if (ariaChecked !== "true" && ariaChecked !== "false") {
      return;
    }
    autoplayDisabledForId = pageID;
    if (ariaChecked === "true") {
      autonavBtn.click();
    }
  }

  const ENDSCREEN_STYLE_ID = "shinku-hide-endscreens-style";
  const DISTRACTION_STYLE_ID = "shinku-distraction-style";
  const PLAYER_COMFORT_STYLE_ID = "shinku-player-comfort-style";
  const STICKY_PLAYER_STYLE_ID = "shinku-sticky-player-style";
  const THUMBNAIL_STYLE_ID = "shinku-thumbnail-style";
  const CINEMA_BACKDROP_ID = "shinku-cinema-backdrop";
  const SCREENSHOT_BUTTON_ID = "shinku-screenshot-button";
  const LOOP_BUTTON_ID = "shinku-loop-button";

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
    if (document.head) {
      const style = document.createElement("style");
      style.id = id;
      style.textContent = cssText;
      document.head.appendChild(style);
    }
  }

  function syncEndscreenStyle() {
    const shouldHide =
      isPlayerMasterOn() && Boolean(getPlayerSettings()["hide-endscreens"]) && isWatchPage();
    upsertStyleTag(
      ENDSCREEN_STYLE_ID,
      shouldHide
        ? "#movie_player .ytp-ce-element, #movie_player .ytp-endscreen-content, #movie_player .ytp-ce-covering-overlay { display: none !important; }"
        : ""
    );
  }

  function syncDistractionStyle() {
    if (!isDistractionMasterOn()) {
      upsertStyleTag(DISTRACTION_STYLE_ID, "");
      return;
    }
    const ds = getDistractionSettings();
    const rules = [];
    if (ds["hide-home-feed"]) {
      rules.push(
        'ytd-browse[page-subtype="home"] #primary, ytd-browse[page-subtype="home"] ytd-two-column-browse-results-renderer { display: none !important; }'
      );
    }
    if (ds["hide-related-sidebar"]) {
      rules.push("#related, ytd-watch-next-secondary-results-renderer { display: none !important; }");
    }
    if (ds["hide-comments"]) {
      rules.push("#comments, ytd-comments { display: none !important; }");
    }
    if (ds["hide-live-chat"]) {
      rules.push(
        '#chat-container, #chat, ytd-live-chat-frame, ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-live-chat"], ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-live-chat-replay"], ytd-watch-flexy[live-chat-present-and-expanded] #panels-full-bleed-container { display: none !important; height: 0 !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; border: none !important; }'
      );
    }
    if (ds["hide-endscreen-wall"]) {
      rules.push(".html5-endscreen, .ytp-endscreen-content, .ytp-endscreen-paginate { display: none !important; }");
    }
    if (ds["hide-merch-tickets"]) {
      rules.push(
        "ytd-merch-shelf-renderer, ytd-ticket-shelf-renderer, #ticket-shelf, ytd-metadata-row-container-renderer #always-shown { display: none !important; }"
      );
    }
    if (ds["hide-ai-summaries"]) {
      rules.push(
        'ytd-expandable-metadata-renderer[has-magic-wand], #expandable-metadata ytd-structuring-summary-renderer, ytd-watch-metadata button[aria-label="Ask" i], ytd-watch-metadata button[aria-label^="Ask " i], #actions button[aria-label="Ask" i], #actions button[aria-label^="Ask " i], #flexible-item-buttons button[aria-label="Ask" i], #flexible-item-buttons button[aria-label^="Ask " i], ytd-video-description-transcript-section-renderer[is-ai-summary] { display: none !important; }'
      );
    }
    if (ds["hide-info-cards-watermarks"]) {
      rules.push(".ytp-cards-button, .ytp-cards-teaser, .iv-branding, .annotation { display: none !important; }");
    }
    if (ds["hide-action-buttons"]) {
      rules.push(
        '#top-level-buttons-computed ytd-button-renderer:has(a[href*="clip"]), #flexible-item-buttons ytd-button-renderer, ytd-download-button-renderer, #top-level-buttons-computed button[aria-label*="Thanks" i], #top-level-buttons-computed button[aria-label*="Clip" i], #top-level-buttons-computed button[aria-label*="Share" i] { display: none !important; }'
      );
    }
    if (ds["hide-sidebar-explore"]) {
      rules.push(
        'ytd-guide-section-renderer:has(a[href*="/feed/trending"]), ytd-guide-section-renderer:has(a[href*="/gaming"]), ytd-guide-entry-renderer:has(a[href*="/feed/trending"]), ytd-guide-entry-renderer:has(a[href*="/gaming"]), ytd-guide-entry-renderer:has(a[href*="/channel/UC-9-kyTW8ZkZNDHQJ6FgpwQ"]) { display: none !important; }'
      );
    }
    upsertStyleTag(DISTRACTION_STYLE_ID, rules.join("\n"));
  }

  function syncLiveChatRemoval() {
    if (!toolsEnabled || !isDistractionMasterOn() || !getDistractionSettings()["hide-live-chat"] || !isWatchPage()) {
      return;
    }

    // 1. Collapse any expanded live chat / replay frame so YouTube stops streaming chat & reclaims layout
    const currentVideoKey = extractVideoId(window.location.href) || window.location.pathname;
    const frames = document.querySelectorAll("ytd-live-chat-frame:not([collapsed]), #chat:not([collapsed])");
    for (const frame of frames) {
      if (frame.hasAttribute("collapsed") || frame.dataset.shinkuChatCollapsedFor === currentVideoKey) {
        continue;
      }
      const closeBtn = frame.querySelector("#show-hide-button button, #show-hide-button a, #close-button button");
      if (closeBtn && typeof closeBtn.click === "function") {
        frame.dataset.shinkuChatCollapsedFor = currentVideoKey;
        try {
          closeBtn.click();
        } catch (_err) {
          console.debug("[Shinku YT] live chat collapse click skipped:", _err?.message || _err);
        }
      }
    }

    // 2. Close expanded live-chat / live-chat-replay engagement panels (modern / theater layouts)
    const panels = document.querySelectorAll(
      'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-live-chat"][visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"], ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-live-chat-replay"][visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"]'
    );
    for (const panel of panels) {
      const closeBtn = panel.querySelector('#visibility-button button, button[aria-label*="Close" i]');
      if (closeBtn && typeof closeBtn.click === "function") {
        try {
          closeBtn.click();
        } catch (_err) {
          console.debug("[Shinku YT] live chat panel close skipped:", _err?.message || _err);
        }
      }
    }

    // 3. Clear expanded-chat layout flag on ytd-watch-flexy so theater mode reclaims full player width
    const watchFlexy = document.querySelector("ytd-watch-flexy[live-chat-present-and-expanded]");
    if (watchFlexy) {
      watchFlexy.removeAttribute("live-chat-present-and-expanded");
    }
  }

  function applyHomeToSubsRedirect() {
    const active = isDistractionMasterOn() && Boolean(getDistractionSettings()["redirect-home-to-subs"]);
    const logos = document.querySelectorAll("a#logo");
    for (const logo of logos) {
      if (active) {
        if (!logo.hasAttribute("data-shinku-orig-href")) {
          logo.setAttribute("data-shinku-orig-href", logo.getAttribute("href") || "/");
        }
        logo.setAttribute("href", "/feed/subscriptions");
      } else if (logo.hasAttribute("data-shinku-orig-href")) {
        logo.setAttribute("href", logo.getAttribute("data-shinku-orig-href"));
        logo.removeAttribute("data-shinku-orig-href");
      }
    }
    if (active && window.location.pathname === "/") {
      try {
        window.location.replace("/feed/subscriptions");
      } catch (_err) {
        console.debug("[Shinku YT] home redirect skipped:", _err?.message || _err);
      }
    }
  }

  function applyConvertShortsToWatch() {
    if (!isPlayerMasterOn() || !getPlayerSettings()["convert-shorts-to-watch"]) {
      return;
    }
    if (!window.location.pathname.startsWith("/shorts/")) {
      return;
    }
    const id = extractVideoId(window.location.href);
    if (!id) return;
    try {
      window.location.replace(`${window.location.origin}/watch?v=${encodeURIComponent(id)}`);
    } catch (_err) {
      console.debug("[Shinku YT] shorts redirect skipped:", _err?.message || _err);
    }
  }

  function syncPlayerComfortStyle() {
    const ps = getPlayerSettings();
    const disableAmbient = isPlayerMasterOn() && Boolean(ps["disable-ambient-mode"]);
    upsertStyleTag(
      PLAYER_COMFORT_STYLE_ID,
      disableAmbient ? "#cinematics, #cinematics-container { display: none !important; }" : ""
    );
    if (disableAmbient && ambientDisabledForId !== pageID) {
      const checkedItems = document.querySelectorAll(
        '.ytp-settings-menu .ytp-menuitem[aria-checked="true"]'
      );
      for (const item of checkedItems) {
        if (/ambient/i.test(item.textContent || "")) {
          item.click();
          ambientDisabledForId = pageID;
          break;
        }
      }
    }
  }

  function applyOriginalAudioTrack() {
    if (isAdPlaying()) {
      return;
    }
    if (!isPlayerMasterOn() || !getPlayerSettings()["disable-auto-dubbing"] || !isWatchPage()) {
      return;
    }
    if (audioTrackAppliedForId === pageID) return;
    const player = getPlayer();
    if (!player) return;
    const playerVideoId = player?.getVideoData?.()?.video_id;
    if (playerVideoId && pageID && playerVideoId !== pageID) return;
    const tracks =
      (typeof player.getAvailableAudioTracks === "function" && player.getAvailableAudioTracks()) ||
      null;
    if (Array.isArray(tracks) && tracks.length > 1 && typeof player.setAudioTrack === "function") {
      const original = tracks.find((t) => {
        if (!t) return false;
        const label = String(t.displayName || t.languageName || t.name || t.id || "");
        return /original/i.test(label);
      });
      if (original) {
        player.setAudioTrack(original);
        audioTrackAppliedForId = pageID;
      }
    }
  }

  function syncCodecPreference() {
    if (typeof window.MediaSource === "undefined" || typeof window.MediaSource.isTypeSupported !== "function") {
      return;
    }
    const pref = isPlayerMasterOn() ? String(getPlayerSettings()["codec-preference"] || "off") : "off";
    if (pref === "off") {
      if (origIsTypeSupported) {
        window.MediaSource.isTypeSupported = origIsTypeSupported;
        origIsTypeSupported = null;
      }
      lastAppliedCodecPref = null;
      return;
    }
    if (origIsTypeSupported && lastAppliedCodecPref === pref) {
      return;
    }
    if (!origIsTypeSupported) {
      origIsTypeSupported = window.MediaSource.isTypeSupported.bind(window.MediaSource);
    }
    const baseFn = origIsTypeSupported;
    const av1Supported = baseFn('video/mp4; codecs="av01.0.05M.08"');
    window.MediaSource.isTypeSupported = (mimeType) => {
      const lower = String(mimeType || "").toLowerCase();
      if (pref === "vp9" && lower.includes("av01")) return false;
      if (pref === "h264" && (lower.includes("av01") || lower.includes("vp9") || lower.includes("vp09"))) {
        return false;
      }
      if (pref === "av1" && av1Supported && (lower.includes("vp9") || lower.includes("vp09"))) {
        return false;
      }
      return baseFn(mimeType);
    };
    lastAppliedCodecPref = pref;
  }

  function getCinemaPlayerContainer() {
    const watchFlexy = document.querySelector("ytd-watch-flexy");
    const isTheater = Boolean(watchFlexy?.hasAttribute("theater"));
    const fullBleedEl = document.querySelector("#full-bleed-container");
    const theaterEl = document.querySelector("#player-theater-container");
    const hasMoviePlayer = (el) => Boolean(el && el.querySelector("#movie_player"));

    if (isTheater || hasMoviePlayer(fullBleedEl) || hasMoviePlayer(theaterEl)) {
      const theaterContainer =
        (hasMoviePlayer(fullBleedEl) ? fullBleedEl : null) ||
        (hasMoviePlayer(theaterEl) ? theaterEl : null) ||
        (isTheater ? fullBleedEl || theaterEl : null);
      if (theaterContainer) return theaterContainer;
    }
    return document.querySelector("#player") || getPlayer();
  }

  function isStickyMiniActive() {
    return (
      isPlayerMasterOn() &&
      Boolean(getPlayerSettings()["sticky-mini-player"]) &&
      isWatchPage() &&
      (window.scrollY || 0) > 420
    );
  }

  function updateCinemaBackdropClip(backdrop, playerContainer) {
    if (!backdrop) return;
    if (isStickyMiniActive()) {
      backdrop.style.clipPath = "";
      return;
    }
    if (!playerContainer || typeof playerContainer.getBoundingClientRect !== "function") {
      backdrop.style.clipPath = "";
      return;
    }
    const rect = playerContainer.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
    if (!rect || rect.width <= 0 || rect.height <= 0 || vw <= 0 || vh <= 0) {
      backdrop.style.clipPath = "";
      return;
    }
    const left = Math.max(0, Math.round(rect.left));
    const top = Math.max(0, Math.round(rect.top));
    const right = Math.min(vw, Math.round(rect.right));
    const bottom = Math.min(vh, Math.round(rect.bottom));
    if (right <= left || bottom <= top) {
      backdrop.style.clipPath = "";
      return;
    }
    backdrop.style.clipPath = `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${left}px ${top}px, ${right}px ${top}px, ${right}px ${bottom}px, ${left}px ${bottom}px, ${left}px ${top}px)`;
  }

  function cleanupCinemaMode() {
    const backdrop = document.getElementById(CINEMA_BACKDROP_ID);
    if (backdrop) backdrop.remove();
    if (cinemaListenersAttached) {
      window.removeEventListener("scroll", handleCinemaViewportChange);
      window.removeEventListener("resize", handleCinemaViewportChange);
      cinemaListenersAttached = false;
    }
    if (cinemaWatchObserver) {
      cinemaWatchObserver.disconnect();
      cinemaWatchObserver = null;
      cinemaObservedFlexy = null;
    }
    if (cinemaResizeObserver) {
      cinemaResizeObserver.disconnect();
      cinemaResizeObserver = null;
      cinemaObservedPlayer = null;
    }
  }

  function isCinemaFullscreen() {
    if (document.fullscreenElement) return true;
    const watchFlexy = document.querySelector("ytd-watch-flexy");
    return Boolean(watchFlexy?.hasAttribute("fullscreen"));
  }

  function handleCinemaViewportChange() {
    const active = isPlayerMasterOn() && Boolean(getPlayerSettings()["cinema-mode"]) && isWatchPage();
    if (!active) {
      cleanupCinemaMode();
      return;
    }
    const backdrop = document.getElementById(CINEMA_BACKDROP_ID);
    if (backdrop) {
      if (isCinemaFullscreen()) {
        backdrop.style.display = "none";
      } else {
        backdrop.style.display = "";
        updateCinemaBackdropClip(backdrop, getCinemaPlayerContainer());
      }
    }
  }

  function syncCinemaMode() {
    const active = isPlayerMasterOn() && Boolean(getPlayerSettings()["cinema-mode"]) && isWatchPage();
    if (!active) {
      cleanupCinemaMode();
      return;
    }

    let backdrop = document.getElementById(CINEMA_BACKDROP_ID);
    if (!backdrop && document.body) {
      backdrop = document.createElement("div");
      backdrop.id = CINEMA_BACKDROP_ID;
      Object.assign(backdrop.style, {
        position: "fixed",
        inset: "0",
        background: "rgba(0, 0, 0, 0.78)",
        pointerEvents: "none",
        zIndex: "2147483645"
      });
      document.body.appendChild(backdrop);
    }

    const watchFlexy = document.querySelector("ytd-watch-flexy");
    const playerContainer = getCinemaPlayerContainer();
    if (backdrop) {
      if (isCinemaFullscreen()) {
        backdrop.style.display = "none";
      } else {
        backdrop.style.display = "";
        updateCinemaBackdropClip(backdrop, playerContainer);
      }
    }

    if (!cinemaListenersAttached) {
      window.addEventListener("scroll", handleCinemaViewportChange, { passive: true });
      window.addEventListener("resize", handleCinemaViewportChange, { passive: true });
      cinemaListenersAttached = true;
    }

    if (watchFlexy && watchFlexy !== cinemaObservedFlexy && typeof MutationObserver === "function") {
      if (cinemaWatchObserver) cinemaWatchObserver.disconnect();
      cinemaWatchObserver = new MutationObserver(() => {
        syncCinemaMode();
      });
      cinemaWatchObserver.observe(watchFlexy, {
        attributes: true,
        attributeFilter: ["theater", "fullscreen"]
      });
      cinemaObservedFlexy = watchFlexy;
    }

    if (playerContainer && playerContainer !== cinemaObservedPlayer && typeof ResizeObserver === "function") {
      if (cinemaResizeObserver) cinemaResizeObserver.disconnect();
      cinemaResizeObserver = new ResizeObserver(() => {
        handleCinemaViewportChange();
      });
      cinemaResizeObserver.observe(playerContainer);
      cinemaObservedPlayer = playerContainer;
    }
  }

  function syncStickyMiniPlayer() {
    const active =
      isPlayerMasterOn() && Boolean(getPlayerSettings()["sticky-mini-player"]) && isWatchPage();
    const scrolled = (window.scrollY || 0) > 420;
    upsertStyleTag(
      STICKY_PLAYER_STYLE_ID,
      active && scrolled
        ? "#movie_player:not(.ytp-fullscreen) { position: fixed !important; bottom: 16px !important; right: 16px !important; width: 360px !important; height: 202px !important; z-index: 2147483646 !important; box-shadow: 0 8px 24px rgba(0,0,0,0.6) !important; border-radius: 8px !important; overflow: hidden !important; }\n#movie_player:not(.ytp-fullscreen) video.html5-main-video { width: 100% !important; height: 100% !important; left: 0 !important; top: 0 !important; object-fit: contain !important; }"
        : ""
    );
  }

  function captureVideoScreenshot() {
    const video = getVideo();
    if (!video || !video.videoWidth || !video.videoHeight) return;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) return;
      ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = dataUrl;
      a.download = `youtube-${pageID || "frame"}-${Math.floor(video.currentTime || 0)}s.png`;
      document.body?.appendChild(a);
      a.click();
      a.remove();
    } catch (_err) {
      console.debug("[Shinku YT] Screenshot skipped:", _err?.message || _err);
    }
  }

  function ensureScreenshotButton(attempt = 0) {
    const shouldShow =
      isPlayerMasterOn() && Boolean(getPlayerSettings()["screenshot-btn"]) && isWatchPage();
    const existing = document.getElementById(SCREENSHOT_BUTTON_ID);
    if (!shouldShow) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;
    const rightControls = document.querySelector("#movie_player .ytp-right-controls");
    if (!rightControls) {
      scheduleRightControlsRetry(attempt);
      return;
    }

    const btn = document.createElement("button");
    btn.id = SCREENSHOT_BUTTON_ID;
    btn.type = "button";
    btn.className = "ytp-button";
    btn.textContent = "📷";
    btn.title = "Save Screenshot Frame";
    btn.setAttribute("aria-label", "Save Screenshot Frame");
    Object.assign(btn.style, {
      fontSize: "15px",
      lineHeight: "1",
      textAlign: "center",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      cursor: "pointer"
    });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      captureVideoScreenshot();
    });
    rightControls.insertBefore(btn, rightControls.firstChild);
  }

  function updateLoopButtonVisual(btn) {
    if (!btn) return;
    const video = getVideo();
    const isLoop = Boolean(video && video.loop);
    btn.style.color = isLoop ? "#3ea6ff" : "#ffffff";
    btn.title = isLoop ? "Loop Enabled (Click to Disable)" : "Loop Video";
  }

  function ensureLoopButton(attempt = 0) {
    const shouldShow =
      isPlayerMasterOn() && Boolean(getPlayerSettings()["loop-btn"]) && isWatchPage();
    const existing = document.getElementById(LOOP_BUTTON_ID);
    if (!shouldShow) {
      if (existing) existing.remove();
      const video = getVideo();
      if (video && video.hasAttribute("data-shinku-loop-managed")) {
        video.loop = false;
        video.removeAttribute("data-shinku-loop-managed");
      }
      return;
    }
    if (existing) {
      updateLoopButtonVisual(existing);
      return;
    }
    const rightControls = document.querySelector("#movie_player .ytp-right-controls");
    if (!rightControls) {
      scheduleRightControlsRetry(attempt);
      return;
    }

    const btn = document.createElement("button");
    btn.id = LOOP_BUTTON_ID;
    btn.type = "button";
    btn.className = "ytp-button";
    btn.textContent = "🔁";
    btn.setAttribute("aria-label", "Toggle Loop Video");
    Object.assign(btn.style, {
      fontSize: "15px",
      lineHeight: "1",
      textAlign: "center",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      cursor: "pointer"
    });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const video = getVideo();
      if (!video) return;
      video.loop = !video.loop;
      video.setAttribute("data-shinku-loop-managed", "1");
      updateLoopButtonVisual(btn);
    });
    rightControls.insertBefore(btn, rightControls.firstChild);
    updateLoopButtonVisual(btn);
  }

  function disconnectVolumeBoost(video) {
    if (!video || !video.__shinkuAudioBoost) return;
    const entry = video.__shinkuAudioBoost;
    try {
      if (typeof entry.source?.disconnect === "function") {
        entry.source.disconnect();
      }
    } catch (_err) {
      console.debug("[Shinku YT] Audio source disconnect skipped:", _err?.message || _err);
    }
    try {
      if (typeof entry.gainNode?.disconnect === "function") {
        entry.gainNode.disconnect();
      }
    } catch (_err) {
      console.debug("[Shinku YT] Audio gain disconnect skipped:", _err?.message || _err);
    }
    try {
      delete video.__shinkuAudioBoost;
    } catch (_err) {
      video.__shinkuAudioBoost = null;
    }
    if (activeBoostedVideo === video) {
      activeBoostedVideo = null;
    }
  }

  function syncVolumeBoost() {
    const video = getVideo();
    if (!video) return;
    if (activeBoostedVideo && activeBoostedVideo !== video && !activeBoostedVideo.isConnected) {
      disconnectVolumeBoost(activeBoostedVideo);
    }
    const ps = getPlayerSettings();
    const enabled = isPlayerMasterOn() && Boolean(ps["volume-boost-enable"]) && isWatchPage();
    const levelPct = Number(ps["volume-boost-level"]);
    const targetGain = enabled
      ? Math.max(1, Math.min(3, (Number.isFinite(levelPct) ? levelPct : 150) / 100))
      : 1;

    let entry = video.__shinkuAudioBoost;
    if (!entry || !entry.gainNode || !entry.audioCtx) {
      if (!enabled) return;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (typeof AudioCtx !== "function") return;
      try {
        if (!audioCtx || audioCtx.state === "closed") audioCtx = new AudioCtx();
        const source = audioCtx.createMediaElementSource(video);
        const gainNode = audioCtx.createGain();
        source.connect(gainNode);
        gainNode.connect(audioCtx.destination);
        entry = { audioCtx, source, gainNode };
        Object.defineProperty(video, "__shinkuAudioBoost", {
          value: entry,
          writable: true,
          configurable: true,
          enumerable: false
        });
        activeBoostedVideo = video;
      } catch (_err) {
        console.debug("[Shinku YT] Volume boost setup skipped:", _err?.message || _err);
        return;
      }
    } else {
      if (entry.audioCtx.state === "closed") {
        return;
      }
      if (!audioCtx) audioCtx = entry.audioCtx;
      activeBoostedVideo = video;
    }
    entry.gainNode.gain.value = targetGain;
    // Once a <video> is routed through MediaElementAudioSourceNode, its audio stays
    // wired to audioCtx.destination even after boost is turned off—resume if suspended.
    const activeCtx = entry.audioCtx;
    if (activeCtx && activeCtx.state === "suspended" && typeof activeCtx.resume === "function") {
      activeCtx.resume().catch((err) => console.debug("[Shinku YT] AudioContext resume skipped:", err));
    }
  }

  function syncTabPlaybackChannel() {
    const active = isPlayerMasterOn() && Boolean(getPlayerSettings()["pause-other-tabs"]);
    if (!active) {
      if (tabChannel) {
        try {
          tabChannel.close();
        } catch (_err) {
          console.debug("[Shinku YT] BroadcastChannel close skipped:", _err?.message || _err);
        }
        tabChannel = null;
      }
      return;
    }
    if (tabChannel || typeof window.BroadcastChannel !== "function") return;
    try {
      tabChannel = new window.BroadcastChannel("shinku_yt_tab_playback");
      tabChannel.onmessage = (ev) => {
        if (!isPlayerMasterOn() || !getPlayerSettings()["pause-other-tabs"]) return;
        const data = ev?.data;
        if (!data || data.type !== "play" || data.tabToken === tabToken) return;
        const player = getPlayer();
        const video = getVideo();
        isReceivingTabPause = true;
        try {
          if (player && typeof player.pauseVideo === "function") {
            player.pauseVideo();
          } else if (video && !video.paused) {
            video.pause();
          }
        } finally {
          isReceivingTabPause = false;
        }
      };
    } catch (_err) {
      console.debug("[Shinku YT] BroadcastChannel init skipped:", _err?.message || _err);
    }
  }

  function broadcastTabPlay() {
    if (isReceivingTabPause || !tabChannel || isAdPlaying()) return;
    if (!isPlayerMasterOn() || !getPlayerSettings()["pause-other-tabs"]) return;
    try {
      tabChannel.postMessage({ type: "play", tabToken });
    } catch (_err) {
      console.debug("[Shinku YT] BroadcastChannel post skipped:", _err?.message || _err);
    }
  }

  function isDialogVisible(dialog) {
    if (!dialog || dialog.hidden || dialog.getAttribute("aria-hidden") === "true") {
      return false;
    }
    if (typeof window.getComputedStyle === "function") {
      const cs = window.getComputedStyle(dialog);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") {
        return false;
      }
    } else if (dialog.style?.display === "none") {
      return false;
    }
    return true;
  }

  function checkIdleContinueDialog() {
    if (!isPlayerMasterOn() || !getPlayerSettings()["prevent-idle-pause"]) return;
    const dialogs = document.querySelectorAll("yt-confirm-dialog-renderer, tp-yt-paper-dialog");
    for (const dialog of dialogs) {
      if (!isDialogVisible(dialog)) continue;
      const text = (dialog.textContent || "").toLowerCase();
      if (!text.includes("continue watching") && !text.includes("still watching")) continue;
      const confirmBtn = dialog.querySelector("#confirm-button button, #confirm-button");
      if (!confirmBtn) continue;
      const isConfirmDialog =
        dialog.tagName.toLowerCase() === "yt-confirm-dialog-renderer" ||
        Boolean(dialog.querySelector("yt-confirm-dialog-renderer"));
      if (!isConfirmDialog) {
        const btnLabel = (
          confirmBtn.textContent ||
          confirmBtn.getAttribute("aria-label") ||
          ""
        ).trim();
        if (!/^(yes|continue)$/i.test(btnLabel)) continue;
      }
      confirmBtn.click();
      const player = getPlayer();
      const video = getVideo();
      if (player && typeof player.playVideo === "function") {
        player.playVideo();
      } else if (video && video.paused) {
        video.play().catch((err) => console.debug("[Shinku YT] Idle resume skipped:", err));
      }
    }
  }

  function syncIdleCheckTimer() {
    const active = isPlayerMasterOn() && Boolean(getPlayerSettings()["prevent-idle-pause"]);
    if (!active) {
      if (idleCheckTimerId !== null) {
        clearInterval(idleCheckTimerId);
        idleCheckTimerId = null;
      }
      return;
    }
    if (idleCheckTimerId === null) {
      idleCheckTimerId = setInterval(checkIdleContinueDialog, 5000);
    }
  }

  function applyAutoPause() {
    if (isAdPlaying()) {
      return false;
    }
    if (!isPlayerMasterOn() || !getPlayerSettings()["pause"] || !isWatchPage()) {
      return false;
    }
    if (autoPausedForId === pageID) {
      return false;
    }
    const video = getVideo();
    if (!video) {
      return false;
    }
    // Only pause once playback has actually started (not paused); otherwise we'd
    // burn autoPausedForId before YouTube's autoplay starts playing the video.
    if (video.paused) {
      return false;
    }
    const player = getPlayer();
    const playerVideoId = player?.getVideoData?.()?.video_id;
    if (playerVideoId && pageID && playerVideoId !== pageID) {
      return false;
    }
    autoPausedForId = pageID;
    if (player && typeof player.pauseVideo === "function") {
      player.pauseVideo();
    } else if (!video.paused) {
      video.pause();
    }
    return true;
  }

  function applyFastResume() {
    if (isAdPlaying()) {
      return;
    }
    if (!isPlayerMasterOn() || !getPlayerSettings()["force-seek-to-saved"] || !isWatchPage()) {
      return;
    }
    if (fastResumeAppliedForId === pageID) {
      return;
    }
    const saved = shinkuLibrary?.[pageID];
    if (!saved || saved.done) {
      return;
    }
    const savedTime = Number(saved.currentTime);
    if (!Number.isFinite(savedTime) || savedTime <= 1) {
      return;
    }
    const video = getVideo();
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0 || video.readyState < 1) {
      return;
    }
    const player = getPlayer();
    const playerVideoId =
      player && typeof player.getVideoData === "function"
        ? player.getVideoData()?.video_id
        : null;
    if (playerVideoId && pageID && playerVideoId !== pageID) {
      return;
    }
    if (savedTime >= video.duration - 5) {
      return;
    }

    fastResumeAppliedForId = pageID;
    if (player && typeof player.seekTo === "function") {
      player.seekTo(savedTime, true);
    } else {
      video.currentTime = savedTime;
    }
  }

  function getSortedLibraryIds(library) {
    if (!library || typeof library !== "object") {
      return [];
    }
    const entries = Array.isArray(library)
      ? library
          .filter((item) => item && typeof item === "object" && (item.id || item.videoId) && !item.done)
          .map((item) => [String(item.id || item.videoId), item])
      : Object.entries(library)
          .filter(([, item]) => item && typeof item === "object" && !item.done)
          .map(([key, item]) => [String(item.id || item.videoId || key), item]);

    entries.sort(([, a], [, b]) => {
      const ta = Number(a?.updatedAt || a?.lastWatched || a?.timestamp || 0);
      const tb = Number(b?.updatedAt || b?.lastWatched || b?.timestamp || 0);
      return tb - ta;
    });

    return entries.map(([id]) => id);
  }

  function cancelPendingAutoNext() {
    if (autoNextSafetyTimer !== null) {
      clearTimeout(autoNextSafetyTimer);
      autoNextSafetyTimer = null;
    }
    pendingAutoNextSaveId = null;
    pendingAutoNextUrl = null;
  }

  function handleVideoEnded() {
    if (toolsEnabled && isWatchPage() && isHoverGuardOn()) {
      syncHoverPreviewGuards();
      clearEndscreenGuardTimer();
      endscreenGuardTimer = setTimeout(() => {
        endscreenGuardTimer = null;
        if (toolsEnabled && isHoverGuardOn()) {
          syncHoverPreviewGuards();
        }
      }, 250);
    }
    if (!isPlaylistMasterOn() || !isWatchPage() || isAdPlaying()) {
      return;
    }
    const pls = getPlaylistSettings();
    if (!pls["auto-next"] && !pls["auto-update-library"]) {
      return;
    }
    if (endedHandledForId === pageID) {
      return;
    }
    const player = getPlayer();
    const playerVideoId =
      typeof player?.getVideoData === "function" ? player.getVideoData()?.video_id : null;
    if (playerVideoId && pageID && playerVideoId !== pageID) {
      return;
    }
    endedHandledForId = pageID;

    let saveId = null;
    if (isVideoSaved(pageID)) {
      const video = getVideo();
      const duration = video && Number.isFinite(video.duration) ? Math.floor(video.duration) : 0;
      const entry = {
        ...shinkuLibrary[pageID],
        videoId: pageID,
        currentTime: duration || shinkuLibrary[pageID].currentTime || 0,
        duration: duration || shinkuLibrary[pageID].duration || 0,
        done: true,
        doneAt: Date.now(),
        updatedAt: Date.now()
      };
      shinkuLibrary[pageID] = entry;
      saveId = pls["auto-next"] && bridgeConnected ? `end_${++saveAckCounter}` : null;
      postToBridge("SHINKU__saveToLibrary", { videoId: pageID, entry, ...(saveId ? { saveId } : {}) });
    }

    if (!pls["auto-next"]) {
      return;
    }

    const keys = getSortedLibraryIds(shinkuLibrary).filter((k) => k !== pageID);
    if (keys.length === 0) {
      return;
    }

    const nextId = keys[0];
    const nextUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(nextId)}`;
    if (saveId) {
      cancelPendingAutoNext();
      const expectedId = pageID;
      pendingAutoNextSaveId = saveId;
      pendingAutoNextUrl = nextUrl;
      autoNextSafetyTimer = setTimeout(() => {
        const target = pendingAutoNextUrl;
        cancelPendingAutoNext();
        if (
          target &&
          toolsEnabled &&
          isPlaylistMasterOn() &&
          getPlaylistSettings()["auto-next"] &&
          isWatchPage() &&
          pageID === expectedId
        ) {
          window.location.assign(target);
        }
      }, 400);
      return;
    }
    window.location.assign(nextUrl);
  }

  function handleVideoMetadata() {
    applyQualityLock();
    applyPlaybackSpeed();
    applyOriginalAudioTrack();
    applyAutoTheater();
    applyDisableNativeAutoplay();
    syncVolumeBoost();
    applyFastResume();
    syncProgressBarFrame();
  }

  function handleVideoPlay() {
    const didAutoPause = applyAutoPause();
    syncVolumeBoost();
    startProgressBarLoop();
    if (!didAutoPause) {
      broadcastTabPlay();
    }
  }

  function handleVideoSeeked() {
    syncProgressBarFrame();
  }

  function handleVideoTimeUpdate() {
    if (rafId === null) {
      syncProgressBarFrame();
    }
  }

  function flushVideoProgress() {
    if (isAdPlaying()) return;
    if (!toolsEnabled || !isPlaylistMasterOn() || !isWatchPage()) return;
    const pls = getPlaylistSettings();
    if (!pls["auto-update-library"]) return;
    const video = getVideo();
    if (!video || !pageID || !isVideoSaved(pageID) || !Number.isFinite(video.currentTime)) {
      return;
    }
    const player = getPlayer();
    const playerVideoId =
      player && typeof player.getVideoData === "function"
        ? player.getVideoData()?.video_id
        : null;
    if (playerVideoId && playerVideoId !== pageID) {
      return;
    }
    const existing = shinkuLibrary[pageID];
    const savedTime = Number(existing.currentTime) || 0;
    const current = Math.floor(video.currentTime);
    const duration = Number.isFinite(video.duration) ? Math.floor(video.duration) : 0;

    if (Math.abs(current - savedTime) > 1) {
      const effectiveDuration = duration || existing.duration || 0;
      const rewoundFromDone = Boolean(existing.done) && current > 3 && (effectiveDuration <= 0 || current < effectiveDuration - 10);
      const entry = {
        ...existing,
        videoId: pageID,
        currentTime: current,
        duration: effectiveDuration,
        ...(rewoundFromDone ? { done: false, doneAt: null } : {}),
        updatedAt: Date.now()
      };
      shinkuLibrary[pageID] = entry;
      postToBridge("SHINKU__saveToLibrary", { videoId: pageID, entry });
    }
  }

  function bindVideoElement() {
    const video = getVideo();
    if (!video || video === boundVideoEl) {
      return;
    }
    unbindVideoElement();
    boundVideoEl = video;
    boundVideoEl.addEventListener("ended", handleVideoEnded);
    boundVideoEl.addEventListener("loadedmetadata", handleVideoMetadata);
    boundVideoEl.addEventListener("play", handleVideoPlay);
    boundVideoEl.addEventListener("pause", flushVideoProgress);
    boundVideoEl.addEventListener("seeked", handleVideoSeeked);
    boundVideoEl.addEventListener("timeupdate", handleVideoTimeUpdate);
  }

  function unbindVideoElement() {
    if (boundVideoEl) {
      boundVideoEl.removeEventListener("ended", handleVideoEnded);
      boundVideoEl.removeEventListener("loadedmetadata", handleVideoMetadata);
      boundVideoEl.removeEventListener("play", handleVideoPlay);
      boundVideoEl.removeEventListener("pause", flushVideoProgress);
      boundVideoEl.removeEventListener("seeked", handleVideoSeeked);
      boundVideoEl.removeEventListener("timeupdate", handleVideoTimeUpdate);
      boundVideoEl = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Video Time Tracker (Auto-Update Library every 15s)
  // ---------------------------------------------------------------------------

  function stopVideoTimeTracker() {
    if (trackerTimerId !== null) {
      clearTimeout(trackerTimerId);
      trackerTimerId = null;
    }
  }

  function scheduleVideoTimeTracker() {
    stopVideoTimeTracker();
    const pls = getPlaylistSettings();
    if (!isPlaylistMasterOn() || (!pls["auto-update-library"] && !pls["auto-next"]) || !isWatchPage()) {
      return;
    }
    trackerTimerId = setTimeout(videoTimeTracker, TRACKER_INTERVAL_MS);
  }

  function videoTimeTracker() {
    trackerTimerId = null;
    const pls = getPlaylistSettings();
    if (!isPlaylistMasterOn() || (!pls["auto-update-library"] && !pls["auto-next"]) || !isWatchPage()) {
      return;
    }

    flushVideoProgress();

    // Fallback check for video end in case player state ended without DOM event
    const video = getVideo();
    const player = getPlayer();
    if (
      (pls["auto-next"] || pls["auto-update-library"]) &&
      ((video && video.ended) || (player && typeof player.getPlayerState === "function" && player.getPlayerState() === 0))
    ) {
      handleVideoEnded();
      return;
    }

    scheduleVideoTimeTracker();
  }

  // ---------------------------------------------------------------------------
  // Feed & Frame Removal (with clean attribute-based restore on hot-reload)
  // ---------------------------------------------------------------------------

  const FEED_ITEM_SELECTOR = [
    "ytd-rich-item-renderer",
    "ytd-video-renderer",
    "ytd-grid-video-renderer",
    "ytd-compact-video-renderer",
    "ytd-reel-item-renderer",
    "ytd-rich-shelf-renderer",
    "ytd-reel-shelf-renderer",
    "ytd-rich-section-renderer",
    "ytd-shelf-renderer",
    "ytd-horizontal-card-list-renderer",
    "ytd-statement-banner-renderer",
    "ytd-radio-renderer",
    "ytd-backstage-post-thread-renderer",
    "ytd-post-renderer",
    "yt-lockup-view-model",
    "grid-shelf-view-model",
    "ytd-mini-game-card-view-model",
    "ytm-shorts-lockup-view-model",
    "ytm-shorts-lockup-view-model-v2"
  ].join(",");

  const SHELF_CONTAINER_TAGS = new Set([
    "YTD-RICH-SHELF-RENDERER",
    "YTD-REEL-SHELF-RENDERER",
    "YTD-RICH-SECTION-RENDERER",
    "YTD-SHELF-RENDERER",
    "YTD-HORIZONTAL-CARD-LIST-RENDERER",
    "GRID-SHELF-VIEW-MODEL"
  ]);

  function getShelfTitleText(el) {
    const titleEl = el.querySelector(
      "#title, #title-text, yt-shelf-header-layout h2, .yt-shelf-header-layout__title"
    );
    return (titleEl?.textContent || "").trim().toLowerCase();
  }

  function hasThumbnailBadgeText(el, targetWord) {
    const badges = el.querySelectorAll(
      "yt-thumbnail-overlay-badge-view-model, yt-thumbnail-badge-view-model, badge-shape, .badge-shape-wiz__text, ytd-thumbnail-overlay-time-status-renderer"
    );
    for (const badge of badges) {
      if ((badge.textContent || "").trim().toUpperCase() === targetWord) {
        return true;
      }
    }
    return false;
  }

  function getBlockedKeywordsList(fs) {
    return String(fs["blocked-keywords"] || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }

  function isWatchedProgressHigh(el) {
    const progressEl = el.querySelector(
      "#progress, .ytThumbnailOverlayProgressBarHostWatchedProgressBarSegment, .yt-thumbnail-overlay-progress-bar-view-model__progress-bar"
    );
    if (!progressEl || !progressEl.style || !progressEl.style.width) {
      return false;
    }
    const w = (progressEl.style.width || "").trim();
    if (!w.endsWith("%")) {
      return false;
    }
    const pct = parseFloat(w);
    return Number.isFinite(pct) && pct >= 90;
  }

  function matchesBlockedKeyword(el, keywords) {
    if (!keywords || keywords.length === 0) return false;
    const titleEl = el.querySelector(
      "#video-title, h3, .yt-lockup-metadata-view-model__title"
    );
    const channelEl = el.querySelector(
      "#channel-name a, ytd-channel-name a, #channel-name, ytd-channel-name, .yt-content-metadata-view-model__metadata-row:first-child .yt-content-metadata-view-model__metadata-text"
    );
    const combined = `${titleEl?.textContent || ""} ${channelEl?.textContent || ""}`.toLowerCase();
    if (!combined.trim()) return false;
    return keywords.some((kw) => combined.includes(kw));
  }

  function classifyFeedItem(el, blockedKeywords = [], enabledCategories = null) {
    const isCatEnabled = (cat) => !enabledCategories || Boolean(enabledCategories[cat]);
    const tag = el.tagName;
    const isShelfContainer = SHELF_CONTAINER_TAGS.has(tag);

    if (tag === "YTD-BACKSTAGE-POST-THREAD-RENDERER" || tag === "YTD-POST-RENDERER") {
      return isCatEnabled("posts") ? "posts" : null;
    }

    if (tag === "YTD-STATEMENT-BANNER-RENDERER") {
      return isCatEnabled("news-movies") ? "news-movies" : null;
    }

    if (isShelfContainer) {
      const shelfTitle = getShelfTitleText(el);
      if (
        el.hasAttribute("is-playables") ||
        el.hasAttribute("is-playable") ||
        shelfTitle.includes("playables")
      ) {
        if (isCatEnabled("playables")) return "playables";
      }
      if (
        tag === "YTD-REEL-SHELF-RENDERER" ||
        el.hasAttribute("is-shorts") ||
        shelfTitle === "shorts"
      ) {
        if (isCatEnabled("shorts")) return "shorts";
      }
      if (
        isCatEnabled("search-filler") &&
        ((window.location.pathname === "/results" && shelfTitle === "for you") ||
          shelfTitle.startsWith("people also watched") ||
          shelfTitle.startsWith("previously watched") ||
          shelfTitle.startsWith("related to your search") ||
          shelfTitle.startsWith("others searched for"))
      ) {
        return "search-filler";
      }
      if (
        isCatEnabled("news-movies") &&
        (shelfTitle.includes("breaking news") ||
          shelfTitle.includes("top news") ||
          shelfTitle.includes("movies & tv") ||
          shelfTitle.includes("primetime movies"))
      ) {
        return "news-movies";
      }
      return null;
    }

    if (
      tag === "YTD-MINI-GAME-CARD-VIEW-MODEL" ||
      el.hasAttribute("is-playables") ||
      el.hasAttribute("is-playable") ||
      Boolean(el.querySelector('ytd-mini-game-card-view-model, a[href*="/playables"]'))
    ) {
      if (isCatEnabled("playables")) return "playables";
    }

    if (
      tag === "YTD-REEL-ITEM-RENDERER" ||
      tag === "YTM-SHORTS-LOCKUP-VIEW-MODEL" ||
      tag === "YTM-SHORTS-LOCKUP-VIEW-MODEL-V2" ||
      el.hasAttribute("is-shorts") ||
      Boolean(
        el.querySelector(
          'a[href*="/shorts/"], [overlay-style="SHORTS"], ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-reel-shelf-renderer'
        )
      )
    ) {
      if (isCatEnabled("shorts")) return "shorts";
    }

    if (
      isCatEnabled("mixes") &&
      (tag === "YTD-RADIO-RENDERER" ||
        Boolean(el.querySelector('ytd-radio-renderer, a[href*="start_radio=1"], a[href*="list=RD"]')) ||
        hasThumbnailBadgeText(el, "MIX"))
    ) {
      return "mixes";
    }

    if (
      isCatEnabled("members") &&
      (Boolean(
        el.querySelector(
          '.badge-style-type-members-only, ytd-badge-supported-renderer[aria-label*="Members only" i]'
        )
      ) ||
        hasThumbnailBadgeText(el, "MEMBERS ONLY"))
    ) {
      return "members";
    }

    if (
      isCatEnabled("live") &&
      (Boolean(
        el.querySelector(
          '[overlay-style="LIVE"], .badge-style-type-live-now-alternate, ytd-badge-supported-renderer[aria-label*="LIVE" i], .yt-badge-shape--thumbnail-live, .badge-shape-wiz--thumbnail-live'
        )
      ) ||
        hasThumbnailBadgeText(el, "LIVE"))
    ) {
      return "live";
    }

    if (
      isCatEnabled("upcoming") &&
      (Boolean(el.querySelector('[overlay-style="UPCOMING"], button[aria-label*="Notify me" i]')) ||
        hasThumbnailBadgeText(el, "UPCOMING"))
    ) {
      return "upcoming";
    }

    const metaEl = el.querySelector("#metadata-line, yt-content-metadata-view-model");
    let metaText = "";
    if (metaEl) {
      if (metaEl.tagName === "YT-CONTENT-METADATA-VIEW-MODEL") {
        const allRows = metaEl.querySelectorAll(".yt-content-metadata-view-model__metadata-row");
        if (allRows.length > 0) {
          metaText = Array.from(allRows)
            .slice(1)
            .map((row) => row.textContent || "")
            .join(" ")
            .toLowerCase();
        } else {
          metaText = (metaEl.textContent || "").toLowerCase();
        }
      } else {
        metaText = (metaEl.textContent || "").toLowerCase();
      }
    }
    if (isCatEnabled("streamed") && metaText.includes("streamed ")) {
      return "streamed";
    }
    if (isCatEnabled("upcoming") && (metaText.includes("premieres") || metaText.includes("upcoming"))) {
      return "upcoming";
    }
    if (isCatEnabled("members") && metaText.includes("members only")) {
      return "members";
    }

    if (isCatEnabled("watched") && isWatchedProgressHigh(el)) {
      return "watched";
    }

    if (isCatEnabled("keyword") && matchesBlockedKeyword(el, blockedKeywords)) {
      return "keyword";
    }

    return null;
  }

  function restoreHiddenItems(category) {
    if (category) {
      if (!hiddenCategories.has(category)) {
        return;
      }
      hiddenCategories.delete(category);
    } else {
      hiddenCategories.clear();
    }
    const selector = category
      ? `[data-shinku-hidden="${category}"]`
      : "[data-shinku-hidden]";
    const hiddenEls = document.querySelectorAll(selector);
    for (const el of hiddenEls) {
      if (el.dataset && Object.prototype.hasOwnProperty.call(el.dataset, "shinkuPrevDisplay")) {
        el.style.display = el.dataset.shinkuPrevDisplay;
        delete el.dataset.shinkuPrevDisplay;
      } else {
        el.style.display = "";
      }
      el.removeAttribute("data-shinku-hidden");
    }
  }

  function applyContentFilter() {
    if (!userSetting) return;
    const fs = getFrameSettings();

    if (!isFrameMasterOn()) {
      lastBlockedKeywordsSig = null;
      restoreHiddenItems(null);
      return;
    }

    const blockedKeywords = getBlockedKeywordsList(fs);
    const blockedKeywordsSig = blockedKeywords.join("|");
    const enabledCategories = {
      shorts: Boolean(fs["shorts-removal"]),
      live: Boolean(fs["live-removal"]),
      streamed: Boolean(fs["streamed-removal"]),
      upcoming: Boolean(fs["upcoming-removal"]),
      playables: Boolean(fs["playables-removal"]),
      mixes: Boolean(fs["mixes-removal"]),
      members: Boolean(fs["members-removal"]),
      posts: Boolean(fs["posts-removal"]),
      watched: Boolean(fs["watched-removal"]),
      "search-filler": Boolean(fs["search-filler-removal"]),
      "news-movies": Boolean(fs["news-movies-removal"]),
      keyword: blockedKeywords.length > 0
    };

    // Re-evaluate keyword-hidden items only when blocked-keywords actually changed
    if (lastBlockedKeywordsSig !== null && lastBlockedKeywordsSig !== blockedKeywordsSig) {
      restoreHiddenItems("keyword");
    }
    lastBlockedKeywordsSig = blockedKeywordsSig;

    // Restore any categories that were turned off
    for (const [cat, enabled] of Object.entries(enabledCategories)) {
      if (!enabled) {
        restoreHiddenItems(cat);
      }
    }

    const items = document.querySelectorAll(FEED_ITEM_SELECTOR);
    for (const el of items) {
      if (el.hasAttribute("data-shinku-hidden")) {
        continue;
      }
      if (el.parentElement && el.parentElement.closest("[data-shinku-hidden]")) {
        continue;
      }
      const category = classifyFeedItem(el, blockedKeywords, enabledCategories);
      if (category && enabledCategories[category]) {
        if (el.dataset && !Object.prototype.hasOwnProperty.call(el.dataset, "shinkuPrevDisplay")) {
          el.dataset.shinkuPrevDisplay = el.style.display || "";
        }
        el.setAttribute("data-shinku-hidden", category);
        el.style.display = "none";
        hiddenCategories.add(category);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Thumbnail Hover-Preview Blocker (Hidden Shield Layer)
  // ---------------------------------------------------------------------------

  const HOVER_SHIELD_CLASS = "shinku-hover-shield";
  const HOVER_GUARD_STYLE_ID = "shinku-hover-guard-style";
  const HOVER_GUARD_LOCKED_CLASS = "shinku-hover-guard-locked";
  const INLINE_PREVIEW_CONTAINER_SELECTOR =
    "ytd-video-preview, #video-preview, #inline-preview-player, .ytp-inline-preview-ui, .ytp-modern-videowall-still-preview";
  const THUMBNAIL_SELECTOR =
    "ytd-thumbnail, yt-thumbnail-view-model, yt-collection-thumbnail-view-model, ytd-playlist-thumbnail";
  const PLAYER_ENDSCREEN_OVERLAY_SELECTOR =
    ".html5-endscreen, .ytp-endscreen-content, .ytp-fullscreen-grid, .ytp-fullscreen-grid-stills-container";
  const PLAYER_ENDSCREEN_STILL_SELECTOR =
    ".ytp-modern-videowall-still, .ytp-videowall-still, a.ytp-suggestion-link";
  const HOVER_GUARD_SELECTOR = `${THUMBNAIL_SELECTOR}, ${PLAYER_ENDSCREEN_STILL_SELECTOR}`;
  const CARD_SELECTOR =
    "ytd-rich-item-renderer, ytd-rich-grid-media, ytd-video-renderer, ytd-grid-video-renderer, ytd-compact-video-renderer, yt-lockup-view-model, .ytp-modern-videowall-still, .ytp-videowall-still";
  const META_CARD_SELECTOR = `${CARD_SELECTOR}, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-reel-item-renderer, ytd-playlist-video-renderer`;
  const HOVER_CAPTURE_EVENTS = [
    "pointerover",
    "pointerenter",
    "mouseover",
    "mouseenter",
    "pointermove",
    "mousemove"
  ];
  let activeHoverShield = null;
  let activeHoverTimer = null;
  let endscreenGuardTimer = null;
  let activeHoverX = 0;
  let activeHoverY = 0;
  let unlockedShieldEntry = null; // { shield, container, card }
  let hoverCaptureAttached = false;
  let isDispatchingSyntheticHover = false;

  function isInlinePreviewVideo(el) {
    if (!el || el.tagName !== "VIDEO" || typeof el.closest !== "function") {
      return false;
    }
    if (el.closest(INLINE_PREVIEW_CONTAINER_SELECTOR)) {
      return true;
    }
    if (el.closest("#movie_player") && !el.closest(PLAYER_ENDSCREEN_OVERLAY_SELECTOR)) {
      return false;
    }
    return Boolean(el.closest(THUMBNAIL_SELECTOR));
  }

  function pauseActiveInlinePreviews() {
    const videos = document.querySelectorAll(
      "ytd-video-preview video, #video-preview video, #inline-preview-player video, .ytp-inline-preview-ui video, .ytp-modern-videowall-still-preview video"
    );
    for (const v of videos) {
      if (!v.paused && typeof v.pause === "function") {
        try {
          v.pause();
        } catch (_err) {
          console.debug("[Shinku YT] Failed to pause inline preview video:", _err?.message || _err);
        }
      }
    }
  }

  function syncHoverGuardLockState() {
    const root = document.documentElement;
    if (!root) return;
    if (isHoverGuardOn()) {
      const styleTarget = document.head || root;
      const lockCss = `
html.${HOVER_GUARD_LOCKED_CLASS} ytd-video-preview,
html.${HOVER_GUARD_LOCKED_CLASS} #video-preview,
html.${HOVER_GUARD_LOCKED_CLASS} #inline-preview-player,
html.${HOVER_GUARD_LOCKED_CLASS} ytd-moving-thumbnail-renderer,
html.${HOVER_GUARD_LOCKED_CLASS} .ytp-inline-preview-ui,
html.${HOVER_GUARD_LOCKED_CLASS} .ytp-modern-videowall-still-preview {
  display: none !important;
  visibility: hidden !important;
  opacity: 0 !important;
  pointer-events: none !important;
}`;
      let styleEl = document.getElementById(HOVER_GUARD_STYLE_ID);
      if (!styleEl && styleTarget) {
        styleEl = document.createElement("style");
        styleEl.id = HOVER_GUARD_STYLE_ID;
        styleEl.textContent = lockCss;
        styleTarget.appendChild(styleEl);
      } else if (styleEl && styleEl.textContent !== lockCss) {
        styleEl.textContent = lockCss;
      }
      if (!unlockedShieldEntry) {
        root.classList.add(HOVER_GUARD_LOCKED_CLASS);
        pauseActiveInlinePreviews();
      } else {
        root.classList.remove(HOVER_GUARD_LOCKED_CLASS);
      }
    } else {
      root.classList.remove(HOVER_GUARD_LOCKED_CLASS);
      const existing = document.getElementById(HOVER_GUARD_STYLE_ID);
      if (existing) {
        existing.remove();
      }
    }
  }

  function handleInlinePreviewPlay(e) {
    if (isHoverGuardOn() && !unlockedShieldEntry && isInlinePreviewVideo(e.target)) {
      if (typeof e.target.pause === "function") {
        try {
          e.target.pause();
        } catch (_err) {
          console.debug("[Shinku YT] Failed to pause preview play event:", _err?.message || _err);
        }
      }
      e.stopImmediatePropagation();
    }
  }

  function clearEndscreenGuardTimer() {
    if (endscreenGuardTimer !== null) {
      clearTimeout(endscreenGuardTimer);
      endscreenGuardTimer = null;
    }
  }

  function showShieldHoverState(shield, delayMs) {
    if (!shield) return;
    shield.style.background = "rgba(0, 0, 0, 0.10)";
    shield.style.boxShadow = "inset 0 0 0 1px rgba(255, 255, 255, 0.18)";
    const indicator = shield.firstElementChild;
    if (!indicator) return;
    indicator.style.display = "block";
    const bar = indicator.lastElementChild;
    if (bar) {
      bar.style.transition = "none";
      bar.style.width = "0%";
      if (delayMs > 0) {
        // Force style flush so the width transition animates from 0% to 100%
        void bar.offsetWidth;
        bar.style.transition = `width ${delayMs}ms linear`;
        bar.style.width = "100%";
      } else {
        bar.style.width = "100%";
      }
    }
  }

  function hideShieldHoverState(shield) {
    if (!shield) return;
    shield.style.background = "transparent";
    shield.style.boxShadow = "none";
    const indicator = shield.firstElementChild;
    if (!indicator) return;
    indicator.style.display = "none";
    const bar = indicator.lastElementChild;
    if (bar) {
      bar.style.transition = "none";
      bar.style.width = "0%";
    }
  }

  function clearActiveHoverTimer() {
    if (activeHoverTimer !== null) {
      clearTimeout(activeHoverTimer);
      activeHoverTimer = null;
    }
    if (activeHoverShield) {
      hideShieldHoverState(activeHoverShield);
    }
    activeHoverShield = null;
  }

  function restoreUnlockedShield() {
    if (!unlockedShieldEntry) return;
    const { shield } = unlockedShieldEntry;
    unlockedShieldEntry = null;
    if (shield && shield.dataset.shinkuUnlocked === "1") {
      delete shield.dataset.shinkuUnlocked;
      shield.style.display = "block";
      shield.style.pointerEvents = "auto";
    }
    syncHoverGuardLockState();
  }

  function isPointerStillOverUnlocked(activeTarget) {
    if (!unlockedShieldEntry) return false;
    const { container, card } = unlockedShieldEntry;
    if (!container.isConnected) return false;
    if (!activeTarget) {
      return Boolean(container.matches?.(":hover") || card?.matches?.(":hover"));
    }
    const overContainer = container.contains(activeTarget);
    const overCard = Boolean(card && card.contains(activeTarget));
    const overPortal =
      typeof activeTarget.closest === "function" &&
      Boolean(
        activeTarget.closest("ytd-video-preview, .ytp-inline-preview-ui, .ytp-modern-videowall-still-preview")
      );
    return Boolean(overContainer || overCard || overPortal);
  }

  function isPointInRect(x, y, rect) {
    if (!rect || (rect.width === 0 && rect.height === 0)) return false;
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }

  function findLockedShieldForEvent(e, target) {
    if (!target || typeof target.closest !== "function") {
      return null;
    }
    if (target.closest("." + THUMB_BOOKMARK_BTN_CLASS)) {
      return null;
    }
    const directShield = target.classList?.contains(HOVER_SHIELD_CLASS)
      ? target
      : target.closest(`.${HOVER_SHIELD_CLASS}`);
    let container = directShield
      ? directShield.closest("[data-shinku-hover-guarded]") ||
        directShield.closest(HOVER_GUARD_SELECTOR) ||
        directShield.parentElement
      : target.closest("[data-shinku-hover-guarded]");

    if (!container) {
      const candidate = target.closest(HOVER_GUARD_SELECTOR);
      if (candidate) {
        attachHoverGuard(candidate);
        if (candidate.hasAttribute("data-shinku-hover-guarded")) {
          container = candidate;
        } else {
          const guardedInner = candidate.querySelector("[data-shinku-hover-guarded]");
          if (guardedInner && (guardedInner === target || guardedInner.contains(target))) {
            container = guardedInner;
          }
        }
      }
    }

    if (
      !container &&
      (e.type === "mouseenter" ||
        e.type === "pointerenter" ||
        e.type === "mouseover" ||
        e.type === "pointerover")
    ) {
      const card =
        target.closest(CARD_SELECTOR) || (target.matches?.(CARD_SELECTOR) ? target : null);
      if (card) {
        let thumb = card.querySelector("[data-shinku-hover-guarded]");
        if (!thumb && typeof e.clientX === "number" && typeof e.clientY === "number") {
          const candidate = card.querySelector(HOVER_GUARD_SELECTOR);
          if (candidate && isPointInRect(e.clientX, e.clientY, candidate.getBoundingClientRect())) {
            attachHoverGuard(candidate);
            thumb = candidate.hasAttribute("data-shinku-hover-guarded")
              ? candidate
              : candidate.querySelector("[data-shinku-hover-guarded]");
          }
        }
        if (thumb && typeof e.clientX === "number" && typeof e.clientY === "number") {
          if (isPointInRect(e.clientX, e.clientY, thumb.getBoundingClientRect())) {
            container = thumb;
          }
        }
      }
    }

    if (!container) return null;
    const shield = directShield || container.querySelector(`.${HOVER_SHIELD_CLASS}`);
    if (!shield || shield.dataset.shinkuUnlocked === "1") {
      return null;
    }
    return { shield, container };
  }

  function handleHoverCapture(e) {
    if (isDispatchingSyntheticHover) {
      return;
    }
    const target = e.target;
    if (unlockedShieldEntry && !isPointerStillOverUnlocked(target)) {
      restoreUnlockedShield();
    }
    if (
      target &&
      typeof target.closest === "function" &&
      target.closest("#m3u8-controller-host, #m3u8-minimized-host, #anilist-panel-host, #mpv-page-level-modal-host")
    ) {
      return;
    }
    const bodyCls = document.body?.classList;
    if (
      (typeof e.buttons === "number" && e.buttons !== 0) ||
      bodyCls?.contains("mpv-controller-dragging") ||
      bodyCls?.contains("mpv-anilist-dragging") ||
      bodyCls?.contains("mpv-anilist-resizing")
    ) {
      clearActiveHoverTimer();
      return;
    }

    if (!isHoverGuardOn()) {
      clearActiveHoverTimer();
      return;
    }

    const match = findLockedShieldForEvent(e, target);
    if (!match) {
      if (e.type === "mousemove" || e.type === "pointermove" || e.type === "mouseover" || e.type === "pointerover") {
        clearActiveHoverTimer();
      }
      return;
    }

    const { shield, container } = match;
    if (typeof e.clientX === "number" && typeof e.clientY === "number") {
      activeHoverX = e.clientX;
      activeHoverY = e.clientY;
    }

    if (activeHoverShield !== shield) {
      clearActiveHoverTimer();
      activeHoverShield = shield;
      const delayMs = getHoverGuardDelayMs();
      showShieldHoverState(shield, delayMs);
      activeHoverTimer = setTimeout(() => {
        activeHoverTimer = null;
        const isHiddenInLayout =
          Boolean(container.closest("[hidden], [data-shinku-hidden]")) ||
          (typeof document.body?.getClientRects === "function" &&
            document.body.getClientRects().length > 0 &&
            container.getClientRects().length === 0);
        if (!isHoverGuardOn() || !container.isConnected || activeHoverShield !== shield || isHiddenInLayout) {
          if (activeHoverShield === shield) {
            hideShieldHoverState(shield);
            activeHoverShield = null;
          }
          return;
        }
        hideShieldHoverState(shield);
        activeHoverShield = null;
        restoreUnlockedShield();
        shield.dataset.shinkuUnlocked = "1";
        shield.style.pointerEvents = "none";
        shield.style.display = "none";

        const parentCard = container.closest(CARD_SELECTOR);
        unlockedShieldEntry = { shield, container, card: parentCard };
        syncHoverGuardLockState();

        const under =
          (typeof document.elementFromPoint === "function"
            ? document.elementFromPoint(activeHoverX, activeHoverY)
            : null) ||
          container.querySelector("a#thumbnail, #mouseover-overlay, img") ||
          container;
        const hoverTarget = container.contains(under) ? under : container;
        if (parentCard && parentCard !== hoverTarget) {
          dispatchSyntheticHover(parentCard, activeHoverX, activeHoverY, true);
        }
        dispatchSyntheticHover(hoverTarget, activeHoverX, activeHoverY, false);
      }, delayMs);
    }

    e.stopImmediatePropagation();
  }

  function handlePageMouseLeave() {
    clearActiveHoverTimer();
    restoreUnlockedShield();
  }

  function handleHoverCancelEvent() {
    clearActiveHoverTimer();
    restoreUnlockedShield();
  }

  function ensureHoverCaptureListeners() {
    if (hoverCaptureAttached) return;
    for (const evtName of HOVER_CAPTURE_EVENTS) {
      window.addEventListener(evtName, handleHoverCapture, true);
    }
    window.addEventListener("scroll", handleHoverCancelEvent, { passive: true, capture: true });
    window.addEventListener("blur", handleHoverCancelEvent);
    document.addEventListener("play", handleInlinePreviewPlay, true);
    document.addEventListener("playing", handleInlinePreviewPlay, true);
    document.addEventListener("mouseleave", handlePageMouseLeave);
    document.addEventListener("visibilitychange", handleHoverCancelEvent);
    hoverCaptureAttached = true;
  }

  function removeHoverCaptureListeners() {
    if (!hoverCaptureAttached) return;
    for (const evtName of HOVER_CAPTURE_EVENTS) {
      window.removeEventListener(evtName, handleHoverCapture, true);
    }
    window.removeEventListener("scroll", handleHoverCancelEvent, { capture: true });
    window.removeEventListener("blur", handleHoverCancelEvent);
    document.removeEventListener("play", handleInlinePreviewPlay, true);
    document.removeEventListener("playing", handleInlinePreviewPlay, true);
    document.removeEventListener("mouseleave", handlePageMouseLeave);
    document.removeEventListener("visibilitychange", handleHoverCancelEvent);
    hoverCaptureAttached = false;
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

  function removeAllHoverGuards() {
    removeHoverCaptureListeners();
    clearActiveHoverTimer();
    clearEndscreenGuardTimer();
    restoreUnlockedShield();
    syncHoverGuardLockState();
    const leftovers = document.querySelectorAll(`.${HOVER_SHIELD_CLASS}`);
    for (const el of leftovers) {
      el.remove();
    }
    const hosts = document.querySelectorAll("[data-shinku-hover-host]");
    for (const host of hosts) {
      restoreInlineStyleProp(host, "position", "shinkuHoverPrevPosition");
      restoreInlineStyleProp(host, "display", "shinkuHoverPrevDisplay");
      host.removeAttribute("data-shinku-hover-host");
    }
    const containers = document.querySelectorAll("[data-shinku-hover-guarded]");
    for (const container of containers) {
      container.removeAttribute("data-shinku-hover-guarded");
      if (!container.hasAttribute("data-shinku-bm-host")) {
        restoreInlineStyleProp(container, "isolation", "shinkuPrevIsolation");
      }
      restoreInlineStyleProp(container, "position", "shinkuHoverPrevPosition");
      restoreInlineStyleProp(container, "display", "shinkuHoverPrevDisplay");
    }
  }

  function dispatchSyntheticHover(target, clientX, clientY, enterOnly = false) {
    if (!target) return;
    const MouseEvt = typeof window.MouseEvent === "function" ? window.MouseEvent : null;
    const PointerEvt = typeof window.PointerEvent === "function" ? window.PointerEvent : null;

    const commonInit = {
      clientX,
      clientY,
      view: window
    };

    const events = enterOnly
      ? [
          { Ctor: PointerEvt, type: "pointerenter", bubbles: false },
          { Ctor: MouseEvt, type: "mouseenter", bubbles: false }
        ]
      : [
          { Ctor: PointerEvt, type: "pointerover", bubbles: true },
          { Ctor: PointerEvt, type: "pointerenter", bubbles: false },
          { Ctor: MouseEvt, type: "mouseover", bubbles: true },
          { Ctor: MouseEvt, type: "mouseenter", bubbles: false },
          { Ctor: MouseEvt, type: "mousemove", bubbles: true }
        ];

    isDispatchingSyntheticHover = true;
    try {
      for (const { Ctor, type, bubbles } of events) {
        if (!Ctor) continue;
        try {
          target.dispatchEvent(new Ctor(type, { ...commonInit, bubbles, cancelable: true }));
        } catch (_err) {
          console.debug("[Shinku YT] dispatchSyntheticHover skipped:", _err?.message || _err);
        }
      }
    } finally {
      isDispatchingSyntheticHover = false;
    }
  }

  function attachHoverGuard(container) {
    if (
      !container ||
      container.hasAttribute("data-shinku-hover-guarded") ||
      container.querySelector(`.${HOVER_SHIELD_CLASS}`)
    ) {
      return;
    }
    const isInMoviePlayer = Boolean(container.closest("#movie_player"));
    const isPlayerEndscreenTile =
      Boolean(container.matches?.(PLAYER_ENDSCREEN_STILL_SELECTOR)) ||
      Boolean(container.closest(PLAYER_ENDSCREEN_OVERLAY_SELECTOR));
    if (
      (isInMoviePlayer && !isPlayerEndscreenTile) ||
      container.closest("ytd-reel-video-renderer") ||
      container.closest("[data-shinku-hidden]")
    ) {
      return;
    }
    if (
      container.matches?.(PLAYER_ENDSCREEN_STILL_SELECTOR) &&
      container.querySelector(THUMBNAIL_SELECTOR)
    ) {
      return;
    }
    if (
      container.parentElement &&
      (container.parentElement.closest(THUMBNAIL_SELECTOR) ||
        container.parentElement.closest("[data-shinku-hover-guarded]"))
    ) {
      return;
    }

    container.setAttribute("data-shinku-hover-guarded", "1");
    saveInlineStyleProp(container, "isolation", "shinkuPrevIsolation");
    container.style.isolation = "isolate";
    if (typeof window.getComputedStyle === "function") {
      const cs = window.getComputedStyle(container);
      if (cs.position === "static") {
        saveInlineStyleProp(container, "position", "shinkuHoverPrevPosition");
        container.style.position = "relative";
      }
      if (cs.display === "inline") {
        saveInlineStyleProp(container, "display", "shinkuHoverPrevDisplay");
        container.style.display = "block";
      }
    } else if (!container.style.position) {
      saveInlineStyleProp(container, "position", "shinkuHoverPrevPosition");
      container.style.position = "relative";
    }

    // Mount inside the thumbnail's own <a href> when not already wrapped by an <a>,
    // preserving native link context menus (linkUrl), middle-click, and Ctrl+click.
    let innerAnchor = null;
    if (!container.closest("a[href]")) {
      if (container.matches?.(PLAYER_ENDSCREEN_STILL_SELECTOR)) {
        const candidateAnchor = container.querySelector(
          "a.ytp-modern-videowall-still[href], a.ytp-videowall-still[href], a.ytp-suggestion-link[href], a[href]"
        );
        if (
          candidateAnchor &&
          candidateAnchor.querySelector(
            "img, .ytp-modern-videowall-still-image, .ytp-videowall-still-image"
          )
        ) {
          innerAnchor = candidateAnchor;
        }
      } else {
        innerAnchor = container.querySelector("a#thumbnail[href], a[href]");
      }
    }
    const shieldHost = innerAnchor || container;
    if (shieldHost !== container) {
      shieldHost.setAttribute("data-shinku-hover-host", "1");
      if (typeof window.getComputedStyle === "function") {
        const hostCs = window.getComputedStyle(shieldHost);
        if (hostCs.position === "static") {
          saveInlineStyleProp(shieldHost, "position", "shinkuHoverPrevPosition");
          shieldHost.style.position = "relative";
        }
        if (hostCs.display === "inline") {
          saveInlineStyleProp(shieldHost, "display", "shinkuHoverPrevDisplay");
          shieldHost.style.display = "block";
        }
      } else if (!shieldHost.style.position) {
        saveInlineStyleProp(shieldHost, "position", "shinkuHoverPrevPosition");
        shieldHost.style.position = "relative";
      }
    }

    const shield = document.createElement("div");
    shield.className = HOVER_SHIELD_CLASS;
    shield.setAttribute("aria-hidden", "true");
    Object.assign(shield.style, {
      position: "absolute",
      top: "0",
      left: "0",
      width: "100%",
      height: "100%",
      display: "block",
      zIndex: isPlayerEndscreenTile ? "100" : "20",
      background: "transparent",
      boxShadow: "none",
      borderRadius: "inherit",
      pointerEvents: "auto",
      cursor: "pointer"
    });

    const indicator = document.createElement("div");
    indicator.className = "shinku-hover-indicator";
    Object.assign(indicator.style, {
      position: "absolute",
      inset: "0",
      display: "none",
      pointerEvents: "none"
    });

    const pill = document.createElement("div");
    pill.textContent = "Preview blocked";
    Object.assign(pill.style, {
      position: "absolute",
      top: "6px",
      left: "6px",
      padding: "2px 6px",
      borderRadius: "4px",
      background: "rgba(15, 15, 15, 0.65)",
      color: "rgba(255, 255, 255, 0.85)",
      fontSize: "10px",
      fontWeight: "500",
      fontFamily: "Roboto, Arial, sans-serif",
      lineHeight: "1.3",
      letterSpacing: "0.02em",
      pointerEvents: "none"
    });

    const bar = document.createElement("div");
    Object.assign(bar.style, {
      position: "absolute",
      left: "0",
      bottom: "0",
      height: "2px",
      width: "0%",
      background: "rgba(255, 255, 255, 0.6)",
      pointerEvents: "none"
    });

    indicator.appendChild(pill);
    indicator.appendChild(bar);
    shield.appendChild(indicator);

    const cancelHoverTimer = () => {
      if (activeHoverShield === shield) {
        clearActiveHoverTimer();
      }
    };

    shield.addEventListener("mouseleave", cancelHoverTimer);

    const forwardClickIfNeeded = (e) => {
      // If shield is already inside an <a>, let clicks/middle-clicks/context menus work natively.
      if (shield.closest("a[href]")) {
        return;
      }
      const link = container.querySelector("a[href]");
      if (!link) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const MouseEvt = typeof window.MouseEvent === "function" ? window.MouseEvent : null;
      if (MouseEvt && e.type === "click" && (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey)) {
        link.dispatchEvent(
          new MouseEvt("click", {
            bubbles: true,
            cancelable: true,
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            shiftKey: e.shiftKey,
            altKey: e.altKey,
            button: e.button,
            view: window
          })
        );
      } else if (e.type === "auxclick" && e.button === 1 && link.href) {
        window.open(link.href, "_blank", "noopener");
      } else if (e.type === "auxclick" && MouseEvt) {
        link.dispatchEvent(
          new MouseEvt("auxclick", {
            bubbles: true,
            cancelable: true,
            button: e.button,
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            view: window
          })
        );
      } else {
        link.click();
      }
    };

    shield.addEventListener("click", forwardClickIfNeeded);
    shield.addEventListener("auxclick", forwardClickIfNeeded);

    shieldHost.appendChild(shield);
  }

  const THUMB_BOOKMARK_BTN_CLASS = "shinku-thumb-bookmark-btn";
  const thumbBookmarkMetaMap = new WeakMap();

  function isThumbnailBookmarkOn() {
    return isPlaylistMasterOn() && Boolean(getPlaylistSettings()["thumbnail-bookmark-btn"]);
  }

  function removeAllThumbnailBookmarkButtons() {
    const btns = document.querySelectorAll(`.${THUMB_BOOKMARK_BTN_CLASS}`);
    for (const btn of btns) {
      btn.remove();
    }
    const hosts = document.querySelectorAll("[data-shinku-bm-host]");
    for (const host of hosts) {
      host.removeAttribute("data-shinku-bm-host");
      if (!host.hasAttribute("data-shinku-hover-guarded")) {
        restoreInlineStyleProp(host, "isolation", "shinkuPrevIsolation");
      }
      restoreInlineStyleProp(host, "position", "shinkuBmPrevPosition");
    }
  }

  function extractCardMetadata(container) {
    const link =
      container.closest('a[href*="/watch"], a[href*="/shorts/"], a[href*="/live/"]') ||
      container.querySelector('a[href*="/watch"], a[href*="/shorts/"], a[href*="/live/"]') ||
      container.closest("a[href]") ||
      container.querySelector("a[href]");
    const href = link?.getAttribute("href") || "";
    let absUrl = "";
    if (href) {
      try {
        absUrl = new URL(href, window.location.origin).href;
      } catch (_err) {
        return null;
      }
    }
    const videoId = absUrl ? extractVideoId(absUrl) : null;
    if (!videoId) return null;

    const card = container.closest(META_CARD_SELECTOR) || container.parentElement;
    const titleEl = card?.querySelector(
      "#video-title, h3, .yt-lockup-metadata-view-model__title"
    );
    const isShortsCard = Boolean(
      container.closest("ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-reel-item-renderer") ||
        (card && card.matches && card.matches("ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-reel-item-renderer"))
    );
    const channelEl =
      card?.querySelector("#channel-name a, ytd-channel-name a") ||
      card?.querySelector("#channel-name, ytd-channel-name") ||
      (isShortsCard
        ? null
        : card?.querySelector(
            ".yt-content-metadata-view-model__metadata-row:first-child .yt-content-metadata-view-model__metadata-text, .yt-content-metadata-view-model__metadata-text"
          ));
    const title = titleEl?.textContent?.trim() || `YouTube Video (${videoId})`;
    const channel = channelEl?.textContent?.trim() || "";

    return {
      id: videoId,
      videoId,
      title,
      channel,
      uploader: channel || "YouTube",
      thumbnail: `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/mqdefault.jpg`,
      url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
      currentTime: 0,
      duration: 0,
      done: false,
      doneAt: null,
      updatedAt: Date.now()
    };
  }

  function updateThumbBookmarkButtonVisual(btn, videoId) {
    const saved = isVideoSaved(videoId);
    btn.textContent = saved ? "✓" : "+";
    const label = saved ? "Remove from Shinku Watch Later" : "Save to Shinku Watch Later";
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.style.color = saved ? "#3ea6ff" : "#ffffff";
  }

  function updateAllThumbnailBookmarkButtons() {
    const btns = document.querySelectorAll(`.${THUMB_BOOKMARK_BTN_CLASS}`);
    for (const btn of btns) {
      const vid = btn.dataset.shinkuVideoId;
      if (vid) updateThumbBookmarkButtonVisual(btn, vid);
    }
  }

  function attachThumbnailBookmarkButton(container) {
    if (
      !container ||
      container.closest("#movie_player") ||
      container.closest("ytd-reel-video-renderer") ||
      container.closest("[data-shinku-hidden]")
    ) {
      return;
    }
    if (container.parentElement && container.parentElement.closest(THUMBNAIL_SELECTOR)) {
      return;
    }
    const enclosingAnchor = container.closest("a[href]");
    const btnHost = enclosingAnchor
      ? container.closest(CARD_SELECTOR) || enclosingAnchor.parentElement || container
      : container;
    if (!btnHost || btnHost.tagName === "A") {
      return;
    }

    const existingBtn = btnHost.querySelector(`:scope > .${THUMB_BOOKMARK_BTN_CLASS}`);
    const meta = extractCardMetadata(container);
    if (!meta) return;

    if (existingBtn) {
      thumbBookmarkMetaMap.set(existingBtn, { container, meta });
      if (existingBtn.dataset.shinkuVideoId !== meta.videoId) {
        existingBtn.dataset.shinkuVideoId = meta.videoId;
      }
      updateThumbBookmarkButtonVisual(existingBtn, meta.videoId);
      return;
    }

    btnHost.setAttribute("data-shinku-bm-host", "1");
    saveInlineStyleProp(btnHost, "isolation", "shinkuPrevIsolation");
    btnHost.style.isolation = "isolate";
    if (typeof window.getComputedStyle === "function") {
      if (window.getComputedStyle(btnHost).position === "static") {
        saveInlineStyleProp(btnHost, "position", "shinkuBmPrevPosition");
        btnHost.style.position = "relative";
      }
    } else if (!btnHost.style.position) {
      saveInlineStyleProp(btnHost, "position", "shinkuBmPrevPosition");
      btnHost.style.position = "relative";
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = THUMB_BOOKMARK_BTN_CLASS;
    btn.dataset.shinkuVideoId = meta.videoId;
    Object.assign(btn.style, {
      position: "absolute",
      top: "6px",
      right: "6px",
      zIndex: "21",
      width: "24px",
      height: "24px",
      padding: "0",
      border: "1px solid rgba(255, 255, 255, 0.25)",
      borderRadius: "4px",
      background: "rgba(15, 15, 15, 0.78)",
      fontSize: "15px",
      fontWeight: "700",
      lineHeight: "1",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      cursor: "pointer"
    });
    updateThumbBookmarkButtonVisual(btn, meta.videoId);
    thumbBookmarkMetaMap.set(btn, { container, meta });

    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const stored = thumbBookmarkMetaMap.get(btn) || { container, meta };
      const latest = extractCardMetadata(stored.container) || stored.meta;
      if (isVideoSaved(latest.videoId)) {
        const nextLib = { ...shinkuLibrary };
        delete nextLib[latest.videoId];
        shinkuLibrary = nextLib;
        updateAllThumbnailBookmarkButtons();
        postToBridge("SHINKU__saveToLibrary", { videoId: latest.videoId, remove: true });
      } else {
        shinkuLibrary = {
          ...shinkuLibrary,
          [latest.videoId]: { ...(shinkuLibrary[latest.videoId] || {}), ...latest }
        };
        updateAllThumbnailBookmarkButtons();
        postToBridge("SHINKU__saveToLibrary", { videoId: latest.videoId, entry: latest });
      }
    });

    btnHost.appendChild(btn);
  }

  function syncThumbnailBookmarkButtons() {
    if (!userSetting) return;
    if (!isThumbnailBookmarkOn()) {
      removeAllThumbnailBookmarkButtons();
      return;
    }
    const thumbnails = document.querySelectorAll(THUMBNAIL_SELECTOR);
    for (const thumb of thumbnails) {
      attachThumbnailBookmarkButton(thumb);
    }
  }

  function syncHoverPreviewGuards() {
    if (!userSetting) return;
    if (!isHoverGuardOn()) {
      removeAllHoverGuards();
      return;
    }
    if (unlockedShieldEntry && !unlockedShieldEntry.container.isConnected) {
      restoreUnlockedShield();
    }
    ensureHoverCaptureListeners();
    syncHoverGuardLockState();
    const thumbnails = document.querySelectorAll(HOVER_GUARD_SELECTOR);
    for (const thumb of thumbnails) {
      attachHoverGuard(thumb);
    }
  }

  // ---------------------------------------------------------------------------
  // Thumbnails, Titles & Links Transforms
  // ---------------------------------------------------------------------------

  const PRESERVED_ACRONYMS = new Set([
    "NASA", "CPU", "GPU", "API", "RTX", "GTX", "AMD", "RAM", "ROM", "SSD", "HDD",
    "USB", "HDMI", "HDR", "FPS", "LED", "OLED", "LCD", "HTML", "CSS", "SQL", "PDF",
    "URL", "DNS", "VPN", "HTTP", "HTTPS", "JSON", "XML", "DIY", "FAQ", "ASMR", "POV",
    "RPG", "MMO", "DLC", "NPC", "PVP", "PVE", "USA", "FBI", "CIA", "IEEE", "ISO"
  ]);
  const ROMAN_NUMERAL_RE = /^[IVXLCDM]{2,}$/;
  const origTextNodeMap = new WeakMap();
  const cleanedTextNodeMap = new WeakMap();

  function shouldLowercaseCaps(str) {
    let letters = 0;
    let upper = 0;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str[i];
      if (ch >= "A" && ch <= "Z") {
        letters += 1;
        upper += 1;
      } else if (ch >= "a" && ch <= "z") {
        letters += 1;
      }
    }
    return letters >= 6 && upper / letters >= 0.5;
  }

  function cleanClickbaitText(str) {
    if (!str) return str;
    let cleaned = str.replace(/([!?])\1+/g, "$1");
    if (shouldLowercaseCaps(cleaned)) {
      cleaned = cleaned.replace(/\b([A-Z]{3,})\b/g, (word) => {
        if (PRESERVED_ACRONYMS.has(word) || ROMAN_NUMERAL_RE.test(word)) {
          return word;
        }
        return word.charAt(0) + word.slice(1).toLowerCase();
      });
    }
    return cleaned;
  }

  function collectTextNodes(root) {
    const nodes = [];
    if (!root) return nodes;
    if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let current = walker.nextNode();
      while (current) {
        nodes.push(current);
        current = walker.nextNode();
      }
      return nodes;
    }
    const stack = [root];
    while (stack.length > 0) {
      const n = stack.pop();
      if (!n) continue;
      if (n.nodeType === 3) {
        nodes.push(n);
      } else if (n.childNodes) {
        for (let i = n.childNodes.length - 1; i >= 0; i -= 1) {
          stack.push(n.childNodes[i]);
        }
      }
    }
    return nodes;
  }

  function syncThumbnailStyle() {
    if (!isThumbnailMasterOn()) {
      upsertStyleTag(THUMBNAIL_STYLE_ID, "");
      return;
    }
    const ts = getThumbnailSettings();
    const rules = [];
    if (ts["hide-social-counts"]) {
      rules.push(
        "#metadata-line, .yt-content-metadata-view-model__metadata-row:nth-child(2), #owner-sub-count, #info-strings { display: none !important; }"
      );
    }
    if (ts["compact-grid-density"]) {
      rules.push("ytd-rich-grid-renderer { --ytd-rich-grid-items-per-row: 5 !important; }");
    }
    upsertStyleTag(THUMBNAIL_STYLE_ID, rules.join("\n"));
  }

  function applyTitleAndThumbnailTransforms() {
    if (!userSetting) return;
    syncThumbnailStyle();

    const masterOn = isThumbnailMasterOn();
    const ts = getThumbnailSettings();
    const doCleanTitles = masterOn && Boolean(ts["clean-clickbait-titles"]);
    const doStillThumbs = masterOn && Boolean(ts["still-frame-thumbnails"]);
    const doStripTracking = masterOn && Boolean(ts["strip-tracking-params"]);

    // 1. Clean Clickbait Titles (preserve child DOM by transforming only Text nodes)
    const titleEls = document.querySelectorAll(
      "#video-title, .yt-lockup-metadata-view-model__title"
    );
    for (const el of titleEls) {
      const textNodes = collectTextNodes(el);
      if (doCleanTitles) {
        for (const node of textNodes) {
          const currentVal = node.nodeValue || "";
          const lastCleaned = cleanedTextNodeMap.has(node) ? cleanedTextNodeMap.get(node) : null;
          if (!origTextNodeMap.has(node) || (lastCleaned !== null && currentVal !== lastCleaned)) {
            origTextNodeMap.set(node, currentVal);
          }
          const orig = origTextNodeMap.get(node) || "";
          const next = cleanClickbaitText(orig);
          if (lastCleaned !== next) {
            cleanedTextNodeMap.set(node, next);
          }
          if (currentVal !== next) {
            node.nodeValue = next;
          }
        }
      } else {
        for (const node of textNodes) {
          if (origTextNodeMap.has(node)) {
            const lastCleaned = cleanedTextNodeMap.get(node);
            if (lastCleaned === undefined || node.nodeValue === lastCleaned) {
              node.nodeValue = origTextNodeMap.get(node);
            }
            origTextNodeMap.delete(node);
            cleanedTextNodeMap.delete(node);
          }
        }
      }
    }

    // 2. Replace Thumbnails with Video Stills
    const thumbImgs = document.querySelectorAll(
      "ytd-thumbnail img, yt-thumbnail-view-model img"
    );
    for (const img of thumbImgs) {
      const picture = typeof img.closest === "function" ? img.closest("picture") : null;
      if (doStillThumbs) {
        const currentSrc = img.getAttribute("src") || "";
        let isValidYtImg = false;
        if (currentSrc) {
          try {
            const parsedThumb = new URL(currentSrc, window.location.origin);
            const host = parsedThumb.hostname.toLowerCase();
            isValidYtImg = host === "i.ytimg.com" || host === "i9.ytimg.com";
          } catch (_err) {
            isValidYtImg = false;
          }
        }
        const match = isValidYtImg
          ? currentSrc.match(/\/(?:vi|vi_webp)\/([^/]+)\/(maxresdefault|hq720|hqdefault|mqdefault|sddefault)\.(jpg|webp)/i)
          : null;
        if (match) {
          const lastStill = img.getAttribute("data-shinku-still-src");
          const isRecycled = lastStill !== null && currentSrc !== lastStill;
          if (!img.hasAttribute("data-shinku-orig-src") || isRecycled) {
            img.setAttribute("data-shinku-orig-src", currentSrc);
          }
          if (img.hasAttribute("srcset")) {
            if (!img.hasAttribute("data-shinku-orig-srcset") || isRecycled) {
              img.setAttribute("data-shinku-orig-srcset", img.getAttribute("srcset") || "");
            }
            img.removeAttribute("srcset");
          } else if (isRecycled && img.hasAttribute("data-shinku-orig-srcset")) {
            img.removeAttribute("data-shinku-orig-srcset");
          }
          if (picture) {
            const sources = picture.querySelectorAll("source");
            for (const source of sources) {
              if (source.hasAttribute("srcset")) {
                if (!source.hasAttribute("data-shinku-orig-srcset") || isRecycled) {
                  source.setAttribute("data-shinku-orig-srcset", source.getAttribute("srcset") || "");
                }
                source.removeAttribute("srcset");
              } else if (isRecycled && source.hasAttribute("data-shinku-orig-srcset")) {
                source.removeAttribute("data-shinku-orig-srcset");
              }
            }
          }
          const nextSrc = `https://i.ytimg.com/vi/${encodeURIComponent(match[1])}/hq2.jpg`;
          if (lastStill !== nextSrc) {
            img.setAttribute("data-shinku-still-src", nextSrc);
          }
          if (currentSrc !== nextSrc) {
            img.setAttribute("src", nextSrc);
          }
        }
      } else {
        const lastStill = img.getAttribute("data-shinku-still-src");
        const shouldRestore = lastStill === null || img.getAttribute("src") === lastStill;
        if (img.hasAttribute("data-shinku-orig-src")) {
          if (shouldRestore) {
            img.setAttribute("src", img.getAttribute("data-shinku-orig-src"));
          }
          img.removeAttribute("data-shinku-orig-src");
          img.removeAttribute("data-shinku-still-src");
        }
        if (img.hasAttribute("data-shinku-orig-srcset")) {
          if (shouldRestore) {
            img.setAttribute("srcset", img.getAttribute("data-shinku-orig-srcset") || "");
          }
          img.removeAttribute("data-shinku-orig-srcset");
        }
        if (picture) {
          const sources = picture.querySelectorAll("source[data-shinku-orig-srcset]");
          for (const source of sources) {
            if (shouldRestore) {
              source.setAttribute("srcset", source.getAttribute("data-shinku-orig-srcset") || "");
            }
            source.removeAttribute("data-shinku-orig-srcset");
          }
        }
      }
    }

    // 3. Strip Tracking Parameters from YouTube Feed Links
    const trackedLinks = document.querySelectorAll(
      'a[href*="si="], a[href*="pp="], a[data-shinku-orig-href]'
    );
    for (const link of trackedLinks) {
      if (link.id === "logo") continue;
      if (doStripTracking) {
        const href = link.getAttribute("href") || "";
        if (!href || (!href.includes("si=") && !href.includes("pp="))) {
          if (link.hasAttribute("data-shinku-orig-href") && link.hasAttribute("data-shinku-stripped-href")) {
            const lastStripped = link.getAttribute("data-shinku-stripped-href");
            if (href !== lastStripped) {
              link.removeAttribute("data-shinku-orig-href");
              link.removeAttribute("data-shinku-stripped-href");
            }
          }
          continue;
        }
        try {
          const parsed = new URL(href, window.location.origin);
          if (!isYouTubeHost(parsed.hostname)) {
            continue;
          }
          if (parsed.searchParams.has("si") || parsed.searchParams.has("pp")) {
            link.setAttribute("data-shinku-orig-href", href);
            parsed.searchParams.delete("si");
            parsed.searchParams.delete("pp");
            const nextHref =
              href.startsWith("/") && !href.startsWith("//")
                ? `${parsed.pathname}${parsed.search}${parsed.hash}`
                : parsed.toString();
            link.setAttribute("data-shinku-stripped-href", nextHref);
            link.setAttribute("href", nextHref);
          }
        } catch (_err) {
          console.debug("[Shinku YT] Link strip skipped:", _err?.message || _err);
        }
      } else if (link.hasAttribute("data-shinku-orig-href")) {
        const lastStripped = link.getAttribute("data-shinku-stripped-href");
        if (lastStripped === null || link.getAttribute("href") === lastStripped) {
          link.setAttribute("href", link.getAttribute("data-shinku-orig-href"));
        }
        link.removeAttribute("data-shinku-orig-href");
        link.removeAttribute("data-shinku-stripped-href");
      }
    }
  }

  function scheduleContentFilter() {
    if (feedScanTimer !== null) {
      return;
    }
    feedScanTimer = setTimeout(() => {
      feedScanTimer = null;
      applyContentFilter();
      applyHomeToSubsRedirect();
      syncLiveChatRemoval();
      applyTitleAndThumbnailTransforms();
      syncHoverPreviewGuards();
      syncThumbnailBookmarkButtons();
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
    if (node.id && (node.id.startsWith("shinku-") || node.id === PLUS_BUTTON_ID || node.id === PROGRESS_CONTAINER_ID || node.id === PROGRESS_FILL_ID)) {
      return true;
    }
    if (node.classList) {
      if (
        node.classList.contains(HOVER_SHIELD_CLASS) ||
        node.classList.contains("shinku-hover-indicator") ||
        node.classList.contains(THUMB_BOOKMARK_BTN_CLASS)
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
        target.closest(`.${HOVER_SHIELD_CLASS}, .${THUMB_BOOKMARK_BTN_CLASS}, #${PROGRESS_CONTAINER_ID}, [id^="shinku-"]`)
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
    if (!toolsEnabled) {
      return;
    }
    applyConvertShortsToWatch();
    syncCodecPreference();
    if (!document.body) {
      document.addEventListener("DOMContentLoaded", initContentFilter, { once: true });
      return;
    }
    syncDistractionStyle();
    applyHomeToSubsRedirect();
    syncLiveChatRemoval();
    applyContentFilter();
    applyTitleAndThumbnailTransforms();
    syncHoverPreviewGuards();
    syncThumbnailBookmarkButtons();
    syncTabPlaybackChannel();
    syncIdleCheckTimer();
    if (feedObserver) {
      return;
    }
    feedObserver = new MutationObserver((mutations) => {
      if (
        toolsEnabled &&
        (isFrameMasterOn() ||
          isHoverGuardOn() ||
          isThumbnailBookmarkOn() ||
          isThumbnailMasterOn() ||
          isDistractionMasterOn()) &&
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
    stopProgressBarLoop();
    stopVideoTimeTracker();
    cancelPendingAutoNext();
    clearEndscreenGuardTimer();
    clearActiveHoverTimer();
    restoreUnlockedShield();
    unbindVideoElement();
    cleanupCinemaMode();

    const loopVideos = document.querySelectorAll("video[data-shinku-loop-managed]");
    for (const v of loopVideos) {
      v.loop = false;
      v.removeAttribute("data-shinku-loop-managed");
    }

    if (initWatchRetryTimer !== null) {
      clearTimeout(initWatchRetryTimer);
      initWatchRetryTimer = null;
    }
    if (plusButtonRetryTimer !== null) {
      clearTimeout(plusButtonRetryTimer);
      plusButtonRetryTimer = null;
    }
    if (feedScanTimer !== null) {
      clearTimeout(feedScanTimer);
      feedScanTimer = null;
    }

    endedHandledForId = null;
    fastResumeAppliedForId = null;
    autoPausedForId = null;
    qualityAppliedForId = null;
    lastAppliedQualityValue = null;
    speedAppliedForId = null;
    lastAppliedSpeedValue = null;
    theaterAppliedForId = null;
    autoplayDisabledForId = null;
    audioTrackAppliedForId = null;
    ambientDisabledForId = null;
  }

  function initWatchPage(attempt = 0) {
    if (initWatchRetryTimer !== null) {
      clearTimeout(initWatchRetryTimer);
      initWatchRetryTimer = null;
    }
    if (!toolsEnabled || !userSetting || !isWatchPage()) {
      return;
    }

    const player = getPlayer();
    const video = getVideo();
    const playerVideoId =
      player && typeof player.getVideoData === "function"
        ? player.getVideoData()?.video_id
        : null;
    const isStalePlayer = Boolean(playerVideoId && pageID && playerVideoId !== pageID);

    if (!player || !video || isStalePlayer) {
      if (attempt < 15) {
        initWatchRetryTimer = setTimeout(() => initWatchPage(attempt + 1), 250);
      }
      return;
    }

    bindVideoElement();
    ensureProgressBar();
    ensurePlusButton();
    ensureScreenshotButton();
    ensureLoopButton();
    syncEndscreenStyle();
    syncPlayerComfortStyle();
    syncCinemaMode();
    syncStickyMiniPlayer();
    syncLiveChatRemoval();
    applyAutoTheater();
    applyDisableNativeAutoplay();
    if (video.readyState >= 1) {
      applyQualityLock();
      applyPlaybackSpeed();
      applyOriginalAudioTrack();
      syncVolumeBoost();
      applyAutoPause();
      applyFastResume();
    }
    scheduleVideoTimeTracker();
  }

  function applySettingsHotReload() {
    updateGlobalListeners();
    applyConvertShortsToWatch();
    syncDistractionStyle();
    applyHomeToSubsRedirect();
    syncLiveChatRemoval();
    applyContentFilter();
    applyTitleAndThumbnailTransforms();
    syncHoverPreviewGuards();
    syncThumbnailBookmarkButtons();
    syncCodecPreference();
    syncTabPlaybackChannel();
    syncIdleCheckTimer();
    syncEndscreenStyle();
    syncPlayerComfortStyle();
    syncCinemaMode();
    syncStickyMiniPlayer();
    syncVolumeBoost();

    if (isWatchPage()) {
      ensureProgressBar();
      updateOnPlayerStatusVisibility();
      ensurePlusButton();
      ensureScreenshotButton();
      ensureLoopButton();
      applyQualityLock(true);
      applyPlaybackSpeed(true);
      applyOriginalAudioTrack();
      applyAutoTheater();
      applyDisableNativeAutoplay();
      scheduleVideoTimeTracker();
    } else {
      const bar = document.getElementById(PROGRESS_CONTAINER_ID);
      if (bar) bar.remove();
      const btn = document.getElementById(PLUS_BUTTON_ID);
      if (btn) btn.remove();
      ensureScreenshotButton();
      ensureLoopButton();
      applyPlaybackSpeed(true);
      stopProgressBarLoop();
      stopVideoTimeTracker();
    }
  }

  // ---------------------------------------------------------------------------
  // Bridge Message Handling & Teardown
  // ---------------------------------------------------------------------------

  function disableToolsState() {
    toolsEnabled = false;
    document.removeEventListener("DOMContentLoaded", initContentFilter);
    // Reset playback rate before sessionCleanup() clears speedAppliedForId
    applyPlaybackSpeed(true);
    sessionCleanup();
    disconnectFeedObserver();
    lastBlockedKeywordsSig = null;
    removeAllHoverGuards();
    removeAllThumbnailBookmarkButtons();
    applySettingsHotReload();
  }

  function handleBridgeMessage(msg) {
    if (!msg || typeof msg.type !== "string") {
      return;
    }

    switch (msg.type) {
      case "SHINKU__bridgeReady": {
        bridgeConnected = true;
        if (!userSetting || !toolsEnabled) {
          postToBridge("SHINKU__requestSettings");
        }
        postToBridge("SHINKU__requestLibrary");
        break;
      }
      case "SHINKU__toolsDisabled": {
        bridgeConnected = true;
        disableToolsState();
        break;
      }
      case "SHINKU__toolsEnabled": {
        bridgeConnected = true;
        toolsEnabled = true;
        if (msg.data && typeof msg.data === "object") {
          userSetting = msg.data;
          userSettingSig = JSON.stringify(userSetting);
        }
        postToBridge("SHINKU__requestLibrary");
        updateGlobalListeners();
        initContentFilter();
        applySettingsHotReload();
        if (isWatchPage()) {
          initWatchPage(0);
        }
        break;
      }
      case "SHINKU__userSetting": {
        bridgeConnected = true;
        const isFirstInit = userSetting === null;
        const nextData = msg.data || {};
        const nextSig = JSON.stringify(nextData);
        if (!isFirstInit && toolsEnabled && nextSig === userSettingSig) {
          break;
        }
        toolsEnabled = true;
        userSetting = nextData;
        userSettingSig = nextSig;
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
        bridgeConnected = true;
        const isFirstInit = userSetting === null;
        const wasDisabled = !toolsEnabled;
        const nextData = msg.data || {};
        const nextSig = JSON.stringify(nextData);
        toolsEnabled = true;
        userSetting = nextData;
        userSettingSig = nextSig;
        if (isFirstInit) {
          postToBridge("SHINKU__requestLibrary");
          updateGlobalListeners();
          initContentFilter();
          if (isWatchPage()) {
            initWatchPage(0);
          }
        } else if (wasDisabled) {
          postToBridge("SHINKU__requestLibrary");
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
        bridgeConnected = true;
        shinkuLibrary = msg.data && typeof msg.data === "object" ? msg.data : {};
        updatePlusButtonState();
        updateAllThumbnailBookmarkButtons();
        if (toolsEnabled && isWatchPage()) {
          applyFastResume();
        }
        break;
      }
      case "SHINKU__saveToLibraryAck": {
        const ackId = msg.data?.saveId;
        if (ackId && ackId === pendingAutoNextSaveId) {
          const target = pendingAutoNextUrl;
          cancelPendingAutoNext();
          if (target) {
            window.location.assign(target);
          }
        }
        break;
      }
      case "SHINKU__NEW_YOUTUBE_URL": {
        flushVideoProgress();
        const nextId = msg.videoId || msg.data?.videoId || extractVideoId(window.location.href);
        sessionCleanup();
        pageID = nextId;
        if (toolsEnabled && userSetting) {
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
        bookmarkVideo(msg.data?.saveRequestId || null);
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
      if (bridgePort) {
        return;
      }
      bridgePort = event.ports[0];
      bridgePort.onmessage = (portEvent) => handleBridgeMessage(portEvent.data);
      if (typeof bridgePort.start === "function") {
        bridgePort.start();
      }
      try {
        bridgePort.postMessage({ type: "SHINKU__portAck" });
      } catch (_err) {
        console.debug("[Shinku YT] portAck failed:", _err?.message || _err);
      }
      handleBridgeMessage(msg);
      return;
    }
    if (bridgePort || typeof MessageChannel === "function") {
      return;
    }
    handleBridgeMessage(msg);
  }

  function onPageHide(event) {
    flushVideoProgress();
    if (event && event.persisted) {
      return;
    }
    if (audioCtx && typeof audioCtx.close === "function" && audioCtx.state !== "closed") {
      audioCtx.close().catch((err) => console.debug("[Shinku YT] AudioContext close skipped:", err));
    }
  }

  function teardownAll() {
    disableToolsState();
    // Keep video.__shinkuAudioBoost & audioCtx alive across OFF->ON re-injection
    // so the same <video> element reuses its MediaElementAudioSourceNode without InvalidStateError.
    activeBoostedVideo = null;
    audioCtx = null;
    if (bridgePort) {
      try {
        bridgePort.postMessage({ type: "SHINKU__contentTeardown" });
      } catch (_err) {
        console.debug("[Shinku YT] contentTeardown post skipped:", _err?.message || _err);
      }
      try {
        bridgePort.close?.();
      } catch (_err) {
        console.debug("[Shinku YT] bridgePort close skipped:", _err?.message || _err);
      }
      bridgePort = null;
    }
    window.removeEventListener("message", onWindowMessage);
    window.removeEventListener("pagehide", onPageHide);
    try {
      delete window.__shinkuYtContentLoaded;
      delete window.__shinkuYtContentTeardown;
    } catch (_err) {
      window.__shinkuYtContentLoaded = false;
      window.__shinkuYtContentTeardown = null;
    }
  }

  window.__shinkuYtContentTeardown = teardownAll;
  window.addEventListener("message", onWindowMessage);
  window.addEventListener("pagehide", onPageHide);

  // Request settings & library in case bridge posted before MAIN script attached
  postToBridge("SHINKU__requestSettings");
  postToBridge("SHINKU__requestLibrary");
})();
