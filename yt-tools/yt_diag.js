/**
 * Lightweight, rate-limited diagnostic reporter for Shinku YouTube Tools.
 * Runs in BOTH MAIN world (forwards over bridge port) and ISOLATED world
 * (forwards via chrome.runtime.sendMessage to the background aggregator).
 *
 * Zero dependencies on native host or SystemLogger so yt-tools-standalone
 * keeps full parity. Never throws and never recurses.
 */
(function (root) {
  "use strict";

  if (root.SHINKU_YT_DIAG) {
    return;
  }

  const MAX_PENDING = 20;
  const RATE_WINDOW_MS = 10_000;
  const MAX_REPORTS_PER_WINDOW = 10;
  const PER_KEY_COOLDOWN_MS = 4_000;

  const EXTENSION_MARKERS = [
    "yt_diag.js",
    "yt_core.js",
    "yt_content.js",
    "yt_player.js",
    "yt_feed_filter.js",
    "yt_hover_guard.js",
    "yt_thumbnails.js",
    "yt_subscriptions.js",
    "yt_shadow_resume.js",
    "yt_bridge.js",
    "yt_bridge_data.js",
    "yt_bridge_transport.js",
    "yt_defaults.js",
    "SHINKU_YT_"
  ];

  const SECRET_PARAM_RE =
    /([?&;,\s])(token|auth|authorization|cookie|cookies|session|sig|signature|key|api_key|apikey|access_token|password|secret)=([^&#\s;,]+)/gi;
  const URL_QUERY_RE = /\b(https?:\/\/[^\s?#]+)\?[^\s#)]+/gi;

  const isIsolatedWorld =
    typeof chrome !== "undefined" && Boolean(chrome?.runtime?.sendMessage);
  const defaultContext = isIsolatedWorld ? "yt_bridge" : "yt_main";

  let isReporting = false;
  let globalHandlersAttached = false;
  let bridgeForwarder = null;
  let windowStart = 0;
  let windowCount = 0;
  const recentKeys = new Map();
  const pendingQueue = [];

  function safeExtId() {
    try {
      return isIsolatedWorld && chrome?.runtime?.id ? String(chrome.runtime.id) : "";
    } catch (_err) {
      return "";
    }
  }

  function sanitizeText(raw, maxLen) {
    try {
      if (raw === null || raw === undefined) return "";
      let text = String(raw);
      text = text.replace(URL_QUERY_RE, "$1");
      text = text.replace(SECRET_PARAM_RE, "$1$2=<redacted>");
      text = text.replace(/\r\n?/g, "\n").trim();
      if (text.length > maxLen) {
        return text.slice(0, maxLen - 1) + "…";
      }
      return text;
    } catch (_err) {
      return "";
    }
  }

  function sanitizeCurrentUrlPath() {
    try {
      const host = String(window.location?.hostname || "").toLowerCase();
      const path = String(window.location?.pathname || "/");
      return sanitizeText(host ? `${host}${path}` : path, 160);
    } catch (_err) {
      return "";
    }
  }

  function shouldThrottle(key, now) {
    if (now - windowStart > RATE_WINDOW_MS) {
      windowStart = now;
      windowCount = 0;
    }
    windowCount += 1;
    if (windowCount > MAX_REPORTS_PER_WINDOW) {
      return true;
    }

    const prev = recentKeys.get(key);
    if (prev !== undefined && now - prev < PER_KEY_COOLDOWN_MS) {
      return true;
    }
    if (recentKeys.size > 100) {
      for (const [k, ts] of recentKeys.entries()) {
        if (now - ts > RATE_WINDOW_MS) recentKeys.delete(k);
      }
    }
    recentKeys.set(key, now);
    return false;
  }

  function isOurScriptError(filename, stack) {
    const combined = `${filename || ""}\n${stack || ""}`;
    if (!combined.trim()) return false;
    const extId = safeExtId();
    if (extId && combined.includes(`chrome-extension://${extId}`)) {
      return true;
    }
    for (const marker of EXTENSION_MARKERS) {
      if (combined.includes(marker)) {
        return true;
      }
    }
    return false;
  }

  function buildEntry(level, area, message, extra) {
    const opts = extra && typeof extra === "object" ? extra : {};
    const msg = sanitizeText(
      message instanceof Error ? message.message || String(message) : message,
      300
    );
    if (!msg) return null;
    const stackSource =
      opts.stack || (message instanceof Error ? message.stack : "") || "";
    return {
      level: level === "error" ? "error" : "warn",
      context: sanitizeText(opts.context || defaultContext, 48) || defaultContext,
      area: sanitizeText(area || "general", 64) || "general",
      message: msg,
      stackSnippet: sanitizeText(stackSource, 500),
      urlPath: sanitizeText(opts.urlPath || sanitizeCurrentUrlPath(), 160),
      ...(opts.code ? { code: sanitizeText(opts.code, 64) } : {})
    };
  }

  function sendToBackground(entry) {
    try {
      if (!isIsolatedWorld || !chrome?.runtime?.id) return;
      const res = chrome.runtime.sendMessage({
        action: "shinku_diag_record",
        entry
      });
      if (res && typeof res.catch === "function") {
        res.catch(() => {});
      }
    } catch (_err) {
      void _err;
    }
  }

  function dispatchEntry(entry) {
    if (isIsolatedWorld) {
      sendToBackground(entry);
      return;
    }
    if (typeof bridgeForwarder === "function") {
      try {
        bridgeForwarder(entry);
      } catch (_err) {
        void _err;
      }
      return;
    }
    if (pendingQueue.length < MAX_PENDING) {
      pendingQueue.push(entry);
    }
  }

  function report(level, area, message, extra) {
    if (isReporting) return false;
    isReporting = true;
    try {
      const entry = buildEntry(level, area, message, extra);
      if (!entry) return false;
      const key = `${entry.context}|${entry.area}|${entry.code || entry.message.slice(0, 100)}`;
      if (shouldThrottle(key, Date.now())) {
        return false;
      }
      dispatchEntry(entry);
      return true;
    } catch (_err) {
      return false;
    } finally {
      isReporting = false;
    }
  }

  function warn(area, message, extra) {
    return report("warn", area, message, extra);
  }

  function error(area, message, extra) {
    return report("error", area, message, extra);
  }

  function forwardFromMain(payload) {
    if (!isIsolatedWorld || !payload || typeof payload !== "object") return false;
    return report(payload.level === "error" ? "error" : "warn", payload.area || "yt_main", payload.message || "", {
      context: "yt_main",
      stack: payload.stackSnippet || payload.stack || "",
      urlPath: payload.urlPath || "",
      code: payload.code || ""
    });
  }

  function setBridgeForwarder(fn) {
    bridgeForwarder = typeof fn === "function" ? fn : null;
    if (bridgeForwarder && pendingQueue.length > 0) {
      const batch = pendingQueue.splice(0, pendingQueue.length);
      for (const entry of batch) {
        try {
          bridgeForwarder(entry);
        } catch (_err) {
          void _err;
        }
      }
    }
  }

  function attachGlobalHandlers() {
    if (globalHandlersAttached || typeof window === "undefined" || !window.addEventListener) {
      return;
    }
    globalHandlersAttached = true;

    window.addEventListener("error", (event) => {
      try {
        const filename = event?.filename || "";
        const err = event?.error;
        const stack = err?.stack || "";
        if (!isOurScriptError(filename, stack)) return;
        const msg = (err && err.message) || event?.message || (err ? String(err) : "Uncaught error");
        error("uncaught", msg, { stack });
      } catch (_err) {
        void _err;
      }
    });

    window.addEventListener("unhandledrejection", (event) => {
      try {
        const reason = event?.reason;
        const stack = reason?.stack || "";
        if (!isOurScriptError("", stack)) return;
        const msg = reason ? reason.message || String(reason) : "Unhandled rejection";
        error("unhandledrejection", msg, { stack });
      } catch (_err) {
        void _err;
      }
    });
  }

  function resetForTests() {
    windowStart = 0;
    windowCount = 0;
    recentKeys.clear();
    pendingQueue.length = 0;
  }

  root.SHINKU_YT_DIAG = {
    report,
    warn,
    error,
    forwardFromMain,
    setBridgeForwarder,
    attachGlobalHandlers,
    isOurScriptError,
    resetForTests
  };
})(globalThis);
