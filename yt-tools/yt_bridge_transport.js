/**
 * MessageChannel port transport, timeout-backed RPC request maps, and SPA
 * navigation tracker for the ISOLATED-world Shinku YouTube Tools bridge.
 */
(function (root) {
  "use strict";

  if (root.SHINKU_YT_BRIDGE_TRANSPORT) {
    return;
  }

  function closePortSafe(port) {
    if (!port) return;
    try {
      port.onmessage = null;
      port.close?.();
    } catch (_err) {
      console.debug("[Shinku YT Bridge] closePortSafe skipped:", _err?.message || _err);
    }
  }

  function createPortTransport(options) {
    const { targetOrigin, isContextValid, onInvalidated, onMessage } = options;

    let bridgePort = null;
    let portAcked = false;
    const pendingBridgePorts = [];
    let initRetryTimer1 = null;
    let initRetryTimer2 = null;

    function clearInitRetries() {
      if (initRetryTimer1 !== null) {
        clearTimeout(initRetryTimer1);
        initRetryTimer1 = null;
      }
      if (initRetryTimer2 !== null) {
        clearTimeout(initRetryTimer2);
        initRetryTimer2 = null;
      }
    }

    function clearPendingBridgePorts(keepPort) {
      while (pendingBridgePorts.length > 0) {
        const p = pendingBridgePorts.pop();
        if (p && p !== keepPort) {
          closePortSafe(p);
        }
      }
    }

    function closeBridgePort() {
      if (bridgePort) {
        closePortSafe(bridgePort);
        bridgePort = null;
      }
      clearPendingBridgePorts(null);
      portAcked = false;
    }

    function postToMain(type, data, extra) {
      try {
        const payload = extra ? { ...extra, type, data } : { type, data };
        if (portAcked && bridgePort) {
          bridgePort.postMessage(payload);
        } else {
          window.postMessage(payload, targetOrigin);
        }
      } catch (_err) {
        globalThis.SHINKU_YT_DIAG?.warn?.("bridge_transport", _err?.message || "postToMain failed", { code: "post_to_main_failed" });
        console.debug("[Shinku YT Bridge] postToMain failed:", _err?.message || _err);
      }
    }

    function sendBridgeReady() {
      try {
        if (typeof MessageChannel === "function") {
          const bridgeChannel = new MessageChannel();
          const port1 = bridgeChannel.port1;
          while (pendingBridgePorts.length >= 3) {
            closePortSafe(pendingBridgePorts.shift());
          }
          pendingBridgePorts.push(port1);
          port1.onmessage = (e) => {
            if (!isContextValid()) {
              onInvalidated();
              return;
            }
            onMessage(e.data, true, port1);
          };
          port1.start?.();
          window.postMessage({ type: "SHINKU__bridgeReady", data: {} }, targetOrigin, [bridgeChannel.port2]);
        } else {
          window.postMessage({ type: "SHINKU__bridgeReady", data: {} }, targetOrigin);
        }
      } catch (_err) {
        globalThis.SHINKU_YT_DIAG?.warn?.("bridge_transport", _err?.message || "sendBridgeReady failed", { code: "bridge_ready_failed" });
        console.debug("[Shinku YT Bridge] sendBridgeReady failed:", _err?.message || _err);
      }
    }

    function handlePortAck(sourcePort) {
      if (portAcked && bridgePort && sourcePort && sourcePort !== bridgePort) {
        closePortSafe(sourcePort);
        return false;
      }
      if (sourcePort) {
        bridgePort = sourcePort;
      }
      portAcked = true;
      clearPendingBridgePorts(bridgePort);
      return true;
    }

    function isStalePort(sourcePort) {
      return Boolean(portAcked && bridgePort && sourcePort && sourcePort !== bridgePort);
    }

    function isPortAcked() {
      return portAcked;
    }

    function scheduleInitRetries(onRetry) {
      clearInitRetries();
      const runRetry = () => {
        if (!isContextValid()) {
          onInvalidated();
          return;
        }
        if (!portAcked && typeof MessageChannel === "function") {
          sendBridgeReady();
        }
        if (typeof onRetry === "function") {
          onRetry();
        }
      };
      initRetryTimer1 = setTimeout(() => {
        initRetryTimer1 = null;
        runRetry();
      }, 150);
      initRetryTimer2 = setTimeout(() => {
        initRetryTimer2 = null;
        runRetry();
      }, 600);
    }

    // Listen for MAIN-world messages (only accept RPCs on raw window.postMessage
    // when MessageChannel is unavailable in stripped test environments).
    function onWindowMessage(event) {
      if (!isContextValid()) {
        onInvalidated();
        return;
      }
      if (event.source !== window || event.origin !== targetOrigin) {
        return;
      }
      if (typeof MessageChannel === "function") {
        if (!portAcked && event.data?.type === "SHINKU__requestSettings") {
          sendBridgeReady();
        }
        return;
      }
      onMessage(event.data, false, null);
    }

    function attachWindowListener() {
      window.addEventListener("message", onWindowMessage);
    }

    function detachWindowListener() {
      window.removeEventListener("message", onWindowMessage);
    }

    return {
      postToMain,
      sendBridgeReady,
      closeBridgePort,
      onWindowMessage,
      clearInitRetries,
      scheduleInitRetries,
      handlePortAck,
      isStalePort,
      isPortAcked,
      attachWindowListener,
      detachWindowListener
    };
  }

  function createPendingRequestMap(options) {
    const {
      prefix,
      timeoutMs,
      timeoutResponse,
      cancelResponse,
      validateResponse,
      debugLabel = "sendResponse"
    } = options;

    let counter = 0;
    const pendingMap = new Map();

    function settle(requestId, response) {
      const pending = pendingMap.get(requestId);
      if (!pending) return;
      pendingMap.delete(requestId);
      clearTimeout(pending.timer);
      const finalResponse =
        typeof validateResponse === "function" ? validateResponse(pending, response) : response;
      if (typeof pending.sendResponse === "function") {
        try {
          pending.sendResponse(finalResponse);
        } catch (_err) {
          console.debug(`[Shinku YT Bridge] ${debugLabel} skipped:`, _err?.message || _err);
        }
      }
    }

    function register(sendResponse, meta = {}) {
      const requestId = `${prefix}_${++counter}_${Date.now()}`;
      const timer = setTimeout(() => {
        globalThis.SHINKU_YT_DIAG?.warn?.("bridge_rpc", `RPC timeout (${prefix}, ${timeoutMs}ms)`, { code: `rpc_timeout_${prefix}` });
        const resp = typeof timeoutResponse === "function" ? timeoutResponse(meta) : timeoutResponse;
        settle(requestId, resp);
      }, timeoutMs);
      pendingMap.set(requestId, { ...meta, timer, sendResponse });
      return requestId;
    }

    function get(requestId) {
      return pendingMap.get(requestId);
    }

    function clearAll(overrideResponse) {
      const resp = overrideResponse !== undefined ? overrideResponse : cancelResponse;
      for (const [reqId] of [...pendingMap.entries()]) {
        settle(reqId, resp);
      }
    }

    return {
      register,
      get,
      settle,
      clearAll
    };
  }

  function createNavTracker(options) {
    const { isContextValid, isToolsEnabled, onInvalidated, extractVideoId, onNavigate } = options;

    let lastNavSignature = "";
    let navIntervalId = null;

    function getNavSignature() {
      const url = new URL(window.location.href);
      const v = url.searchParams.get("v") || "";
      return `${url.pathname}|${v}`;
    }

    function checkAndNotify() {
      if (!isContextValid()) {
        onInvalidated();
        return;
      }
      if (!isToolsEnabled()) {
        return;
      }
      const sig = getNavSignature();
      if (sig === lastNavSignature) {
        return;
      }
      lastNavSignature = sig;
      const videoId = extractVideoId(window.location.href);
      onNavigate(videoId, window.location.href);
    }

    function startInterval() {
      if (navIntervalId === null) {
        navIntervalId = setInterval(checkAndNotify, 500);
      }
    }

    function stopInterval() {
      if (navIntervalId !== null) {
        clearInterval(navIntervalId);
        navIntervalId = null;
      }
    }

    function init() {
      lastNavSignature = getNavSignature();
      window.addEventListener("yt-navigate-finish", checkAndNotify);
      window.addEventListener("popstate", checkAndNotify);
    }

    function teardown() {
      stopInterval();
      window.removeEventListener("yt-navigate-finish", checkAndNotify);
      window.removeEventListener("popstate", checkAndNotify);
    }

    return {
      getNavSignature,
      checkAndNotify,
      startInterval,
      stopInterval,
      init,
      teardown
    };
  }

  root.SHINKU_YT_BRIDGE_TRANSPORT = {
    createPortTransport,
    createPendingRequestMap,
    createNavTracker
  };
})(globalThis);
