/**
 * Subscribed channels reader (/feed/channels + continuation + DOM fallback)
 * for Shinku YouTube Tools (MAIN world).
 */
(function () {
  "use strict";

  const ctx = window.__SHINKU_YT_INTERNAL;
  if (!ctx) {
    return;
  }

  const { constants, dom } = ctx;
  const { CHANNEL_FORBIDDEN_KEYS } = constants;
  const { normalizeChannelHandle } = dom;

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

  ctx.modules.subscriptions = {
    scrapeSubscribedChannels
  };
})();
