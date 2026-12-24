/**
 * Video player enhancements, static progress bar, on-player status badge,
 * seek/wheel overrides, bookmark (+)/screenshot/loop buttons, quality/speed/codec/audio
 * locks, cinema mode, sticky mini-player, volume boost, tab-sync, idle guard,
 * auto-pause, fast-resume, and auto-next for Shinku YouTube Tools (MAIN world).
 */
(function () {
  "use strict";

  const ctx = window.__SHINKU_YT_INTERNAL;
  if (!ctx) {
    return;
  }

  const { state, constants, dom, settings, bridge } = ctx;
  const {
    PROGRESS_CONTAINER_ID,
    PROGRESS_FILL_ID,
    ON_PLAYER_STATUS_ID,
    PLUS_BUTTON_ID,
    ENDSCREEN_STYLE_ID,
    PLAYER_COMFORT_STYLE_ID,
    STICKY_PLAYER_STYLE_ID,
    CINEMA_BACKDROP_ID,
    SCREENSHOT_BUTTON_ID,
    LOOP_BUTTON_ID,
    TRACKER_INTERVAL_MS
  } = constants;
  const {
    extractVideoId,
    isWatchPage,
    getPlayer,
    getVideo,
    isAdPlaying,
    isPlayerVideoMismatch,
    getVideoTitle,
    getChannelName,
    isVideoSaved,
    formatTime,
    upsertStyleTag
  } = dom;
  const {
    getPlayerSettings,
    getPlaylistSettings,
    isPlayerMasterOn,
    isPlaylistMasterOn
  } = settings;
  const { postToBridge } = bridge;

  // Managed loop / timer handles
  let rafId = null;
  let trackerTimerId = null;
  let plusButtonRetryTimer = null;
  let autoNextSafetyTimer = null;
  let pendingAutoNextSaveId = null;
  let pendingAutoNextUrl = null;
  let saveAckCounter = 0;

  // Listener & per-video state
  let seekListenerAttached = false;
  let wheelListenerAttached = false;
  let scrollListenerAttached = false;
  let cinemaListenersAttached = false;
  let cinemaWatchObserver = null;
  let cinemaResizeObserver = null;
  let cinemaObservedPlayer = null;
  let cinemaObservedFlexy = null;
  let boundVideoEl = null;
  let endedHandledForId = null;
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

  function updateListeners() {
    const ps = getPlayerSettings();
    const masterOn = isPlayerMasterOn();
    const wantSeek =
      masterOn && (Boolean(ps["seek-override-enable"]) || Boolean(ps["shift-seek-override-enable"]));
    const wantScroll =
      masterOn && (Boolean(ps["scroll-volume"]) || Boolean(ps["shift-scroll-speed"]));
    const wantStickyScroll = masterOn && Boolean(ps["sticky-mini-player"]) && isWatchPage();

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
        if (
          statusBadge.firstChild &&
          statusBadge.firstChild.nodeType === 3 &&
          statusBadge.childNodes.length === 1
        ) {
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

  function updatePlusButtonState() {
    const btn = document.getElementById(PLUS_BUTTON_ID);
    if (!btn) return;
    const saved = isVideoSaved(state.pageID);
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

  function bookmarkVideo(saveRequestId = null) {
    if (!state.toolsEnabled || !state.pageID) {
      if (saveRequestId) {
        postToBridge("SHINKU__saveToLibraryFailed", {
          saveRequestId,
          videoId: state.pageID || null
        });
      }
      return;
    }
    const video = getVideo();
    const currentTime = video && Number.isFinite(video.currentTime) ? Math.floor(video.currentTime) : 0;
    const duration = video && Number.isFinite(video.duration) ? Math.floor(video.duration) : 0;

    const channel = getChannelName();
    const entry = {
      id: state.pageID,
      videoId: state.pageID,
      title: getVideoTitle(),
      channel,
      uploader: channel || "YouTube",
      thumbnail: `https://i.ytimg.com/vi/${encodeURIComponent(state.pageID)}/mqdefault.jpg`,
      url: window.location.href,
      currentTime,
      duration,
      done: false,
      doneAt: null,
      updatedAt: Date.now()
    };

    state.shinkuLibrary = {
      ...state.shinkuLibrary,
      [state.pageID]: { ...(state.shinkuLibrary[state.pageID] || {}), ...entry }
    };
    updatePlusButtonState();
    postToBridge("SHINKU__saveToLibrary", {
      videoId: state.pageID,
      entry,
      ...(saveRequestId ? { saveRequestId } : {})
    });
  }

  // ---------------------------------------------------------------------------
  // Quality Lock, Playback Speed, Auto-Theater, Autoplay, Audio & Codec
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
    if (qualityAppliedForId === state.pageID && (!force || lastAppliedQualityValue === quality)) {
      return;
    }
    const player = getPlayer();
    if (!player) {
      return;
    }
    if (isPlayerVideoMismatch(player, false)) {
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
      qualityAppliedForId = state.pageID;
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
    if (speedAppliedForId === state.pageID && (!force || lastAppliedSpeedValue === raw)) {
      return;
    }
    const rate = Number(raw);
    if (!Number.isFinite(rate) || rate <= 0) {
      return;
    }
    const player = getPlayer();
    const video = getVideo();
    if (isPlayerVideoMismatch(player, false)) {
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
      speedAppliedForId = state.pageID;
      lastAppliedSpeedValue = raw;
    }
  }

  function applyAutoTheater() {
    if (!isPlayerMasterOn() || !getPlayerSettings()["auto-theater"] || !isWatchPage()) {
      return;
    }
    if (theaterAppliedForId === state.pageID) {
      return;
    }
    const watchFlexy = document.querySelector("ytd-watch-flexy");
    if (watchFlexy && watchFlexy.hasAttribute("theater")) {
      theaterAppliedForId = state.pageID;
      return;
    }
    const sizeBtn = document.querySelector("#movie_player .ytp-size-button");
    if (sizeBtn) {
      theaterAppliedForId = state.pageID;
      sizeBtn.click();
    }
  }

  function applyDisableNativeAutoplay() {
    if (!isPlayerMasterOn() || !getPlayerSettings()["disable-native-autoplay"] || !isWatchPage()) {
      return;
    }
    if (autoplayDisabledForId === state.pageID) {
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
    autoplayDisabledForId = state.pageID;
    if (ariaChecked === "true") {
      autonavBtn.click();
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
    if (disableAmbient && ambientDisabledForId !== state.pageID) {
      const checkedItems = document.querySelectorAll(
        '.ytp-settings-menu .ytp-menuitem[aria-checked="true"]'
      );
      for (const item of checkedItems) {
        if (/ambient/i.test(item.textContent || "")) {
          item.click();
          ambientDisabledForId = state.pageID;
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
    if (audioTrackAppliedForId === state.pageID) return;
    const player = getPlayer();
    if (!player) return;
    if (isPlayerVideoMismatch(player, false)) return;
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
        audioTrackAppliedForId = state.pageID;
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

  // ---------------------------------------------------------------------------
  // Cinema Mode & Sticky Mini-Player
  // ---------------------------------------------------------------------------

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

  // ---------------------------------------------------------------------------
  // Screenshot & Loop Buttons
  // ---------------------------------------------------------------------------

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
      a.download = `youtube-${state.pageID || "frame"}-${Math.floor(video.currentTime || 0)}s.png`;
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

  // ---------------------------------------------------------------------------
  // Volume Boost, Tab Playback Sync & Idle Dialog Guard
  // ---------------------------------------------------------------------------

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

  function closeAudioContextOnUnload() {
    if (audioCtx && typeof audioCtx.close === "function" && audioCtx.state !== "closed") {
      audioCtx.close().catch((err) => console.debug("[Shinku YT] AudioContext close skipped:", err));
    }
  }

  function detachAudioContextOnTeardown() {
    // Keep video.__shinkuAudioBoost & audioCtx alive across OFF->ON re-injection
    // so the same <video> element reuses its MediaElementAudioSourceNode without InvalidStateError.
    activeBoostedVideo = null;
    audioCtx = null;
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

  // ---------------------------------------------------------------------------
  // Auto-Pause, Fast Resume, Auto-Next & Video Lifecycle
  // ---------------------------------------------------------------------------

  function applyAutoPause() {
    if (isAdPlaying()) {
      return false;
    }
    if (!isPlayerMasterOn() || !getPlayerSettings()["pause"] || !isWatchPage()) {
      return false;
    }
    if (autoPausedForId === state.pageID) {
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
    if (isPlayerVideoMismatch(player, false)) {
      return false;
    }
    autoPausedForId = state.pageID;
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
    if (state.fastResumeAppliedForId === state.pageID) {
      return;
    }
    const saved = state.shinkuLibrary?.[state.pageID];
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
    if (isPlayerVideoMismatch(player, false)) {
      return;
    }
    if (savedTime >= video.duration - 5) {
      return;
    }

    state.fastResumeAppliedForId = state.pageID;
    ctx.modules.shadowResume?.removeShadowResumeToast();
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

  function handleSaveToLibraryAck(ackId) {
    if (ackId && ackId === pendingAutoNextSaveId) {
      const target = pendingAutoNextUrl;
      cancelPendingAutoNext();
      if (target) {
        window.location.assign(target);
      }
    }
  }

  function handleVideoEnded() {
    ctx.modules.shadowResume?.recordShadowProgress(true);
    ctx.modules.hoverGuard?.onVideoEnded();
    if (!isPlaylistMasterOn() || !isWatchPage() || isAdPlaying()) {
      return;
    }
    const pls = getPlaylistSettings();
    if (!pls["auto-next"] && !pls["auto-update-library"]) {
      return;
    }
    if (endedHandledForId === state.pageID) {
      return;
    }
    const player = getPlayer();
    if (isPlayerVideoMismatch(player, false)) {
      return;
    }
    endedHandledForId = state.pageID;

    let saveId = null;
    if (isVideoSaved(state.pageID)) {
      const video = getVideo();
      const duration = video && Number.isFinite(video.duration) ? Math.floor(video.duration) : 0;
      const entry = {
        ...state.shinkuLibrary[state.pageID],
        videoId: state.pageID,
        currentTime: duration || state.shinkuLibrary[state.pageID].currentTime || 0,
        duration: duration || state.shinkuLibrary[state.pageID].duration || 0,
        done: true,
        doneAt: Date.now(),
        updatedAt: Date.now()
      };
      state.shinkuLibrary[state.pageID] = entry;
      saveId = pls["auto-next"] && state.bridgeConnected ? `end_${++saveAckCounter}` : null;
      postToBridge("SHINKU__saveToLibrary", {
        videoId: state.pageID,
        entry,
        ...(saveId ? { saveId } : {})
      });
    }

    if (!pls["auto-next"]) {
      return;
    }

    const keys = getSortedLibraryIds(state.shinkuLibrary).filter((k) => k !== state.pageID);
    if (keys.length === 0) {
      return;
    }

    const nextId = keys[0];
    const nextUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(nextId)}`;
    if (saveId) {
      cancelPendingAutoNext();
      const expectedId = state.pageID;
      pendingAutoNextSaveId = saveId;
      pendingAutoNextUrl = nextUrl;
      autoNextSafetyTimer = setTimeout(() => {
        const target = pendingAutoNextUrl;
        cancelPendingAutoNext();
        if (
          target &&
          state.toolsEnabled &&
          isPlaylistMasterOn() &&
          getPlaylistSettings()["auto-next"] &&
          isWatchPage() &&
          state.pageID === expectedId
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
    ctx.modules.shadowResume?.clearNavResetIfReady();
    ctx.modules.shadowResume?.applyShadowResume();
    syncProgressBarFrame();
  }

  function handleVideoPlay() {
    const didAutoPause = applyAutoPause();
    if (!ctx.modules.shadowResume?.isCheckedForCurrentPage()) {
      ctx.modules.shadowResume?.applyShadowResume();
    }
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
    if (!ctx.modules.shadowResume?.isCheckedForCurrentPage()) {
      ctx.modules.shadowResume?.applyShadowResume();
    }
    if (rafId === null) {
      syncProgressBarFrame();
    }
  }

  function flushVideoProgress() {
    if (isAdPlaying()) return;
    if (!state.toolsEnabled || !isPlaylistMasterOn() || !isWatchPage()) return;
    const pls = getPlaylistSettings();
    if (!pls["auto-update-library"]) return;
    const video = getVideo();
    if (!video || !state.pageID || !isVideoSaved(state.pageID) || !Number.isFinite(video.currentTime)) {
      return;
    }
    const player = getPlayer();
    if (isPlayerVideoMismatch(player, false)) {
      return;
    }
    const existing = state.shinkuLibrary[state.pageID];
    const savedTime = Number(existing.currentTime) || 0;
    const current = Math.floor(video.currentTime);
    const duration = Number.isFinite(video.duration) ? Math.floor(video.duration) : 0;

    if (Math.abs(current - savedTime) > 1) {
      const effectiveDuration = duration || existing.duration || 0;
      const rewoundFromDone =
        Boolean(existing.done) &&
        current > 3 &&
        (effectiveDuration <= 0 || current < effectiveDuration - 10);
      const entry = {
        ...existing,
        videoId: state.pageID,
        currentTime: current,
        duration: effectiveDuration,
        ...(rewoundFromDone ? { done: false, doneAt: null } : {}),
        updatedAt: Date.now()
      };
      state.shinkuLibrary[state.pageID] = entry;
      postToBridge("SHINKU__saveToLibrary", { videoId: state.pageID, entry });
    }
  }

  function handleVideoPause() {
    flushVideoProgress();
    ctx.modules.shadowResume?.recordShadowProgress(true);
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
    boundVideoEl.addEventListener("pause", handleVideoPause);
    boundVideoEl.addEventListener("seeked", handleVideoSeeked);
    boundVideoEl.addEventListener("timeupdate", handleVideoTimeUpdate);
  }

  function unbindVideoElement() {
    if (boundVideoEl) {
      boundVideoEl.removeEventListener("ended", handleVideoEnded);
      boundVideoEl.removeEventListener("loadedmetadata", handleVideoMetadata);
      boundVideoEl.removeEventListener("play", handleVideoPlay);
      boundVideoEl.removeEventListener("pause", handleVideoPause);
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
      ((video && video.ended) ||
        (player && typeof player.getPlayerState === "function" && player.getPlayerState() === 0))
    ) {
      handleVideoEnded();
      return;
    }

    scheduleVideoTimeTracker();
  }

  function initWatchControls(video) {
    bindVideoElement();
    ensureProgressBar();
    ensurePlusButton();
    ensureScreenshotButton();
    ensureLoopButton();
    syncEndscreenStyle();
    syncPlayerComfortStyle();
    syncCinemaMode();
    syncStickyMiniPlayer();
    applyAutoTheater();
    applyDisableNativeAutoplay();
    if (video && video.readyState >= 1) {
      applyQualityLock();
      applyPlaybackSpeed();
      applyOriginalAudioTrack();
      syncVolumeBoost();
      applyAutoPause();
      applyFastResume();
    }
    scheduleVideoTimeTracker();
  }

  function onHotReload() {
    applyConvertShortsToWatch();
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

  function resetSessionState() {
    stopProgressBarLoop();
    stopVideoTimeTracker();
    cancelPendingAutoNext();
    unbindVideoElement();
    cleanupCinemaMode();

    const loopVideos = document.querySelectorAll("video[data-shinku-loop-managed]");
    for (const v of loopVideos) {
      v.loop = false;
      v.removeAttribute("data-shinku-loop-managed");
    }

    if (plusButtonRetryTimer !== null) {
      clearTimeout(plusButtonRetryTimer);
      plusButtonRetryTimer = null;
    }

    endedHandledForId = null;
    state.fastResumeAppliedForId = null;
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

  ctx.modules.player = {
    updateListeners,
    updatePlusButtonState,
    bookmarkVideo,
    applyPlaybackSpeed,
    applyConvertShortsToWatch,
    syncCodecPreference,
    syncTabPlaybackChannel,
    syncIdleCheckTimer,
    applyFastResume,
    flushVideoProgress,
    handleSaveToLibraryAck,
    closeAudioContextOnUnload,
    detachAudioContextOnTeardown,
    initWatchControls,
    onHotReload,
    resetSessionState
  };
})();
