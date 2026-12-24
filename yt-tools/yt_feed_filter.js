/**
 * Feed & card filtering, channel filter-proofing, peek-hidden overlay,
 * distraction styles, live chat removal, and home-to-subs redirect
 * for Shinku YouTube Tools (MAIN world).
 */
(function () {
  "use strict";

  const ctx = window.__SHINKU_YT_INTERNAL;
  if (!ctx) {
    return;
  }

  const { state, constants, dom, settings, bridge } = ctx;
  const {
    DISTRACTION_STYLE_ID,
    PEEK_HIDDEN_CLASS,
    PEEK_BADGE_CLASS,
    PEEK_STYLE_ID,
    CHANNEL_EXEMPT_BTN_ID,
    CHANNEL_EXEMPT_BTN_CLASS,
    CHANNEL_FORBIDDEN_KEYS
  } = constants;
  const {
    extractVideoId,
    isWatchPage,
    isChannelHeaderPage,
    parseFiniteNumber,
    upsertStyleTag,
    restoreInlineStyleProp,
    ensurePositionedHost,
    normalizeChannelHandle,
    normalizeChannelId,
    normalizeChannelName
  } = dom;
  const {
    getFrameSettings,
    getDistractionSettings,
    isFrameMasterOn,
    isDistractionMasterOn
  } = settings;
  const { postToBridge } = bridge;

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

  let lastChannelRulesSig = null;
  let lastBlockedKeywordsSig = null;
  let lastDurationFilterSig = null;
  const hiddenCategories = new Set();

  // ---------------------------------------------------------------------------
  // Distraction Styles, Live Chat Removal & Home Redirect
  // ---------------------------------------------------------------------------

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
    if (
      !state.toolsEnabled ||
      !isDistractionMasterOn() ||
      !getDistractionSettings()["hide-live-chat"] ||
      !isWatchPage()
    ) {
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

  // ---------------------------------------------------------------------------
  // Feed & Frame Removal (with clean attribute-based restore on hot-reload)
  // ---------------------------------------------------------------------------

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
    state.channelRulesIndex = {
      byChannelId,
      byHandle,
      byName,
      hasRules,
      sig: sigParts.join("|")
    };
    return state.channelRulesIndex;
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
    const idx = state.channelRulesIndex;
    if (!idx || !idx.hasRules || !channelInfo || !category) {
      return false;
    }
    const sets = [];
    if (channelInfo.channelId) {
      const s = idx.byChannelId.get(channelInfo.channelId);
      if (s) sets.push(s);
    }
    if (channelInfo.handle) {
      const s = idx.byHandle.get(channelInfo.handle);
      if (s) sets.push(s);
    }
    if (channelInfo.name) {
      const s = idx.byName.get(channelInfo.name);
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
    ensurePositionedHost(el, "shinkuPeekPrevPosition");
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
    const active = state.toolsEnabled && isFrameMasterOn() && state.peekHidden;
    if (active) {
      upsertStyleTag(
        PEEK_STYLE_ID,
        `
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
}`
      );
      const hiddenEls = document.querySelectorAll("[data-shinku-hidden]");
      for (const el of hiddenEls) {
        applyPeekStyleToCard(el);
      }
    } else {
      upsertStyleTag(PEEK_STYLE_ID, "");
      const peekedEls = document.querySelectorAll(`.${PEEK_HIDDEN_CLASS}, [data-shinku-hidden]`);
      for (const el of peekedEls) {
        removePeekStyleFromCard(el);
        if (state.toolsEnabled && isFrameMasterOn() && el.hasAttribute("data-shinku-hidden")) {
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
    if (!state.userSetting) return;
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
    const currentChannelRulesSig = state.channelRulesIndex ? state.channelRulesIndex.sig : "";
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

    const hasChannelRules = Boolean(state.channelRulesIndex && state.channelRulesIndex.hasRules);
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
        if (state.peekHidden) {
          applyPeekStyleToCard(el);
        } else {
          el.style.display = "none";
        }
      }
    }
    syncPeekHiddenStyles();
  }

  // ---------------------------------------------------------------------------
  // One-Click "Filter-Proof Channel" Button (/watch & Channel Headers)
  // ---------------------------------------------------------------------------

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
    const idx = state.channelRulesIndex;
    if (!idx || !idx.hasRules || !channelInfo) {
      return false;
    }
    const sets = [];
    if (channelInfo.channelId) {
      const s = idx.byChannelId.get(channelInfo.channelId.toLowerCase());
      if (s) sets.push(s);
    }
    if (channelInfo.handle) {
      const s = idx.byHandle.get(channelInfo.handle.toLowerCase());
      if (s) sets.push(s);
    }
    if (channelInfo.name) {
      const s = idx.byName.get(normalizeChannelName(channelInfo.name));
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
    if (!state.toolsEnabled || !state.userSetting) {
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

  function resetFilterSignatures() {
    lastBlockedKeywordsSig = null;
    lastChannelRulesSig = null;
    lastDurationFilterSig = null;
  }

  ctx.modules.feedFilter = {
    syncDistractionStyle,
    syncLiveChatRemoval,
    applyHomeToSubsRedirect,
    rebuildChannelRulesIndex,
    applyContentFilter,
    syncPeekHiddenStyles,
    syncChannelFilterProofButton,
    removeChannelFilterProofButton,
    resetFilterSignatures
  };
})();
