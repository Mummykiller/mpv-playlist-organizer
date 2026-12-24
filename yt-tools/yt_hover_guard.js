/**
 * Thumbnail hover-preview blocker (hidden shield layer + inline preview lock)
 * for Shinku YouTube Tools (MAIN world).
 */
(function () {
  "use strict";

  const ctx = window.__SHINKU_YT_INTERNAL;
  if (!ctx) {
    return;
  }

  const { state, constants, dom, settings } = ctx;
  const {
    HOVER_SHIELD_CLASS,
    HOVER_GUARD_STYLE_ID,
    HOVER_GUARD_LOCKED_CLASS,
    THUMB_BOOKMARK_BTN_CLASS,
    THUMBNAIL_SELECTOR,
    CARD_SELECTOR
  } = constants;
  const { isWatchPage, saveInlineStyleProp, restoreInlineStyleProp, upsertStyleTag } = dom;
  const { isHoverGuardOn, getHoverGuardDelayMs } = settings;

  const INLINE_PREVIEW_CONTAINER_SELECTOR =
    "ytd-video-preview, #video-preview, #inline-preview-player, .ytp-inline-preview-ui, .ytp-modern-videowall-still-preview";
  const PLAYER_ENDSCREEN_OVERLAY_SELECTOR =
    ".html5-endscreen, .ytp-endscreen-content, .ytp-fullscreen-grid, .ytp-fullscreen-grid-stills-container";
  const PLAYER_ENDSCREEN_STILL_SELECTOR =
    ".ytp-modern-videowall-still, .ytp-videowall-still, a.ytp-suggestion-link";
  const HOVER_GUARD_SELECTOR = `${THUMBNAIL_SELECTOR}, ${PLAYER_ENDSCREEN_STILL_SELECTOR}`;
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
      upsertStyleTag(HOVER_GUARD_STYLE_ID, lockCss);
      if (!unlockedShieldEntry) {
        root.classList.add(HOVER_GUARD_LOCKED_CLASS);
        pauseActiveInlinePreviews();
      } else {
        root.classList.remove(HOVER_GUARD_LOCKED_CLASS);
      }
    } else {
      root.classList.remove(HOVER_GUARD_LOCKED_CLASS);
      upsertStyleTag(HOVER_GUARD_STYLE_ID, "");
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
        activeTarget.closest(
          "ytd-video-preview, .ytp-inline-preview-ui, .ytp-modern-videowall-still-preview"
        )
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
      target.closest(
        "#m3u8-controller-host, #m3u8-minimized-host, #anilist-panel-host, #mpv-page-level-modal-host"
      )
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
      if (
        e.type === "mousemove" ||
        e.type === "pointermove" ||
        e.type === "mouseover" ||
        e.type === "pointerover"
      ) {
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
        if (
          !isHoverGuardOn() ||
          !container.isConnected ||
          activeHoverShield !== shield ||
          isHiddenInLayout
        ) {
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

  function syncHoverPreviewGuards() {
    if (!state.userSetting) return;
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

  function onVideoEnded() {
    if (state.toolsEnabled && isWatchPage() && isHoverGuardOn()) {
      syncHoverPreviewGuards();
      clearEndscreenGuardTimer();
      endscreenGuardTimer = setTimeout(() => {
        endscreenGuardTimer = null;
        if (state.toolsEnabled && isHoverGuardOn()) {
          syncHoverPreviewGuards();
        }
      }, 250);
    }
  }

  function resetSessionState() {
    clearEndscreenGuardTimer();
    clearActiveHoverTimer();
    restoreUnlockedShield();
  }

  ctx.modules.hoverGuard = {
    syncHoverPreviewGuards,
    removeAllHoverGuards,
    onVideoEnded,
    resetSessionState
  };
})();
