/**
 * Thumbnail quick-save (+) bookmark buttons, title/thumbnail transforms,
 * and clipboard tracking-parameter stripping for Shinku YouTube Tools (MAIN world).
 */
(function () {
  "use strict";

  const ctx = window.__SHINKU_YT_INTERNAL;
  if (!ctx) {
    return;
  }

  const { state, constants, dom, settings, bridge } = ctx;
  const {
    THUMB_BOOKMARK_BTN_CLASS,
    THUMBNAIL_STYLE_ID,
    THUMBNAIL_SELECTOR,
    CARD_SELECTOR,
    META_CARD_SELECTOR
  } = constants;
  const {
    extractVideoId,
    isVideoSaved,
    isYouTubeHost,
    upsertStyleTag,
    saveInlineStyleProp,
    restoreInlineStyleProp,
    ensurePositionedHost
  } = dom;
  const {
    getThumbnailSettings,
    isThumbnailMasterOn,
    isThumbnailBookmarkOn
  } = settings;
  const { postToBridge } = bridge;

  const thumbBookmarkMetaMap = new WeakMap();
  const PRESERVED_ACRONYMS = new Set([
    "NASA", "CPU", "GPU", "API", "RTX", "GTX", "AMD", "RAM", "ROM", "SSD", "HDD",
    "USB", "HDMI", "HDR", "FPS", "LED", "OLED", "LCD", "HTML", "CSS", "SQL", "PDF",
    "URL", "DNS", "VPN", "HTTP", "HTTPS", "JSON", "XML", "DIY", "FAQ", "ASMR", "POV",
    "RPG", "MMO", "DLC", "NPC", "PVP", "PVE", "USA", "FBI", "CIA", "IEEE", "ISO"
  ]);
  const ROMAN_NUMERAL_RE = /^[IVXLCDM]{2,}$/;
  const origTextNodeMap = new WeakMap();
  const cleanedTextNodeMap = new WeakMap();
  let copyListenerAttached = false;

  // ---------------------------------------------------------------------------
  // Clipboard Tracking Parameter Stripping
  // ---------------------------------------------------------------------------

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

  function updateCopyListener() {
    const ts = getThumbnailSettings();
    const wantCopyClean = isThumbnailMasterOn() && Boolean(ts["strip-tracking-params"]);
    if (wantCopyClean && !copyListenerAttached) {
      document.addEventListener("copy", handleCopyStripTracking, true);
      copyListenerAttached = true;
    } else if (!wantCopyClean && copyListenerAttached) {
      document.removeEventListener("copy", handleCopyStripTracking, true);
      copyListenerAttached = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Thumbnail Quick-Save (+) Bookmark Buttons
  // ---------------------------------------------------------------------------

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
        (card &&
          card.matches &&
          card.matches("ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-reel-item-renderer"))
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
    ensurePositionedHost(btnHost, "shinkuBmPrevPosition");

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
        const nextLib = { ...state.shinkuLibrary };
        delete nextLib[latest.videoId];
        state.shinkuLibrary = nextLib;
        updateAllThumbnailBookmarkButtons();
        postToBridge("SHINKU__saveToLibrary", { videoId: latest.videoId, remove: true });
      } else {
        state.shinkuLibrary = {
          ...state.shinkuLibrary,
          [latest.videoId]: { ...(state.shinkuLibrary[latest.videoId] || {}), ...latest }
        };
        updateAllThumbnailBookmarkButtons();
        postToBridge("SHINKU__saveToLibrary", { videoId: latest.videoId, entry: latest });
      }
    });

    btnHost.appendChild(btn);
  }

  function syncThumbnailBookmarkButtons() {
    if (!state.userSetting) return;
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
  // Thumbnails, Titles & Links Transforms
  // ---------------------------------------------------------------------------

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
    if (!state.userSetting) return;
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
          ? currentSrc.match(
              /\/(?:vi|vi_webp)\/([^/]+)\/(maxresdefault|hq720|hqdefault|mqdefault|sddefault)\.(jpg|webp)/i
            )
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

  ctx.modules.thumbnails = {
    updateCopyListener,
    syncThumbnailBookmarkButtons,
    removeAllThumbnailBookmarkButtons,
    updateAllThumbnailBookmarkButtons,
    applyTitleAndThumbnailTransforms
  };
})();
