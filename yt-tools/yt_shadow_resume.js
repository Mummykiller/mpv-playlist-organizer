/**
 * Shadow Resume playback tracker, resume prompt toast, and thumbnail progress/Done
 * overlays for Shinku YouTube Tools (MAIN world).
 */
(function () {
  "use strict";

  const ctx = window.__SHINKU_YT_INTERNAL;
  if (!ctx) {
    return;
  }

  const { state, constants, dom, settings, bridge } = ctx;
  const {
    SHADOW_RESUME_TOAST_ID,
    SHADOW_TRACKER_INTERVAL_MS,
    SHADOW_MIN_RECORD_SECONDS,
    SHADOW_MAX_START_SECONDS,
    SHADOW_THUMB_BAR_CLASS,
    SHADOW_THUMB_FILL_CLASS,
    SHADOW_DONE_BADGE_CLASS,
    THUMBNAIL_SELECTOR
  } = constants;
  const {
    isShadowWatchPage,
    getPlayer,
    getVideo,
    isAdPlaying,
    isPlayerVideoMismatch,
    seekToTimestamp,
    getVideoTitle,
    formatShadowTimestamp,
    restoreInlineStyleProp,
    ensurePositionedHost,
    extractThumbnailVideoId
  } = dom;
  const {
    getPlayerSettings,
    getShadowResumeSettings,
    isPlayerMasterOn,
    isShadowResumeMasterOn,
    isShadowThumbnailOverlaysOn,
    getShadowConfig
  } = settings;
  const { postToBridge } = bridge;

  let shadowResumeCheckedForId = null;
  let shadowLastRecordedTime = -1;
  let shadowLastRecordedId = null;
  let shadowTrackerTimerId = null;
  let shadowToastTimerId = null;
  let shadowAdObserver = null;
  let shadowAdObservedPlayer = null;
  let shadowAwaitNavResetForId = null;
  let shadowAwaitNavPrevVideoEl = null;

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
          shadowResumeCheckedForId === state.pageID ||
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

  function isAwaitingShadowNavReset(video) {
    if (shadowAwaitNavResetForId !== state.pageID) {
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
      if (state.pageID === videoId) {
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
    if (state.fastResumeAppliedForId === videoId) return true;
    if (!isPlayerMasterOn() || !getPlayerSettings()["force-seek-to-saved"]) return false;
    const saved = state.shinkuLibrary?.[videoId];
    return Boolean(saved && !saved.done && Number(saved.currentTime) > 1);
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
    if (!state.shadowResumeLoaded) {
      return;
    }
    if (shadowResumeCheckedForId === state.pageID) {
      disconnectShadowAdWatcher();
      return;
    }
    const video = getVideo();
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0 || video.readyState < 1) {
      return;
    }
    if (isLiveStreamWatchPage()) {
      shadowResumeCheckedForId = state.pageID;
      disconnectShadowAdWatcher();
      return;
    }
    const player = getPlayer();
    if (isPlayerVideoMismatch(player, true)) {
      return;
    }
    if (isAwaitingShadowNavReset(video)) {
      return;
    }

    // Mark checked BEFORE allowing any shadow progress writes for this video
    shadowResumeCheckedForId = state.pageID;
    disconnectShadowAdWatcher();

    if (hasExplicitUrlTimestamp() || hasActiveLibraryResume(state.pageID)) {
      return;
    }

    const entry = state.shinkuShadowResume?.[state.pageID];
    if (!entry || typeof entry !== "object") {
      return;
    }
    // Never auto-resume or show the resume toast for a completed video so re-watching starts cleanly at 0:00
    if (entry.completed === true) {
      return;
    }

    const cfg = getShadowResumeSettings();
    const { minDuration, retentionDays, completePercent, completeRemainingSec } = getShadowConfig(cfg);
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
      showShadowResumeToast(state.pageID, savedTime);
    } else {
      seekToTimestamp(savedTime);
    }
  }

  function recordShadowProgress(force = false) {
    if (!isShadowResumeMasterOn() || !isShadowWatchPage() || isAdPlaying()) {
      return;
    }
    // Never overwrite a saved shadow position before we've checked/resumed on load
    if (!state.shadowResumeLoaded || shadowResumeCheckedForId !== state.pageID) {
      return;
    }
    const video = getVideo();
    if (!video || !state.pageID || !Number.isFinite(video.currentTime) || !Number.isFinite(video.duration)) {
      return;
    }
    if (isLiveStreamWatchPage()) {
      return;
    }
    const player = getPlayer();
    if (isPlayerVideoMismatch(player, true)) {
      return;
    }
    if (isAwaitingShadowNavReset(video)) {
      return;
    }

    const cfg = getShadowResumeSettings();
    const { minDuration, completePercent, completeRemainingSec, completedRetentionDays } = getShadowConfig(cfg);
    const duration = Math.floor(video.duration);
    if (duration < minDuration || duration <= 0) {
      return;
    }

    const current = Math.floor(video.currentTime);
    const isFinished =
      video.ended || isShadowTimeFinished(current, duration, completePercent, completeRemainingSec);
    const existing = Object.prototype.hasOwnProperty.call(state.shinkuShadowResume, state.pageID)
      ? state.shinkuShadowResume[state.pageID]
      : null;

    if (isFinished) {
      removeShadowResumeToast();
      if (completedRetentionDays <= 0) {
        if (existing) {
          delete state.shinkuShadowResume[state.pageID];
          shadowLastRecordedTime = -1;
          shadowLastRecordedId = state.pageID;
          postToBridge("SHINKU__saveShadowResume", { videoId: state.pageID, remove: true });
          syncShadowThumbnailOverlays();
        }
      } else if (existing && !existing.completed) {
        const now = Date.now();
        state.shinkuShadowResume[state.pageID] = {
          videoId: state.pageID,
          time: current,
          duration,
          updatedAt: now,
          completed: true,
          completedAt: now
        };
        shadowLastRecordedTime = -1;
        shadowLastRecordedId = state.pageID;
        postToBridge("SHINKU__saveShadowResume", {
          videoId: state.pageID,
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
      shadowLastRecordedId === state.pageID &&
      Math.abs(current - shadowLastRecordedTime) < 2
    ) {
      return;
    }

    shadowLastRecordedTime = current;
    shadowLastRecordedId = state.pageID;
    const rawTitle = getVideoTitle();
    const sanitizedTitle =
      rawTitle && rawTitle !== state.pageID && rawTitle !== "YouTube Video" && rawTitle !== "YouTube"
        ? rawTitle.replace(/\s+/g, " ").trim().slice(0, 120)
        : existing?.title || "";
    const nextShadowEntry = {
      videoId: state.pageID,
      time: current,
      duration,
      updatedAt: Date.now()
    };
    if (sanitizedTitle) {
      nextShadowEntry.title = sanitizedTitle;
    }
    state.shinkuShadowResume[state.pageID] = nextShadowEntry;
    postToBridge("SHINKU__saveShadowResume", {
      videoId: state.pageID,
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
      if (shadowResumeCheckedForId !== state.pageID) {
        applyShadowResume();
      }
      recordShadowProgress(false);
      scheduleShadowResumeTracker();
    }, SHADOW_TRACKER_INTERVAL_MS);
  }

  // ---------------------------------------------------------------------------
  // Shadow Resume Thumbnail Overlays (Progress Bar & "Done" Badge)
  // ---------------------------------------------------------------------------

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
      } else if (
        host.dataset &&
        Object.prototype.hasOwnProperty.call(host.dataset, "shinkuShadowThumbPrevPosition")
      ) {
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

  function syncShadowThumbnailOverlays() {
    if (!state.userSetting || !isShadowThumbnailOverlaysOn() || !state.shadowResumeLoaded) {
      removeAllShadowThumbnailOverlays();
      return;
    }
    const { retentionDays, completedRetentionDays } = getShadowConfig();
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
        videoId && Object.prototype.hasOwnProperty.call(state.shinkuShadowResume, videoId)
          ? state.shinkuShadowResume[videoId]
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
        ensurePositionedHost(thumb, "shinkuShadowThumbPrevPosition");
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
      ensurePositionedHost(thumb, "shinkuShadowThumbPrevPosition");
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

  function markNavResetPending(nextId, prevVideo) {
    shadowAwaitNavResetForId = nextId;
    shadowAwaitNavPrevVideoEl = prevVideo;
  }

  function clearNavResetIfReady() {
    if (!isAdPlaying() && !isPlayerVideoMismatch(getPlayer(), true) && shadowAwaitNavResetForId === state.pageID) {
      shadowAwaitNavResetForId = null;
      shadowAwaitNavPrevVideoEl = null;
    }
  }

  function isCheckedForCurrentPage() {
    return shadowResumeCheckedForId === state.pageID;
  }

  function resetSessionState() {
    stopShadowResumeTracker();
    disconnectShadowAdWatcher();
    removeShadowResumeToast();
    shadowResumeCheckedForId = null;
    shadowAwaitNavResetForId = null;
    shadowAwaitNavPrevVideoEl = null;
    shadowLastRecordedTime = -1;
    shadowLastRecordedId = null;
  }

  function onHotReload() {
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
  }

  ctx.modules.shadowResume = {
    applyShadowResume,
    recordShadowProgress,
    stopShadowResumeTracker,
    scheduleShadowResumeTracker,
    removeShadowResumeToast,
    isShadowResumeToastOpen,
    disconnectShadowAdWatcher,
    hasActiveLibraryResume,
    syncShadowThumbnailOverlays,
    removeAllShadowThumbnailOverlays,
    markNavResetPending,
    clearNavResetIfReady,
    isCheckedForCurrentPage,
    resetSessionState,
    onHotReload
  };
})();
