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
  const SHADOW_RESUME_TOAST_ID = "shinku-shadow-resume-toast";
  const TRACKER_INTERVAL_MS = 15000;
  const SHADOW_TRACKER_INTERVAL_MS = 10000;
  const SHADOW_MIN_RECORD_SECONDS = 15;
  const SHADOW_MAX_START_SECONDS = 10;
  const SHADOW_DEFAULT_COMPLETE_PERCENT = 95;
  const SHADOW_DEFAULT_COMPLETE_REMAINING_SECONDS = 20;
  const SHADOW_DEFAULT_COMPLETED_RETENTION_DAYS = 3;

  let toolsEnabled = true;
  let bridgeConnected = false;
  let bridgePort = null;
  let userSetting = null;
  let userSettingSig = "";
  let shinkuLibrary = {};
  let shinkuShadowResume = {};
  let shadowResumeLoaded = false;
  let shadowResumeCheckedForId = null;
  let shadowLastRecordedTime = -1;
  let shadowLastRecordedId = null;
  let shadowTrackerTimerId = null;
  let shadowToastTimerId = null;
  let shadowAdObserver = null;
  let shadowAdObservedPlayer = null;
  let shadowAwaitNavResetForId = null;
  let shadowAwaitNavPrevVideoEl = null;
  let channelFilterRules = {};
  let channelRulesIndex = null;
  let lastChannelRulesSig = null;
  let pageID = extractVideoId(window.location.href);
  let lastBlockedKeywordsSig = null;
  let lastDurationFilterSig = null;
  let peekHidden = false;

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

  function getShadowResumeSettings() {
    return userSetting?.["shadow-resume-settings"] || {};
  }

  function isShadowResumeMasterOn() {
    const s = getShadowResumeSettings();
    return toolsEnabled && s["shadow-resume-master"] !== false;
  }

  function isShadowWatchPage() {
    return window.location.pathname === "/watch" && Boolean(pageID);
  }

  function isLiveStreamWatchPage() {
    const video = getVideo();
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) {
      return true;
    }
    const player = getPlayer();
    if (player && typeof player.getVideoData === "function") {
      const vd = player.getVideoData();
      if (vd && vd.isLive) return true;
    }
    if (player && player.querySelector(".ytp-live")) {
      return true;
    }
    return false;
  }

  function hasExplicitUrlTimestamp() {
    try {
      const url = new URL(window.location.href);
      if (
        url.searchParams.has("t") ||
        url.searchParams.has("start") ||
        url.searchParams.has("time_continue")
      ) {
        return true;
      }
      if (/(?:^|[#&])t=\d+/i.test(url.hash || "")) {
        return true;
      }
    } catch (_err) {
      return false;
    }
    return false;
  }

  function formatShadowTimestamp(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function removeShadowResumeToast() {
    if (shadowToastTimerId !== null) {
      clearTimeout(shadowToastTimerId);
      shadowToastTimerId = null;
    }
    const existing = document.getElementById(SHADOW_RESUME_TOAST_ID);
    if (existing) {
      existing.remove();
    }
  }

  function isShadowResumeToastOpen() {
    return Boolean(document.getElementById(SHADOW_RESUME_TOAST_ID));
  }

  function disconnectShadowAdWatcher() {
    if (shadowAdObserver) {
      shadowAdObserver.disconnect();
      shadowAdObserver = null;
    }
    shadowAdObservedPlayer = null;
  }

  function ensureShadowAdWatcher() {
    const player = getPlayer();
    if (!player || typeof MutationObserver !== "function") {
      return;
    }
    if (shadowAdObserver && shadowAdObservedPlayer === player) {
      return;
    }
    disconnectShadowAdWatcher();
    shadowAdObservedPlayer = player;
    let wasAd = isAdPlaying();
    shadowAdObserver = new MutationObserver(() => {
      const nowAd = isAdPlaying();
      if (!nowAd && wasAd) {
        applyShadowResume();
        if (
          shadowResumeCheckedForId === pageID ||
          !isShadowResumeMasterOn() ||
          !isShadowWatchPage()
        ) {
          disconnectShadowAdWatcher();
        }
      }
      wasAd = nowAd;
    });
    shadowAdObserver.observe(player, { attributes: true, attributeFilter: ["class"] });
  }

  function isShadowPlayerMismatch(player) {
    if (!player || typeof player.getVideoData !== "function") {
      return false;
    }
    const vd = player.getVideoData();
    const playerVideoId =
      vd && typeof vd.video_id === "string" && vd.video_id ? vd.video_id : null;
    if (!playerVideoId) {
      return true;
    }
    return Boolean(pageID && playerVideoId !== pageID);
  }

  function isAwaitingShadowNavReset(video) {
    if (shadowAwaitNavResetForId !== pageID) {
      return false;
    }
    if (!video) {
      return true;
    }
    const swappedEl = shadowAwaitNavPrevVideoEl && video !== shadowAwaitNavPrevVideoEl;
    const resetNearStart =
      Number.isFinite(video.currentTime) && video.currentTime < SHADOW_MAX_START_SECONDS;
    if (swappedEl || resetNearStart) {
      shadowAwaitNavResetForId = null;
      shadowAwaitNavPrevVideoEl = null;
      return false;
    }
    return true;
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

  function showShadowResumeToast(videoId, targetSeconds) {
    removeShadowResumeToast();
    const host = getPlayer() || document.body;
    if (!host) return;

    const toast = document.createElement("div");
    toast.id = SHADOW_RESUME_TOAST_ID;
    toast.setAttribute("data-shinku-own", "true");
    toast.style.cssText = [
      "position:absolute",
      "bottom:64px",
      "left:16px",
      "z-index:2147483640",
      "display:flex",
      "align-items:center",
      "gap:8px",
      "padding:8px 12px",
      "border-radius:8px",
      "background:rgba(15,15,18,0.92)",
      "color:#fff",
      "border:1px solid rgba(255,255,255,0.18)",
      "box-shadow:0 4px 16px rgba(0,0,0,0.45)",
      "font-family:Roboto,Arial,sans-serif",
      "font-size:13px"
    ].join(";");

    const label = document.createElement("span");
    label.textContent = `Resume at ${formatShadowTimestamp(targetSeconds)}?`;

    const resumeBtn = document.createElement("button");
    resumeBtn.type = "button";
    resumeBtn.textContent = "Resume";
    resumeBtn.style.cssText =
      "padding:4px 10px;border:none;border-radius:4px;background:#5865f2;color:#fff;font-size:12px;font-weight:600;cursor:pointer;";
    resumeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (pageID === videoId) {
        seekToTimestamp(targetSeconds);
      }
      removeShadowResumeToast();
    });

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.textContent = "Dismiss";
    dismissBtn.style.cssText =
      "padding:4px 8px;border:1px solid rgba(255,255,255,0.22);border-radius:4px;background:transparent;color:#ccc;font-size:12px;cursor:pointer;";
    dismissBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      removeShadowResumeToast();
    });

    toast.append(label, resumeBtn, dismissBtn);
    host.appendChild(toast);

    shadowToastTimerId = setTimeout(() => {
      removeShadowResumeToast();
    }, 15000);
  }

  function hasActiveLibraryResume(videoId) {
    if (!videoId) return false;
    if (fastResumeAppliedForId === videoId) return true;
    if (!isPlayerMasterOn() || !getPlayerSettings()["force-seek-to-saved"]) return false;
    const saved = shinkuLibrary?.[videoId];
    return Boolean(saved && !saved.done && Number(saved.currentTime) > 1);
  }

  function parseFiniteNumber(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : Number.NaN;
    if (typeof raw === "string" && raw.trim() !== "") {
      const n = Number(raw);
      return Number.isFinite(n) ? n : Number.NaN;
    }
    return Number.NaN;
  }

  function getShadowCompletionConfig(cfg) {
    const parsedPct = parseFiniteNumber(cfg["shadow-resume-complete-percent"]);
    const completePercent = Number.isFinite(parsedPct)
      ? Math.min(100, Math.max(50, parsedPct))
      : SHADOW_DEFAULT_COMPLETE_PERCENT;
    const parsedRem = parseFiniteNumber(cfg["shadow-resume-complete-remaining-sec"]);
    const completeRemainingSec = Number.isFinite(parsedRem)
      ? Math.min(600, Math.max(0, parsedRem))
      : SHADOW_DEFAULT_COMPLETE_REMAINING_SECONDS;
    const parsedCompletedDays = parseFiniteNumber(cfg["shadow-resume-completed-retention-days"]);
    const completedRetentionDays = Number.isFinite(parsedCompletedDays)
      ? Math.min(30, Math.max(0, parsedCompletedDays))
      : SHADOW_DEFAULT_COMPLETED_RETENTION_DAYS;
    return { completePercent, completeRemainingSec, completedRetentionDays };
  }

  function isShadowTimeFinished(timeSec, durationSec, completePercent, completeRemainingSec) {
    if (!Number.isFinite(timeSec) || !Number.isFinite(durationSec) || durationSec <= 0) {
      return false;
    }
    const percent = (timeSec / durationSec) * 100;
    const remaining = durationSec - timeSec;
    const reachedPercent = percent >= completePercent;
    const reachedRemaining =
      completeRemainingSec > 0 &&
      durationSec > completeRemainingSec &&
      timeSec >= SHADOW_MIN_RECORD_SECONDS &&
      remaining <= completeRemainingSec;
    return reachedPercent || reachedRemaining;
  }

  function applyShadowResume() {
    if (!isShadowResumeMasterOn() || !isShadowWatchPage()) {
      disconnectShadowAdWatcher();
      return;
    }
    if (isAdPlaying()) {
      ensureShadowAdWatcher();
      return;
    }
    if (!shadowResumeLoaded) {
      return;
    }
    if (shadowResumeCheckedForId === pageID) {
      disconnectShadowAdWatcher();
      return;
    }
    const video = getVideo();
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0 || video.readyState < 1) {
      return;
    }
    if (isLiveStreamWatchPage()) {
      shadowResumeCheckedForId = pageID;
      disconnectShadowAdWatcher();
      return;
    }
    const player = getPlayer();
    if (isShadowPlayerMismatch(player)) {
      return;
    }
    if (isAwaitingShadowNavReset(video)) {
      return;
    }

    // Mark checked BEFORE allowing any shadow progress writes for this video
    shadowResumeCheckedForId = pageID;
    disconnectShadowAdWatcher();

    if (hasExplicitUrlTimestamp() || hasActiveLibraryResume(pageID)) {
      return;
    }

    const entry = shinkuShadowResume?.[pageID];
    if (!entry || typeof entry !== "object") {
      return;
    }
    // Never auto-resume or show the resume toast for a completed video so re-watching starts cleanly at 0:00
    if (entry.completed === true) {
      return;
    }

    const cfg = getShadowResumeSettings();
    const parsedMinDur = parseFiniteNumber(cfg["shadow-resume-min-duration"]);
    const minDuration = Number.isFinite(parsedMinDur) ? Math.max(0, parsedMinDur) : 60;
    const parsedRetention = parseFiniteNumber(cfg["shadow-resume-retention-days"]);
    const retentionDays = Number.isFinite(parsedRetention) ? Math.min(90, Math.max(1, parsedRetention)) : 7;
    const { completePercent, completeRemainingSec } = getShadowCompletionConfig(cfg);
    const savedTime = Number(entry.time);
    const updatedAt = Number(entry.updatedAt) || 0;
    const isExpired = updatedAt > 0 && Date.now() - updatedAt > retentionDays * 86400 * 1000;

    if (
      isExpired ||
      !Number.isFinite(savedTime) ||
      savedTime <= SHADOW_MIN_RECORD_SECONDS ||
      video.duration < minDuration ||
      isShadowTimeFinished(savedTime, video.duration, completePercent, completeRemainingSec)
    ) {
      return;
    }

    // Only intervene when YouTube started near 0:00 (< 10s)
    if (!Number.isFinite(video.currentTime) || video.currentTime >= SHADOW_MAX_START_SECONDS) {
      return;
    }

    const mode = String(cfg["shadow-resume-mode"] || "auto");
    if (mode === "prompt") {
      showShadowResumeToast(pageID, savedTime);
    } else {
      seekToTimestamp(savedTime);
    }
  }

  function recordShadowProgress(force = false) {
    if (!isShadowResumeMasterOn() || !isShadowWatchPage() || isAdPlaying()) {
      return;
    }
    // Never overwrite a saved shadow position before we've checked/resumed on load
    if (!shadowResumeLoaded || shadowResumeCheckedForId !== pageID) {
      return;
    }
    const video = getVideo();
    if (!video || !pageID || !Number.isFinite(video.currentTime) || !Number.isFinite(video.duration)) {
      return;
    }
    if (isLiveStreamWatchPage()) {
      return;
    }
    const player = getPlayer();
    if (isShadowPlayerMismatch(player)) {
      return;
    }
    if (isAwaitingShadowNavReset(video)) {
      return;
    }

    const cfg = getShadowResumeSettings();
    const parsedMinDur = parseFiniteNumber(cfg["shadow-resume-min-duration"]);
    const minDuration = Number.isFinite(parsedMinDur) ? Math.max(0, parsedMinDur) : 60;
    const duration = Math.floor(video.duration);
    if (duration < minDuration || duration <= 0) {
      return;
    }

    const { completePercent, completeRemainingSec, completedRetentionDays } = getShadowCompletionConfig(cfg);
    const current = Math.floor(video.currentTime);
    const isFinished =
      video.ended || isShadowTimeFinished(current, duration, completePercent, completeRemainingSec);
    const existing = Object.prototype.hasOwnProperty.call(shinkuShadowResume, pageID)
      ? shinkuShadowResume[pageID]
      : null;

    if (isFinished) {
      removeShadowResumeToast();
      if (completedRetentionDays <= 0) {
        if (existing) {
          delete shinkuShadowResume[pageID];
          shadowLastRecordedTime = -1;
          shadowLastRecordedId = pageID;
          postToBridge("SHINKU__saveShadowResume", { videoId: pageID, remove: true });
          syncShadowThumbnailOverlays();
        }
      } else if (existing && !existing.completed) {
        const now = Date.now();
        shinkuShadowResume[pageID] = {
          videoId: pageID,
          time: current,
          duration,
          updatedAt: now,
          completed: true,
          completedAt: now
        };
        shadowLastRecordedTime = -1;
        shadowLastRecordedId = pageID;
        postToBridge("SHINKU__saveShadowResume", {
          videoId: pageID,
          time: current,
          duration,
          completed: true
        });
        syncShadowThumbnailOverlays();
      }
      return;
    }

    // Pause writes while the prompt toast is still open so letting the video
    // play past 15s doesn't overwrite the saved timestamp before the user responds.
    if (isShadowResumeToastOpen()) {
      return;
    }

    // Ignore first ~15s so initial load never clobbers a saved position
    if (current < SHADOW_MIN_RECORD_SECONDS) {
      return;
    }

    if (
      !force &&
      !existing?.completed &&
      shadowLastRecordedId === pageID &&
      Math.abs(current - shadowLastRecordedTime) < 2
    ) {
      return;
    }

    shadowLastRecordedTime = current;
    shadowLastRecordedId = pageID;
    const rawTitle = getVideoTitle();
    const sanitizedTitle =
      rawTitle && rawTitle !== pageID && rawTitle !== "YouTube Video" && rawTitle !== "YouTube"
        ? rawTitle.replace(/\s+/g, " ").trim().slice(0, 120)
        : existing?.title || "";
    const nextShadowEntry = {
      videoId: pageID,
      time: current,
      duration,
      updatedAt: Date.now()
    };
    if (sanitizedTitle) {
      nextShadowEntry.title = sanitizedTitle;
    }
    shinkuShadowResume[pageID] = nextShadowEntry;
    postToBridge("SHINKU__saveShadowResume", {
      videoId: pageID,
      time: current,
      duration,
      ...(sanitizedTitle ? { title: sanitizedTitle } : {})
    });
    syncShadowThumbnailOverlays();
  }

  function stopShadowResumeTracker() {
    if (shadowTrackerTimerId !== null) {
      clearTimeout(shadowTrackerTimerId);
      shadowTrackerTimerId = null;
    }
  }

  function scheduleShadowResumeTracker() {
    stopShadowResumeTracker();
    if (!isShadowResumeMasterOn() || !isShadowWatchPage()) {
      return;
    }
    shadowTrackerTimerId = setTimeout(() => {
      shadowTrackerTimerId = null;
      if (!isShadowResumeMasterOn() || !isShadowWatchPage()) return;
      if (shadowResumeCheckedForId !== pageID) {
        applyShadowResume();
      }
      recordShadowProgress(false);
      scheduleShadowResumeTracker();
    }, SHADOW_TRACKER_INTERVAL_MS);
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
    removeShadowResumeToast();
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
    recordShadowProgress(true);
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
    if (!isAdPlaying() && !isShadowPlayerMismatch(getPlayer()) && shadowAwaitNavResetForId === pageID) {
      shadowAwaitNavResetForId = null;
      shadowAwaitNavPrevVideoEl = null;
    }
    applyShadowResume();
    syncProgressBarFrame();
  }

  function handleVideoPlay() {
    const didAutoPause = applyAutoPause();
    if (shadowResumeCheckedForId !== pageID) {
      applyShadowResume();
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
    if (shadowResumeCheckedForId !== pageID) {
      applyShadowResume();
    }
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

  function handleVideoPause() {
    flushVideoProgress();
    recordShadowProgress(true);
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

  const CHANNEL_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const VALID_EXEMPT_CATEGORIES = new Set([
    "all",
    "live",
    "streamed",
    "upcoming",
    "shorts",
    "members",
    "watched",
    "posts",
    "mixes",
    "duration",
    "keyword"
  ]);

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

  function rebuildChannelRulesIndex(rawRules) {
    const byChannelId = new Map();
    const byHandle = new Map();
    const byName = new Map();
    const sigParts = [];

    const addToMap = (map, key, filters) => {
      if (!key) return;
      let set = map.get(key);
      if (!set) {
        set = new Set();
        map.set(key, set);
      }
      for (const f of filters) {
        set.add(f);
      }
    };

    if (rawRules && typeof rawRules === "object" && !Array.isArray(rawRules)) {
      const keys = Object.keys(rawRules).sort();
      for (const ruleKey of keys) {
        if (CHANNEL_FORBIDDEN_KEYS.has(ruleKey)) continue;
        const rule = rawRules[ruleKey];
        if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue;
        const rawFilters = Array.isArray(rule.exemptFilters) ? rule.exemptFilters : [];
        const filters = rawFilters
          .map((f) => String(f || "").trim().toLowerCase())
          .filter((f) => VALID_EXEMPT_CATEGORIES.has(f));
        if (filters.length === 0) continue;

        const cid = normalizeChannelId(rule.channelId || (ruleKey.startsWith("UC") ? ruleKey : ""));
        const handle = normalizeChannelHandle(rule.handle || (ruleKey.startsWith("@") ? ruleKey : ""));
        const name = normalizeChannelName(
          rule.name || (ruleKey.startsWith("name:") ? ruleKey.slice(5) : !cid && !handle ? ruleKey : "")
        );

        addToMap(byChannelId, cid, filters);
        addToMap(byHandle, handle, filters);
        addToMap(byName, name, filters);
        sigParts.push(`${ruleKey}:${[...new Set(filters)].sort().join(",")}`);
      }
    }

    const hasRules = byChannelId.size > 0 || byHandle.size > 0 || byName.size > 0;
    channelRulesIndex = {
      byChannelId,
      byHandle,
      byName,
      hasRules,
      sig: sigParts.join("|")
    };
    return channelRulesIndex;
  }

  function extractFeedCardChannelInfo(el) {
    let channelId = "";
    let handle = "";
    let name = "";

    const linkEls = el.querySelectorAll(
      'ytd-channel-name a[href], #channel-name a[href], a#avatar-link[href], yt-decorated-avatar-view-model a[href], .yt-lockup-metadata-view-model__avatar a[href], a[href^="/@"], a[href*="/channel/UC"], a[href*="youtube.com/@"], a[href*="youtube.com/channel/UC"]'
    );
    for (const a of linkEls) {
      const href = a.getAttribute("href") || "";
      if (!handle) {
        const hMatch = href.match(/\/(@[A-Za-z0-9._-]+)/);
        if (hMatch) handle = hMatch[1].toLowerCase();
      }
      if (!channelId) {
        const idMatch = href.match(/\/channel\/(UC[A-Za-z0-9_-]{10,40})/);
        if (idMatch) channelId = idMatch[1].toLowerCase();
      }
      if (!name) {
        const txt = normalizeChannelName(a.textContent);
        if (txt) name = txt;
      }
      if (handle && channelId && name) break;
    }

    if (!name) {
      const channelEl = el.querySelector(
        "#channel-name a, ytd-channel-name a, #channel-name, ytd-channel-name, .yt-content-metadata-view-model__metadata-row:first-child .yt-content-metadata-view-model__metadata-text"
      );
      if (channelEl) {
        name = normalizeChannelName(channelEl.textContent);
      }
    }
    if (!name) {
      const avatarLink = el.querySelector("a#avatar-link[aria-label], a#avatar-link[title]");
      const label = avatarLink?.getAttribute("title") || avatarLink?.getAttribute("aria-label") || "";
      if (label) {
        name = normalizeChannelName(label.replace(/^go to channel\s+/i, ""));
      }
    }

    return { channelId, handle, name };
  }

  function isChannelExemptFromCategory(channelInfo, category) {
    if (!channelRulesIndex || !channelRulesIndex.hasRules || !channelInfo || !category) {
      return false;
    }
    const sets = [];
    if (channelInfo.channelId) {
      const s = channelRulesIndex.byChannelId.get(channelInfo.channelId);
      if (s) sets.push(s);
    }
    if (channelInfo.handle) {
      const s = channelRulesIndex.byHandle.get(channelInfo.handle);
      if (s) sets.push(s);
    }
    if (channelInfo.name) {
      const s = channelRulesIndex.byName.get(channelInfo.name);
      if (s) sets.push(s);
    }
    for (const s of sets) {
      if (s.has("all") || s.has(category)) {
        return true;
      }
    }
    return false;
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

  function parseDurationBadgeText(text) {
    if (typeof text !== "string") return null;
    const trimmed = text.trim();
    if (!trimmed || !/^\d{1,3}:\d{2}(?::\d{2})?$/.test(trimmed)) {
      return null;
    }
    const parts = trimmed.split(":").map((p) => Number(p));
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
    if (parts.length === 2) {
      const [mins, secs] = parts;
      if (secs >= 60) return null;
      return mins * 60 + secs;
    }
    if (parts.length === 3) {
      const [hours, mins, secs] = parts;
      if (mins >= 60 || secs >= 60) return null;
      return hours * 3600 + mins * 60 + secs;
    }
    return null;
  }

  function extractCardDurationSeconds(el) {
    if (!el || SHELF_CONTAINER_TAGS.has(el.tagName)) return null;
    if (
      el.hasAttribute("is-shorts") ||
      Boolean(
        el.querySelector(
          '[overlay-style="LIVE"], [overlay-style="UPCOMING"], [overlay-style="SHORTS"], .yt-badge-shape--thumbnail-live, .badge-shape-wiz--thumbnail-live'
        )
      ) ||
      hasThumbnailBadgeText(el, "LIVE") ||
      hasThumbnailBadgeText(el, "UPCOMING") ||
      hasThumbnailBadgeText(el, "PREMIERE") ||
      hasThumbnailBadgeText(el, "SHORTS")
    ) {
      return null;
    }
    const badgeEls = el.querySelectorAll(
      "ytd-thumbnail-overlay-time-status-renderer #text, ytd-thumbnail-overlay-time-status-renderer, yt-thumbnail-badge-view-model .badge-shape-wiz__text, yt-thumbnail-badge-view-model .yt-badge-shape__text, yt-thumbnail-badge-view-model badge-shape, yt-thumbnail-overlay-badge-view-model .yt-badge-shape__text, yt-thumbnail-overlay-badge-view-model badge-shape"
    );
    for (const badge of badgeEls) {
      const parsed = parseDurationBadgeText(badge.textContent || "");
      if (parsed !== null) {
        return parsed;
      }
    }
    return null;
  }

  function getDurationFilterConfig(fs) {
    const enabled = Boolean(fs?.["duration-filter-enable"]);
    const rawMin = parseFiniteNumber(fs?.["min-duration-sec"]);
    const rawMax = parseFiniteNumber(fs?.["max-duration-sec"]);
    const minSec = Number.isFinite(rawMin) && rawMin > 0 ? Math.min(86400, Math.floor(rawMin)) : 0;
    const maxSec = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(86400, Math.floor(rawMax)) : 0;
    return { enabled: enabled && (minSec > 0 || maxSec > 0), minSec, maxSec };
  }

  function classifyFeedItemReasons(
    el,
    blockedKeywords = [],
    enabledCategories = null,
    channelInfo = null,
    durationCfg = null
  ) {
    const reasons = [];
    const addReason = (cat) => {
      if (!reasons.includes(cat)) reasons.push(cat);
    };
    const tag = el.tagName;
    const isShelfContainer = SHELF_CONTAINER_TAGS.has(tag);
    const effectiveChannelInfo = isShelfContainer ? null : channelInfo;
    const isCatEnabled = (cat) =>
      (!enabledCategories || Boolean(enabledCategories[cat])) &&
      (!effectiveChannelInfo || !isChannelExemptFromCategory(effectiveChannelInfo, cat));

    if (tag === "YTD-BACKSTAGE-POST-THREAD-RENDERER" || tag === "YTD-POST-RENDERER") {
      if (isCatEnabled("posts")) addReason("posts");
      return reasons;
    }

    if (tag === "YTD-STATEMENT-BANNER-RENDERER") {
      if (isCatEnabled("news-movies")) addReason("news-movies");
      return reasons;
    }

    if (isShelfContainer) {
      const shelfTitle = getShelfTitleText(el);
      if (
        el.hasAttribute("is-playables") ||
        el.hasAttribute("is-playable") ||
        shelfTitle.includes("playables")
      ) {
        if (isCatEnabled("playables")) addReason("playables");
      }
      if (
        tag === "YTD-REEL-SHELF-RENDERER" ||
        el.hasAttribute("is-shorts") ||
        shelfTitle === "shorts"
      ) {
        if (isCatEnabled("shorts")) addReason("shorts");
      }
      if (
        isCatEnabled("search-filler") &&
        ((window.location.pathname === "/results" && shelfTitle === "for you") ||
          shelfTitle.startsWith("people also watched") ||
          shelfTitle.startsWith("previously watched") ||
          shelfTitle.startsWith("related to your search") ||
          shelfTitle.startsWith("others searched for"))
      ) {
        addReason("search-filler");
      }
      if (
        isCatEnabled("news-movies") &&
        (shelfTitle.includes("breaking news") ||
          shelfTitle.includes("top news") ||
          shelfTitle.includes("movies & tv") ||
          shelfTitle.includes("primetime movies"))
      ) {
        addReason("news-movies");
      }
      return reasons;
    }

    if (
      tag === "YTD-MINI-GAME-CARD-VIEW-MODEL" ||
      el.hasAttribute("is-playables") ||
      el.hasAttribute("is-playable") ||
      Boolean(el.querySelector('ytd-mini-game-card-view-model, a[href*="/playables"]'))
    ) {
      if (isCatEnabled("playables")) addReason("playables");
    }

    const isShortsCard =
      tag === "YTD-REEL-ITEM-RENDERER" ||
      tag === "YTM-SHORTS-LOCKUP-VIEW-MODEL" ||
      tag === "YTM-SHORTS-LOCKUP-VIEW-MODEL-V2" ||
      el.hasAttribute("is-shorts") ||
      Boolean(
        el.querySelector(
          'a[href*="/shorts/"], [overlay-style="SHORTS"], ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-reel-shelf-renderer'
        )
      );
    if (isShortsCard && isCatEnabled("shorts")) {
      addReason("shorts");
    }

    if (
      isCatEnabled("mixes") &&
      (tag === "YTD-RADIO-RENDERER" ||
        Boolean(el.querySelector('ytd-radio-renderer, a[href*="start_radio=1"], a[href*="list=RD"]')) ||
        hasThumbnailBadgeText(el, "MIX"))
    ) {
      addReason("mixes");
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
      addReason("members");
    }

    const isLiveCard =
      Boolean(
        el.querySelector(
          '[overlay-style="LIVE"], .badge-style-type-live-now-alternate, ytd-badge-supported-renderer[aria-label*="LIVE" i], .yt-badge-shape--thumbnail-live, .badge-shape-wiz--thumbnail-live'
        )
      ) || hasThumbnailBadgeText(el, "LIVE");
    if (isLiveCard && isCatEnabled("live")) {
      addReason("live");
    }

    const isUpcomingCard =
      Boolean(el.querySelector('[overlay-style="UPCOMING"], button[aria-label*="Notify me" i]')) ||
      hasThumbnailBadgeText(el, "UPCOMING");
    if (isUpcomingCard && isCatEnabled("upcoming")) {
      addReason("upcoming");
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
      addReason("streamed");
    }
    if (isCatEnabled("upcoming") && (metaText.includes("premieres") || metaText.includes("upcoming"))) {
      addReason("upcoming");
    }
    if (isCatEnabled("members") && metaText.includes("members only")) {
      addReason("members");
    }

    if (isCatEnabled("watched") && isWatchedProgressHigh(el)) {
      addReason("watched");
    }

    if (
      !isShortsCard &&
      !isLiveCard &&
      !isUpcomingCard &&
      isCatEnabled("duration") &&
      durationCfg &&
      durationCfg.enabled
    ) {
      const durSec = extractCardDurationSeconds(el);
      if (
        durSec !== null &&
        ((durationCfg.minSec > 0 && durSec < durationCfg.minSec) ||
          (durationCfg.maxSec > 0 && durSec > durationCfg.maxSec))
      ) {
        addReason("duration");
      }
    }

    if (isCatEnabled("keyword") && matchesBlockedKeyword(el, blockedKeywords)) {
      addReason("keyword");
    }

    return reasons;
  }

  function classifyFeedItem(
    el,
    blockedKeywords = [],
    enabledCategories = null,
    channelInfo = null,
    durationCfg = null
  ) {
    const reasons = classifyFeedItemReasons(
      el,
      blockedKeywords,
      enabledCategories,
      channelInfo,
      durationCfg
    );
    return reasons.length > 0 ? reasons[0] : null;
  }

  const PEEK_HIDDEN_CLASS = "shinku-peek-hidden";
  const PEEK_BADGE_CLASS = "shinku-peek-reason-badge";
  const PEEK_STYLE_ID = "shinku-peek-hidden-style";

  function removePeekStyleFromCard(el) {
    if (!el) return;
    el.classList.remove(PEEK_HIDDEN_CLASS);
    const badges = el.querySelectorAll(`:scope > .${PEEK_BADGE_CLASS}`);
    for (const badge of badges) {
      badge.remove();
    }
    restoreInlineStyleProp(el, "position", "shinkuPeekPrevPosition");
  }

  function applyPeekStyleToCard(el) {
    if (!el) return;
    if (el.dataset && Object.prototype.hasOwnProperty.call(el.dataset, "shinkuPrevDisplay")) {
      el.style.display = el.dataset.shinkuPrevDisplay;
    } else {
      el.style.display = "";
    }
    el.classList.add(PEEK_HIDDEN_CLASS);
    if (typeof window.getComputedStyle === "function") {
      if (window.getComputedStyle(el).position === "static") {
        saveInlineStyleProp(el, "position", "shinkuPeekPrevPosition");
        el.style.position = "relative";
      }
    } else if (!el.style.position) {
      saveInlineStyleProp(el, "position", "shinkuPeekPrevPosition");
      el.style.position = "relative";
    }
    const reasonsStr =
      el.getAttribute("data-shinku-hidden-reasons") || el.getAttribute("data-shinku-hidden") || "filtered";
    const labelText = `Hidden: ${reasonsStr.split(",").filter(Boolean).join(", ")}`;
    let badge = el.querySelector(`:scope > .${PEEK_BADGE_CLASS}`);
    if (!badge) {
      badge = document.createElement("span");
      badge.className = PEEK_BADGE_CLASS;
      badge.setAttribute("role", "status");
      el.appendChild(badge);
    }
    badge.textContent = labelText;
  }

  function syncPeekHiddenStyles() {
    const active = toolsEnabled && isFrameMasterOn() && peekHidden;
    const existingStyle = document.getElementById(PEEK_STYLE_ID);
    if (active) {
      if (!existingStyle) {
        const styleEl = document.createElement("style");
        styleEl.id = PEEK_STYLE_ID;
        styleEl.textContent = `
.${PEEK_HIDDEN_CLASS} {
  outline: 1.5px dashed rgba(255, 160, 64, 0.72) !important;
  outline-offset: -2px !important;
  opacity: 0.48 !important;
  border-radius: 8px !important;
  transition: opacity 0.15s ease !important;
}
.${PEEK_HIDDEN_CLASS}:hover {
  opacity: 0.85 !important;
}
.${PEEK_BADGE_CLASS} {
  position: absolute;
  top: 6px;
  left: 6px;
  z-index: 25;
  pointer-events: none;
  background: rgba(20, 20, 24, 0.88);
  color: #ffb36b;
  border: 1px solid rgba(255, 179, 107, 0.55);
  border-radius: 999px;
  padding: 2px 7px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.3;
  font-family: Roboto, Arial, sans-serif;
  max-width: calc(100% - 16px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}`;
        (document.head || document.documentElement)?.appendChild(styleEl);
      }
      const hiddenEls = document.querySelectorAll("[data-shinku-hidden]");
      for (const el of hiddenEls) {
        applyPeekStyleToCard(el);
      }
    } else {
      if (existingStyle) existingStyle.remove();
      const peekedEls = document.querySelectorAll(`.${PEEK_HIDDEN_CLASS}, [data-shinku-hidden]`);
      for (const el of peekedEls) {
        removePeekStyleFromCard(el);
        if (toolsEnabled && isFrameMasterOn() && el.hasAttribute("data-shinku-hidden")) {
          el.style.display = "none";
        }
      }
    }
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
      ? `[data-shinku-hidden="${category}"], [data-shinku-hidden-reasons]`
      : "[data-shinku-hidden]";
    const hiddenEls = document.querySelectorAll(selector);
    for (const el of hiddenEls) {
      if (category) {
        const primary = el.getAttribute("data-shinku-hidden");
        const allReasons = (el.getAttribute("data-shinku-hidden-reasons") || primary || "")
          .split(",")
          .filter(Boolean);
        if (primary !== category && !allReasons.includes(category)) {
          continue;
        }
      }
      removePeekStyleFromCard(el);
      if (el.dataset && Object.prototype.hasOwnProperty.call(el.dataset, "shinkuPrevDisplay")) {
        el.style.display = el.dataset.shinkuPrevDisplay;
        delete el.dataset.shinkuPrevDisplay;
      } else {
        el.style.display = "";
      }
      el.removeAttribute("data-shinku-hidden");
      el.removeAttribute("data-shinku-hidden-reasons");
    }
  }

  function applyContentFilter() {
    if (!userSetting) return;
    const fs = getFrameSettings();

    if (!isFrameMasterOn()) {
      lastBlockedKeywordsSig = null;
      lastChannelRulesSig = null;
      lastDurationFilterSig = null;
      restoreHiddenItems(null);
      syncPeekHiddenStyles();
      return;
    }

    const blockedKeywords = getBlockedKeywordsList(fs);
    const blockedKeywordsSig = blockedKeywords.join("|");
    const currentChannelRulesSig = channelRulesIndex ? channelRulesIndex.sig : "";
    const durationCfg = getDurationFilterConfig(fs);
    const durationFilterSig = `${durationCfg.enabled}:${durationCfg.minSec}:${durationCfg.maxSec}`;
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
      duration: durationCfg.enabled,
      keyword: blockedKeywords.length > 0
    };

    // Re-evaluate all items when channel filter-proofing rules change
    if (lastChannelRulesSig !== null && lastChannelRulesSig !== currentChannelRulesSig) {
      restoreHiddenItems(null);
    }
    lastChannelRulesSig = currentChannelRulesSig;

    // Re-evaluate keyword-hidden items only when blocked-keywords actually changed
    if (lastBlockedKeywordsSig !== null && lastBlockedKeywordsSig !== blockedKeywordsSig) {
      restoreHiddenItems("keyword");
    }
    lastBlockedKeywordsSig = blockedKeywordsSig;

    // Re-evaluate duration-hidden items when duration bounds change
    if (lastDurationFilterSig !== null && lastDurationFilterSig !== durationFilterSig) {
      restoreHiddenItems("duration");
    }
    lastDurationFilterSig = durationFilterSig;

    // Restore any categories that were turned off
    for (const [cat, enabled] of Object.entries(enabledCategories)) {
      if (!enabled) {
        restoreHiddenItems(cat);
      }
    }

    const hasChannelRules = Boolean(channelRulesIndex && channelRulesIndex.hasRules);
    const items = document.querySelectorAll(FEED_ITEM_SELECTOR);
    for (const el of items) {
      if (el.hasAttribute("data-shinku-hidden")) {
        continue;
      }
      if (el.parentElement && el.parentElement.closest("[data-shinku-hidden]")) {
        continue;
      }
      const channelInfo =
        hasChannelRules && !SHELF_CONTAINER_TAGS.has(el.tagName)
          ? extractFeedCardChannelInfo(el)
          : null;
      const reasons = classifyFeedItemReasons(
        el,
        blockedKeywords,
        enabledCategories,
        channelInfo,
        durationCfg
      );
      const matched = reasons.filter((r) => enabledCategories[r]);
      if (matched.length > 0) {
        const primary = matched[0];
        if (el.dataset && !Object.prototype.hasOwnProperty.call(el.dataset, "shinkuPrevDisplay")) {
          el.dataset.shinkuPrevDisplay = el.style.display || "";
        }
        el.setAttribute("data-shinku-hidden", primary);
        el.setAttribute("data-shinku-hidden-reasons", matched.join(","));
        for (const r of matched) {
          hiddenCategories.add(r);
        }
        if (peekHidden) {
          applyPeekStyleToCard(el);
        } else {
          el.style.display = "none";
        }
      }
    }
    syncPeekHiddenStyles();
  }

  // ---------------------------------------------------------------------------
  // Subscribed Channels Reader (/feed/channels + DOM fallback)
  // ---------------------------------------------------------------------------

  const MAX_SCRAPED_SUBSCRIPTIONS = 2000;
  const MAX_SUBSCRIPTION_CONTINUATIONS = 10;

  function extractBalancedJsonAfterMarker(text, marker) {
    if (typeof text !== "string" || !marker) return null;
    let searchFrom = 0;
    while (searchFrom < text.length) {
      const idx = text.indexOf(marker, searchFrom);
      if (idx === -1) return null;
      searchFrom = idx + marker.length;

      // Skip whitespace between marker and `{`
      let start = searchFrom;
      while (start < text.length && /\s/.test(text[start])) {
        start++;
      }
      if (start >= text.length || text[start] !== "{") {
        continue;
      }

      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === "{") {
          depth++;
        } else if (ch === "}") {
          depth--;
          if (depth === 0) {
            try {
              const parsed = JSON.parse(text.slice(start, i + 1));
              if (parsed && typeof parsed === "object") {
                return parsed;
              }
            } catch (_err) {
              console.debug("[Shinku YT] Skipping non-JSON ytInitialData candidate:", _err?.message || _err);
            }
            break;
          }
        }
      }
    }
    return null;
  }

  function extractYtInitialDataFromHtml(html) {
    const markers = [
      "var ytInitialData =",
      'window["ytInitialData"] =',
      "window['ytInitialData'] =",
      "ytInitialData ="
    ];
    for (const marker of markers) {
      const parsed = extractBalancedJsonAfterMarker(html, marker);
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    }
    // Fallback for JSON.parse('...')-wrapped ytInitialData payloads
    const jsonParseRe = /ytInitialData\s*=\s*JSON\.parse\(\s*'(.*?)'\s*\)/s;
    const match = typeof html === "string" ? html.match(jsonParseRe) : null;
    if (match && match[1]) {
      try {
        const unescaped = match[1].replace(/\\x([0-9A-Fa-f]{2})/g, (_m, hex) =>
          String.fromCharCode(parseInt(hex, 16))
        );
        const parsed = JSON.parse(unescaped.replace(/\\'/g, "'").replace(/\\\\/g, "\\"));
        if (parsed && typeof parsed === "object") {
          return parsed;
        }
      } catch (_err) {
        console.debug("[Shinku YT] JSON.parse ytInitialData fallback skipped:", _err?.message || _err);
      }
    }
    return null;
  }

  function addScrapedChannel(outMap, raw) {
    if (outMap.size >= MAX_SCRAPED_SUBSCRIPTIONS) return;
    const name = String(raw.name || "").replace(/\s+/g, " ").trim().slice(0, 160);
    const channelId = String(raw.channelId || "").trim().slice(0, 64);
    const handle = normalizeChannelHandle(raw.handle || "");
    if (!name && !handle && !channelId) return;
    const key = channelId || handle || `name:${name.toLowerCase()}`;
    if (!key || CHANNEL_FORBIDDEN_KEYS.has(key)) return;
    const existing = outMap.get(key);
    outMap.set(key, {
      key,
      channelId: channelId || existing?.channelId || "",
      handle: handle || existing?.handle || "",
      name: name || existing?.name || handle || channelId,
      avatar: String(raw.avatar || existing?.avatar || "").slice(0, 256)
    });
  }

  function collectChannelRenderersFromData(rootObj, outMap) {
    if (!rootObj || typeof rootObj !== "object") return [];
    const tokens = [];
    const stack = [rootObj];
    const visited = new Set();

    while (stack.length > 0 && outMap.size < MAX_SCRAPED_SUBSCRIPTIONS) {
      const node = stack.pop();
      if (!node || typeof node !== "object" || visited.has(node)) continue;
      visited.add(node);

      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          stack.push(node[i]);
        }
        continue;
      }

      const cr = node.channelRenderer || node.gridChannelRenderer || node.compactChannelRenderer;
      if (cr && typeof cr === "object") {
        const cid = typeof cr.channelId === "string" ? cr.channelId : "";
        const titleText =
          cr.title?.simpleText ||
          (Array.isArray(cr.title?.runs) ? cr.title.runs.map((r) => r?.text || "").join("") : "");
        const canonicalBase =
          cr.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl ||
          cr.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url ||
          "";
        const handleMatch = String(canonicalBase).match(/\/(@[A-Za-z0-9._-]+)/);
        const thumbs = cr.thumbnail?.thumbnails;
        let avatar = "";
        if (Array.isArray(thumbs) && thumbs.length > 0) {
          const rawThumb = String(thumbs[0]?.url || "");
          avatar = rawThumb.startsWith("//") ? `https:${rawThumb}` : rawThumb;
        }
        addScrapedChannel(outMap, {
          channelId: cid,
          handle: handleMatch ? handleMatch[1] : "",
          name: titleText,
          avatar
        });
      }

      if (node.continuationItemRenderer && typeof node.continuationItemRenderer === "object") {
        const token =
          node.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token || "";
        if (typeof token === "string" && token) {
          tokens.push(token);
        }
      }

      for (const val of Object.values(node)) {
        if (val && typeof val === "object") {
          stack.push(val);
        }
      }
    }
    return tokens;
  }

  function scrapeSubscribedChannelsFromDom(outMap) {
    // 1. Channel renderers if currently on /feed/channels
    const channelRenderers = document.querySelectorAll("ytd-channel-renderer");
    for (const cr of channelRenderers) {
      const link = cr.querySelector('a#main-link[href], a[href^="/@"], a[href*="/channel/UC"]');
      const href = link?.getAttribute("href") || "";
      const hMatch = href.match(/\/(@[A-Za-z0-9._-]+)/);
      const idMatch = href.match(/\/channel\/(UC[A-Za-z0-9_-]{10,40})/);
      const nameEl = cr.querySelector("#channel-title ytd-channel-name, #text.ytd-channel-name, #channel-title");
      const imgEl = cr.querySelector("img#img, img");
      addScrapedChannel(outMap, {
        channelId: idMatch ? idMatch[1] : "",
        handle: hMatch ? hMatch[1] : "",
        name: nameEl?.textContent || "",
        avatar: imgEl?.getAttribute("src") || ""
      });
    }

    // 2. Subscriptions section in the YouTube left sidebar
    const sections = document.querySelectorAll("ytd-guide-section-renderer");
    for (const sec of sections) {
      const headerLink = sec.querySelector('a[href="/feed/subscriptions"], a[href="/feed/channels"]');
      const titleText = (sec.querySelector("#guide-section-title")?.textContent || "").trim().toLowerCase();
      if (!headerLink && !titleText.includes("subscription")) continue;
      const entries = sec.querySelectorAll("ytd-guide-entry-renderer a#endpoint[href]");
      for (const a of entries) {
        const href = a.getAttribute("href") || "";
        if (href.startsWith("/feed/")) continue;
        const hMatch = href.match(/\/(@[A-Za-z0-9._-]+)/);
        const idMatch = href.match(/\/channel\/(UC[A-Za-z0-9_-]{10,40})/);
        if (!hMatch && !idMatch) continue;
        const titleEl = a.querySelector("yt-formatted-string.title, .title");
        const imgEl = a.querySelector("img#img, img");
        addScrapedChannel(outMap, {
          channelId: idMatch ? idMatch[1] : "",
          handle: hMatch ? hMatch[1] : "",
          name: titleEl?.textContent || a.getAttribute("title") || "",
          avatar: imgEl?.getAttribute("src") || ""
        });
      }
    }
  }

  async function scrapeSubscribedChannels() {
    const outMap = new Map();
    let source = "dom";
    const diagnostics = {
      httpStatus: null,
      hasInitialData: false,
      fetchError: null,
      continuationPages: 0,
      domFallbackCount: 0
    };

    // Primary: fetch /feed/channels with logged-in YouTube session
    if (typeof fetch === "function") {
      try {
        const signal =
          typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
            ? AbortSignal.timeout(7000)
            : undefined;
        const resp = await fetch("/feed/channels", {
          credentials: "include",
          ...(signal ? { signal } : {})
        });
        diagnostics.httpStatus = resp ? resp.status : null;
        if (resp && resp.ok) {
          const html = await resp.text();
          const initialData = extractYtInitialDataFromHtml(html);
          diagnostics.hasInitialData = Boolean(initialData);
          if (initialData) {
            source = "feed_channels";
            let tokens = collectChannelRenderersFromData(initialData, outMap);

            // Follow continuation pages if user has >100 subscriptions
            const apiKey =
              (typeof window.ytcfg?.get === "function" && window.ytcfg.get("INNERTUBE_API_KEY")) ||
              (html.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/) || [])[1] ||
              "";
            const context =
              (typeof window.ytcfg?.get === "function" && window.ytcfg.get("INNERTUBE_CONTEXT")) ||
              null;

            let pages = 0;
            const seenTokens = new Set();
            while (
              tokens.length > 0 &&
              apiKey &&
              context &&
              pages < MAX_SUBSCRIPTION_CONTINUATIONS &&
              outMap.size < MAX_SCRAPED_SUBSCRIPTIONS
            ) {
              const token = tokens.shift();
              if (!token || seenTokens.has(token)) continue;
              seenTokens.add(token);
              pages++;
              diagnostics.continuationPages = pages;
              try {
                const contSignal =
                  typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
                    ? AbortSignal.timeout(4000)
                    : undefined;
                const contResp = await fetch(
                  `/youtubei/v1/browse?key=${encodeURIComponent(apiKey)}`,
                  {
                    method: "POST",
                    credentials: "include",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ context, continuation: token }),
                    ...(contSignal ? { signal: contSignal } : {})
                  }
                );
                if (!contResp || !contResp.ok) break;
                const contData = await contResp.json();
                const nextTokens = collectChannelRenderersFromData(contData, outMap);
                tokens.push(...nextTokens);
              } catch (_contErr) {
                break;
              }
            }
          }
        } else if (resp) {
          diagnostics.fetchError = `HTTP ${resp.status}`;
        }
      } catch (_err) {
        diagnostics.fetchError = _err?.message || String(_err);
        console.debug("[Shinku YT] /feed/channels fetch skipped:", diagnostics.fetchError);
      }
    }

    // Fallback or supplement from visible DOM if fetch yielded nothing
    if (outMap.size === 0) {
      source = "dom";
      scrapeSubscribedChannelsFromDom(outMap);
      diagnostics.domFallbackCount = outMap.size;
    }

    return {
      channels: Array.from(outMap.values()),
      source,
      diagnostics
    };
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

  // ---------------------------------------------------------------------------
  // Shadow Resume Thumbnail Overlays (Progress Bar & "Done" Badge)
  // ---------------------------------------------------------------------------

  const SHADOW_THUMB_BAR_CLASS = "shinku-shadow-thumb-bar";
  const SHADOW_THUMB_FILL_CLASS = "shinku-shadow-thumb-fill";
  const SHADOW_DONE_BADGE_CLASS = "shinku-shadow-done-badge";

  function isShadowThumbnailOverlaysOn() {
    if (!isShadowResumeMasterOn()) return false;
    const cfg = getShadowResumeSettings();
    return cfg["shadow-resume-thumbnail-overlays"] !== false;
  }

  function removeShadowOverlayFromHost(host) {
    if (!host) return;
    const bars = host.querySelectorAll(`:scope > .${SHADOW_THUMB_BAR_CLASS}`);
    for (const bar of bars) bar.remove();
    const badges = host.querySelectorAll(`:scope > .${SHADOW_DONE_BADGE_CLASS}`);
    for (const badge of badges) badge.remove();
    if (host.hasAttribute("data-shinku-shadow-thumb-host")) {
      host.removeAttribute("data-shinku-shadow-thumb-host");
      if (!host.hasAttribute("data-shinku-bm-host") && !host.hasAttribute("data-shinku-hover-guarded")) {
        restoreInlineStyleProp(host, "position", "shinkuShadowThumbPrevPosition");
      } else if (host.dataset && Object.prototype.hasOwnProperty.call(host.dataset, "shinkuShadowThumbPrevPosition")) {
        delete host.dataset.shinkuShadowThumbPrevPosition;
      }
    }
  }

  function removeAllShadowThumbnailOverlays() {
    const overlays = document.querySelectorAll(`.${SHADOW_THUMB_BAR_CLASS}, .${SHADOW_DONE_BADGE_CLASS}`);
    for (const el of overlays) {
      el.remove();
    }
    const hosts = document.querySelectorAll("[data-shinku-shadow-thumb-host]");
    for (const host of hosts) {
      removeShadowOverlayFromHost(host);
    }
  }

  function extractThumbnailVideoId(container) {
    const link =
      container.closest('a[href*="/watch"], a[href*="/shorts/"], a[href*="/live/"]') ||
      container.querySelector('a[href*="/watch"], a[href*="/shorts/"], a[href*="/live/"]') ||
      container.closest(CARD_SELECTOR)?.querySelector('a[href*="/watch"], a[href*="/shorts/"], a[href*="/live/"]') ||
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

  function syncShadowThumbnailOverlays() {
    if (!userSetting || !isShadowThumbnailOverlaysOn() || !shadowResumeLoaded) {
      removeAllShadowThumbnailOverlays();
      return;
    }
    const cfg = getShadowResumeSettings();
    const parsedRetention = parseFiniteNumber(cfg["shadow-resume-retention-days"]);
    const retentionDays = Number.isFinite(parsedRetention) ? Math.min(90, Math.max(1, parsedRetention)) : 7;
    const { completedRetentionDays } = getShadowCompletionConfig(cfg);
    const now = Date.now();
    const activeCutoffMs = now - retentionDays * 86400 * 1000;
    const completedCutoffMs = now - completedRetentionDays * 86400 * 1000;

    const thumbnails = document.querySelectorAll(THUMBNAIL_SELECTOR);
    for (const thumb of thumbnails) {
      if (
        thumb.closest("#movie_player") ||
        thumb.closest("ytd-reel-video-renderer") ||
        (thumb.parentElement && thumb.parentElement.closest(THUMBNAIL_SELECTOR))
      ) {
        continue;
      }
      const videoId = extractThumbnailVideoId(thumb);
      const entry =
        videoId && Object.prototype.hasOwnProperty.call(shinkuShadowResume, videoId)
          ? shinkuShadowResume[videoId]
          : null;

      if (!entry || typeof entry !== "object") {
        removeShadowOverlayFromHost(thumb);
        continue;
      }

      if (entry.completed === true) {
        const completedAt =
          Number.isFinite(Number(entry.completedAt)) && Number(entry.completedAt) > 0
            ? Number(entry.completedAt)
            : Number(entry.updatedAt) || 0;
        if (completedRetentionDays <= 0 || (completedAt > 0 && completedAt < completedCutoffMs)) {
          removeShadowOverlayFromHost(thumb);
          continue;
        }
        thumb.setAttribute("data-shinku-shadow-thumb-host", "1");
        if (typeof window.getComputedStyle === "function") {
          if (window.getComputedStyle(thumb).position === "static") {
            saveInlineStyleProp(thumb, "position", "shinkuShadowThumbPrevPosition");
            thumb.style.position = "relative";
          }
        } else if (!thumb.style.position) {
          saveInlineStyleProp(thumb, "position", "shinkuShadowThumbPrevPosition");
          thumb.style.position = "relative";
        }
        const staleBars = thumb.querySelectorAll(`:scope > .${SHADOW_THUMB_BAR_CLASS}`);
        for (const b of staleBars) b.remove();
        let badge = thumb.querySelector(`:scope > .${SHADOW_DONE_BADGE_CLASS}`);
        if (!badge) {
          badge = document.createElement("span");
          badge.className = SHADOW_DONE_BADGE_CLASS;
          badge.textContent = "Done";
          badge.setAttribute("aria-label", "Watched (Shadow Resume)");
          Object.assign(badge.style, {
            position: "absolute",
            top: "6px",
            left: "6px",
            zIndex: "20",
            pointerEvents: "none",
            padding: "2px 6px",
            borderRadius: "4px",
            background: "rgba(18, 28, 22, 0.86)",
            color: "#86efac",
            border: "1px solid rgba(134, 239, 172, 0.45)",
            fontSize: "11px",
            fontWeight: "600",
            lineHeight: "1.2",
            fontFamily: "Roboto, Arial, sans-serif",
            letterSpacing: "0.02em"
          });
          thumb.appendChild(badge);
        }
        badge.dataset.shinkuVideoId = videoId;
        continue;
      }

      const time = Number(entry.time);
      const duration = Number(entry.duration);
      const updatedAt = Number(entry.updatedAt) || 0;
      if (
        !Number.isFinite(time) ||
        !Number.isFinite(duration) ||
        time <= 0 ||
        duration <= 0 ||
        (updatedAt > 0 && updatedAt < activeCutoffMs)
      ) {
        removeShadowOverlayFromHost(thumb);
        continue;
      }

      const pct = Math.min(100, Math.max(0, (time / duration) * 100));
      thumb.setAttribute("data-shinku-shadow-thumb-host", "1");
      if (typeof window.getComputedStyle === "function") {
        if (window.getComputedStyle(thumb).position === "static") {
          saveInlineStyleProp(thumb, "position", "shinkuShadowThumbPrevPosition");
          thumb.style.position = "relative";
        }
      } else if (!thumb.style.position) {
        saveInlineStyleProp(thumb, "position", "shinkuShadowThumbPrevPosition");
        thumb.style.position = "relative";
      }
      const staleBadges = thumb.querySelectorAll(`:scope > .${SHADOW_DONE_BADGE_CLASS}`);
      for (const b of staleBadges) b.remove();
      let bar = thumb.querySelector(`:scope > .${SHADOW_THUMB_BAR_CLASS}`);
      let fill = bar ? bar.querySelector(`.${SHADOW_THUMB_FILL_CLASS}`) : null;
      if (!bar) {
        bar = document.createElement("div");
        bar.className = SHADOW_THUMB_BAR_CLASS;
        Object.assign(bar.style, {
          position: "absolute",
          left: "0",
          right: "0",
          bottom: "0",
          height: "3px",
          background: "rgba(0, 0, 0, 0.48)",
          pointerEvents: "none",
          zIndex: "20",
          overflow: "hidden"
        });
        fill = document.createElement("div");
        fill.className = SHADOW_THUMB_FILL_CLASS;
        Object.assign(fill.style, {
          height: "100%",
          background: "#3ea6ff",
          transition: "width 0.15s ease"
        });
        bar.appendChild(fill);
        thumb.appendChild(bar);
      }
      bar.dataset.shinkuVideoId = videoId;
      if (fill) {
        fill.style.width = `${pct.toFixed(1)}%`;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // One-Click "Filter-Proof Channel" Button (/watch & Channel Headers)
  // ---------------------------------------------------------------------------

  const CHANNEL_EXEMPT_BTN_ID = "shinku-channel-filter-proof-btn";
  const CHANNEL_EXEMPT_BTN_CLASS = "shinku-channel-filter-proof-btn";

  function isChannelHeaderPage() {
    const p = window.location.pathname || "";
    return /^\/(@[A-Za-z0-9._-]+|channel\/UC[A-Za-z0-9_-]{10,40})(\/|$)/.test(p);
  }

  function extractCurrentPageChannelInfo() {
    let channelId = "";
    let handle = "";
    let name = "";

    if (isChannelHeaderPage()) {
      const p = window.location.pathname || "";
      const hMatch = p.match(/^\/(@[A-Za-z0-9._-]+)/);
      const idMatch = p.match(/^\/channel\/(UC[A-Za-z0-9_-]{10,40})/);
      if (hMatch) handle = hMatch[1].toLowerCase();
      if (idMatch) channelId = idMatch[1];
      const nameEl = document.querySelector(
        "yt-page-header-renderer h1, yt-dynamic-text-view-model h1, #channel-header #channel-name #text, ytd-c4-tabbed-header-renderer #channel-name #text, #channel-name #text"
      );
      if (nameEl && nameEl.textContent) {
        name = nameEl.textContent.replace(/\s+/g, " ").trim().slice(0, 160);
      }
      const canonicalLink = document.querySelector('link[rel="canonical"]');
      const canonicalHref = canonicalLink?.getAttribute("href") || "";
      if (!channelId) {
        const cidMatch = canonicalHref.match(/\/channel\/(UC[A-Za-z0-9_-]{10,40})/);
        if (cidMatch) channelId = cidMatch[1];
      }
      if (!handle) {
        const chMatch = canonicalHref.match(/\/(@[A-Za-z0-9._-]+)/);
        if (chMatch) handle = chMatch[1].toLowerCase();
      }
    } else if (isWatchPage()) {
      const ownerScope =
        document.querySelector("ytd-watch-metadata #owner") ||
        document.querySelector("#owner ytd-video-owner-renderer") ||
        document.querySelector("ytd-video-owner-renderer") ||
        document.querySelector("ytd-watch-metadata");
      if (ownerScope) {
        const links = ownerScope.querySelectorAll(
          'ytd-channel-name a[href], #channel-name a[href], a[href^="/@"], a[href*="/channel/UC"]'
        );
        for (const a of links) {
          const href = a.getAttribute("href") || "";
          if (!handle) {
            const hMatch = href.match(/\/(@[A-Za-z0-9._-]+)/);
            if (hMatch) handle = hMatch[1].toLowerCase();
          }
          if (!channelId) {
            const idMatch = href.match(/\/channel\/(UC[A-Za-z0-9_-]{10,40})/);
            if (idMatch) channelId = idMatch[1];
          }
          if (!name && a.textContent) {
            const txt = a.textContent.replace(/\s+/g, " ").trim().slice(0, 160);
            if (txt) name = txt;
          }
        }
        if (!name) {
          const nameEl = ownerScope.querySelector("ytd-channel-name #text, #channel-name");
          if (nameEl && nameEl.textContent) {
            name = nameEl.textContent.replace(/\s+/g, " ").trim().slice(0, 160);
          }
        }
      }
    }

    if (!channelId && !handle && !name) {
      return null;
    }
    return {
      channelId,
      handle,
      name: name || handle || channelId
    };
  }

  function isChannelFullyFilterProof(channelInfo) {
    if (!channelRulesIndex || !channelRulesIndex.hasRules || !channelInfo) {
      return false;
    }
    const sets = [];
    if (channelInfo.channelId) {
      const s = channelRulesIndex.byChannelId.get(channelInfo.channelId.toLowerCase());
      if (s) sets.push(s);
    }
    if (channelInfo.handle) {
      const s = channelRulesIndex.byHandle.get(channelInfo.handle.toLowerCase());
      if (s) sets.push(s);
    }
    if (channelInfo.name) {
      const s = channelRulesIndex.byName.get(normalizeChannelName(channelInfo.name));
      if (s) sets.push(s);
    }
    return sets.some((s) => s.has("all"));
  }

  function removeChannelFilterProofButton() {
    const existing = document.getElementById(CHANNEL_EXEMPT_BTN_ID);
    if (existing) {
      existing.remove();
    }
  }

  function updateChannelFilterProofButtonVisual(btn, isProtected, channelName) {
    btn.textContent = isProtected ? "✓ Filter-Proof" : "Filter-Proof";
    btn.setAttribute("aria-pressed", String(Boolean(isProtected)));
    const label = isProtected
      ? `${channelName || "Channel"} is filter-proof (click to remove full exemption)`
      : `Exempt ${channelName || "this channel"} from all YouTube Tools feed filters`;
    btn.title = label;
    btn.setAttribute("aria-label", label);
    Object.assign(btn.style, {
      marginLeft: "8px",
      padding: "0 12px",
      height: "32px",
      borderRadius: "18px",
      border: isProtected
        ? "1px solid rgba(62, 166, 255, 0.7)"
        : "1px solid rgba(255, 255, 255, 0.22)",
      background: isProtected ? "rgba(62, 166, 255, 0.2)" : "rgba(255, 255, 255, 0.1)",
      color: isProtected ? "#3ea6ff" : "#f1f1f1",
      fontSize: "12px",
      fontWeight: "600",
      fontFamily: "Roboto, Arial, sans-serif",
      cursor: "pointer",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      whiteSpace: "nowrap",
      flexShrink: "0",
      verticalAlign: "middle"
    });
  }

  function syncChannelFilterProofButton() {
    if (!toolsEnabled || !userSetting) {
      removeChannelFilterProofButton();
      return;
    }
    const onWatch = isWatchPage();
    const onChannel = isChannelHeaderPage();
    if (!onWatch && !onChannel) {
      removeChannelFilterProofButton();
      return;
    }

    const host = onWatch
      ? document.querySelector("ytd-watch-metadata #owner") ||
        document.querySelector("#owner ytd-video-owner-renderer") ||
        document.querySelector("#top-row #owner") ||
        document.querySelector("ytd-video-owner-renderer")
      : document.querySelector("yt-flexible-actions-view-model") ||
        document.querySelector("ytd-c4-tabbed-header-renderer #buttons") ||
        document.querySelector("#channel-header #buttons") ||
        document.querySelector("yt-page-header-renderer");

    if (!host) {
      return;
    }

    const info = extractCurrentPageChannelInfo();
    if (!info) {
      return;
    }

    const isProtected = isChannelFullyFilterProof(info);
    let btn = document.getElementById(CHANNEL_EXEMPT_BTN_ID);
    if (btn && btn.parentElement !== host) {
      btn.remove();
      btn = null;
    }
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.id = CHANNEL_EXEMPT_BTN_ID;
      btn.className = CHANNEL_EXEMPT_BTN_CLASS;
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const latestInfo = extractCurrentPageChannelInfo() || {
          channelId: btn.dataset.shinkuChannelId || "",
          handle: btn.dataset.shinkuChannelHandle || "",
          name: btn.dataset.shinkuChannelName || ""
        };
        if (!latestInfo.channelId && !latestInfo.handle && !latestInfo.name) return;
        postToBridge("SHINKU__toggleChannelFilterProof", latestInfo);
      });
      host.appendChild(btn);
    }

    btn.dataset.shinkuChannelId = info.channelId || "";
    btn.dataset.shinkuChannelHandle = info.handle || "";
    btn.dataset.shinkuChannelName = info.name || "";
    updateChannelFilterProofButtonVisual(btn, isProtected, info.name);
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
      syncShadowThumbnailOverlays();
      syncChannelFilterProofButton();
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
    syncShadowThumbnailOverlays();
    syncChannelFilterProofButton();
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
    stopProgressBarLoop();
    stopVideoTimeTracker();
    stopShadowResumeTracker();
    disconnectShadowAdWatcher();
    removeShadowResumeToast();
    removeChannelFilterProofButton();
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
    shadowResumeCheckedForId = null;
    shadowAwaitNavResetForId = null;
    shadowAwaitNavPrevVideoEl = null;
    shadowLastRecordedTime = -1;
    shadowLastRecordedId = null;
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
    syncChannelFilterProofButton();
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
      applyShadowResume();
    }
    scheduleVideoTimeTracker();
    scheduleShadowResumeTracker();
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
    syncShadowThumbnailOverlays();
    syncChannelFilterProofButton();
    syncCodecPreference();
    syncTabPlaybackChannel();
    syncIdleCheckTimer();
    syncEndscreenStyle();
    syncPlayerComfortStyle();
    syncCinemaMode();
    syncStickyMiniPlayer();
    syncVolumeBoost();
    if (!isShadowResumeMasterOn()) {
      stopShadowResumeTracker();
      disconnectShadowAdWatcher();
      removeShadowResumeToast();
    } else if (isShadowWatchPage()) {
      applyShadowResume();
      scheduleShadowResumeTracker();
    } else {
      stopShadowResumeTracker();
      disconnectShadowAdWatcher();
      removeShadowResumeToast();
    }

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
    peekHidden = false;
    shadowResumeLoaded = false;
    shinkuShadowResume = {};
    removeShadowResumeToast();
    disconnectShadowAdWatcher();
    document.removeEventListener("DOMContentLoaded", initContentFilter);
    // Reset playback rate before sessionCleanup() clears speedAppliedForId
    applyPlaybackSpeed(true);
    sessionCleanup();
    disconnectFeedObserver();
    lastBlockedKeywordsSig = null;
    lastChannelRulesSig = null;
    lastDurationFilterSig = null;
    removeAllHoverGuards();
    removeAllThumbnailBookmarkButtons();
    removeAllShadowThumbnailOverlays();
    removeChannelFilterProofButton();
    syncPeekHiddenStyles();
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
        postToBridge("SHINKU__requestChannelFilterRules");
        postToBridge("SHINKU__requestShadowResume");
        postToBridge("SHINKU__requestPeekHidden");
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
        if (!shadowResumeLoaded) {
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
          if (!shadowResumeLoaded) {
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
        bridgeConnected = true;
        shinkuLibrary = msg.data && typeof msg.data === "object" ? msg.data : {};
        updatePlusButtonState();
        updateAllThumbnailBookmarkButtons();
        if (toolsEnabled && isWatchPage()) {
          if (hasActiveLibraryResume(pageID)) {
            removeShadowResumeToast();
          }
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
      case "SHINKU__shadowResume":
      case "SHINKU__updatingShadowResume": {
        bridgeConnected = true;
        shinkuShadowResume =
          msg.data && typeof msg.data === "object" && !Array.isArray(msg.data) ? msg.data : {};
        shadowResumeLoaded = true;
        if (toolsEnabled && isShadowWatchPage()) {
          applyShadowResume();
        }
        if (toolsEnabled && userSetting) {
          syncShadowThumbnailOverlays();
        }
        break;
      }
      case "SHINKU__peekHidden": {
        bridgeConnected = true;
        peekHidden = Boolean(msg.data?.enabled);
        if (toolsEnabled && userSetting) {
          applyContentFilter();
          syncPeekHiddenStyles();
        } else {
          syncPeekHiddenStyles();
        }
        break;
      }
      case "SHINKU__NEW_YOUTUBE_URL": {
        const prevId = pageID;
        flushVideoProgress();
        recordShadowProgress(true);
        const nextId = msg.videoId || msg.data?.videoId || extractVideoId(window.location.href);
        const prevVideo = getVideo();
        const prevTime = prevVideo && Number.isFinite(prevVideo.currentTime) ? prevVideo.currentTime : -1;
        const isVideoSwitch = Boolean(prevId && nextId && prevId !== nextId);
        sessionCleanup();
        pageID = nextId;
        if (isVideoSwitch && prevVideo && prevTime >= SHADOW_MAX_START_SECONDS) {
          shadowAwaitNavResetForId = nextId;
          shadowAwaitNavPrevVideoEl = prevVideo;
        }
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
      case "SHINKU__channelFilterRules":
      case "SHINKU__updateChannelFilterRules": {
        bridgeConnected = true;
        channelFilterRules =
          msg.data && typeof msg.data === "object" && !Array.isArray(msg.data) ? msg.data : {};
        rebuildChannelRulesIndex(channelFilterRules);
        if (toolsEnabled && userSetting) {
          applyContentFilter();
          syncChannelFilterProofButton();
        }
        break;
      }
      case "SHINKU__scrapeSubscriptions": {
        const syncRequestId = msg.data?.syncRequestId || null;
        scrapeSubscribedChannels()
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

  function onNavigateStart() {
    flushVideoProgress();
    recordShadowProgress(true);
  }

  function onPageHide(event) {
    flushVideoProgress();
    recordShadowProgress(true);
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
    window.removeEventListener("yt-navigate-start", onNavigateStart);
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
  window.addEventListener("yt-navigate-start", onNavigateStart);

  // Request settings, library, channel filter rules & shadow resume in case bridge posted before MAIN script attached
  postToBridge("SHINKU__requestSettings");
  postToBridge("SHINKU__requestLibrary");
  postToBridge("SHINKU__requestChannelFilterRules");
  postToBridge("SHINKU__requestShadowResume");
  postToBridge("SHINKU__requestPeekHidden");
})();
