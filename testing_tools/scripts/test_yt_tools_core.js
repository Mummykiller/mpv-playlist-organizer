/**
 * YouTube Tools unit tests: defaults, bridge, service, and core lifecycle regressions.
 */
const assert = require("node:assert").strict;
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { JSDOM } = require("jsdom");
const { ROOT, createChromeMock, runScriptInDom } = require("./yt_tools_test_harness.js");

async function testYtDefaults() {
	const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
		url: "https://www.youtube.com/",
		runScripts: "outside-only",
	});
	try {
		runScriptInDom(dom, "yt-tools/yt_defaults.js");
		const win = dom.window;
		assert.ok(win.SHINKU_YT_DEFAULTS, "SHINKU_YT_DEFAULTS should be defined");
		assert.ok(win.SHINKU_YT_DEFAULTS["frame-removal-settings"], "frame-removal-settings present");
		assert.strictEqual(win.SHINKU_YT_DEFAULTS["frame-removal-settings"]["playables-removal"], true);
		assert.ok(win.SHINKU_YT_DEFAULTS["distraction-settings"], "distraction-settings present");
		assert.strictEqual(win.SHINKU_YT_DEFAULTS["distraction-settings"]["distraction-master"], true);
		assert.ok(win.SHINKU_YT_DEFAULTS["video-player-settings"], "video-player-settings present");
		assert.ok(win.SHINKU_YT_DEFAULTS["thumbnail-title-settings"], "thumbnail-title-settings present");
		assert.strictEqual(win.SHINKU_YT_DEFAULTS["thumbnail-title-settings"]["hover-preview-guard"], true);
		assert.strictEqual(win.SHINKU_YT_DEFAULTS["thumbnail-title-settings"]["hover-preview-delay"], 3);
		assert.ok(win.SHINKU_YT_DEFAULTS["playlist-manager"], "playlist-manager present");
		assert.ok(Array.isArray(win.SHINKU_YT_QUALITIES) && win.SHINKU_YT_QUALITIES.length > 0);
		assert.ok(Array.isArray(win.SHINKU_YT_SPEEDS) && win.SHINKU_YT_SPEEDS.length > 0);
		assert.ok(Array.isArray(win.SHINKU_YT_CODECS) && win.SHINKU_YT_CODECS.length > 0);
		assert.ok(Array.isArray(win.SHINKU_YT_UI_SCHEMA) && win.SHINKU_YT_UI_SCHEMA.length === 6);
	} finally {
		dom.window.close();
	}
}

async function testYtBridge() {
	const svc = await import(pathToFileURL(path.join(ROOT, "background/yt_tools_service.js")).href);
	const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
		url: "https://www.youtube.com/watch?v=abc12345678",
		runScripts: "outside-only",
	});
	const intervals = [];
	const timeouts = [];
	const mock = createChromeMock({
		shinkuYtToolsEnabled: true,
		shinkuExtensionSettings: {
			"video-player-settings": { pause: false },
		},
		shinkuLibrary: {
			abc12345678: { id: "abc12345678", videoId: "abc12345678", currentTime: 12 },
		},
	});
	const origGlobalChrome = global.chrome;
	global.chrome = mock.chrome;
	mock.chrome.runtime.sendMessage = async (msg) => {
		if (msg?.action === "shinku_yt_library_mutate") {
			return svc.handleYtLibraryMutation(msg, {
				tab: { id: 1, url: "https://www.youtube.com/watch?v=abc12345678" },
			});
		}
		return { success: true };
	};

	const postedMessages = [];
	let bridgePort = null;
	const origPostMessage = dom.window.postMessage.bind(dom.window);
	dom.window.postMessage = (msg, targetOrigin, transfer) => {
		postedMessages.push(msg);
		if (msg?.type === "SHINKU__bridgeReady" && Array.isArray(transfer) && transfer[0]) {
			bridgePort = transfer[0];
			bridgePort.onmessage = (e) => {
				if (e?.data) postedMessages.push(e.data);
			};
			bridgePort.start?.();
		}
		return origPostMessage(msg, targetOrigin);
	};

	const origSetInterval = dom.window.setInterval.bind(dom.window);
	const origClearInterval = dom.window.clearInterval.bind(dom.window);
	const origSetTimeout = dom.window.setTimeout.bind(dom.window);
	const origClearTimeout = dom.window.clearTimeout.bind(dom.window);

	dom.window.setInterval = (fn, ms, ...args) => {
		const id = origSetInterval(fn, ms, ...args);
		intervals.push(id);
		return id;
	};
	dom.window.setTimeout = (fn, ms, ...args) => {
		const id = origSetTimeout(fn, ms, ...args);
		timeouts.push(id);
		return id;
	};

	try {
		runScriptInDom(dom, "yt-tools/yt_defaults.js");
		runScriptInDom(dom, "yt-tools/yt_bridge.js", { chrome: mock.chrome, MessageChannel });

		await new Promise((r) => origSetTimeout(r, 30));

		// Merged defaults should have been persisted
		assert.strictEqual(
			mock.localData.shinkuExtensionSettings["video-player-settings"].pause,
			false,
			"User override preserved"
		);
		assert.strictEqual(
			mock.localData.shinkuExtensionSettings["video-player-settings"]["quality-selection"],
			"hd1080",
			"Default key merged"
		);
		assert.ok(
			postedMessages.some((m) => m.type === "SHINKU__bridgeReady"),
			"Bridge announces readiness"
		);
		assert.ok(bridgePort, "Bridge transfers MessagePort on SHINKU__bridgeReady");
		bridgePort.postMessage({ type: "SHINKU__portAck" });
		await new Promise((r) => origSetTimeout(r, 20));
		assert.ok(
			postedMessages.some((m) => m.type === "SHINKU__userSetting"),
			"Bridge posts initial settings"
		);

		// Raw unauthenticated window.postMessage RPCs must be rejected
		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: {
					type: "SHINKU__saveToLibrary",
					data: { videoId: "spoofed1234", entry: { title: "Spoofed" } },
				},
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);
		await new Promise((r) => origSetTimeout(r, 20));
		assert.strictEqual(
			mock.localData.shinkuLibrary.spoofed1234,
			undefined,
			"Raw unauthenticated window.postMessage SHINKU__saveToLibrary must be rejected"
		);

		// Request library over authenticated MessagePort
		bridgePort.postMessage({ type: "SHINKU__requestLibrary" });
		await new Promise((r) => origSetTimeout(r, 20));
		const libMsg = postedMessages.find((m) => m.type === "SHINKU__Library");
		assert.ok(libMsg && libMsg.data.abc12345678, "Bridge returns shinkuLibrary");

		// Save to library & remove over authenticated MessagePort
		bridgePort.postMessage({
			type: "SHINKU__saveToLibrary",
			data: {
				videoId: "xyz98765432",
				entry: {
					title: "New Vid",
					currentTime: 5,
					url: "https://www.youtube.com/watch?v=xyz98765432",
					thumbnail: "https://i.ytimg.com/vi/xyz98765432/mqdefault.jpg",
					evilInjected: "drop-me",
				},
			},
		});
		await new Promise((r) => origSetTimeout(r, 20));
		assert.strictEqual(mock.localData.shinkuLibrary.xyz98765432.title, "New Vid");
		assert.strictEqual(
			mock.localData.shinkuLibrary.xyz98765432.evilInjected,
			undefined,
			"handleSaveToLibrary must strip non-allowlisted fields"
		);

		// Reject invalid videoId and unsafe javascript: URLs
		bridgePort.postMessage({
			type: "SHINKU__saveToLibrary",
			data: { videoId: "../bad id!", entry: { title: "Bad" } },
		});
		bridgePort.postMessage({
			type: "SHINKU__saveToLibrary",
			data: {
				videoId: "safeVid1234",
				entry: {
					title: "Unsafe URL Test",
					url: "javascript:alert(1)",
					thumbnail: "data:text/html,<script>alert(1)</script>",
				},
			},
		});
		await new Promise((r) => origSetTimeout(r, 20));
		assert.strictEqual(
			mock.localData.shinkuLibrary["../bad id!"],
			undefined,
			"handleSaveToLibrary must reject invalid videoId"
		);
		assert.strictEqual(mock.localData.shinkuLibrary.safeVid1234.title, "Unsafe URL Test");
		assert.strictEqual(
			mock.localData.shinkuLibrary.safeVid1234.url,
			undefined,
			"handleSaveToLibrary must reject javascript: url"
		);
		assert.strictEqual(
			mock.localData.shinkuLibrary.safeVid1234.thumbnail,
			undefined,
			"handleSaveToLibrary must reject non-http(s) thumbnail"
		);

		// mergeSettingsWithDefaults must filter FORBIDDEN_KEYS at category and inner key levels
		const poisoned = JSON.parse(
			'{"__proto__":{"polluted":true},"constructor":{"bad":1},"video-player-settings":{"pause":true,"constructor":"evil","prototype":"evil"},"custom-cat":{"__proto__":{"x":1},"ok":1}}'
		);
		await mock.chrome.storage.local.set({ shinkuExtensionSettings: poisoned });
		await new Promise((r) => origSetTimeout(r, 20));
		const updateMsg = [...postedMessages].reverse().find((m) => m.type === "SHINKU__updateUserSetting");
		assert.ok(updateMsg, "Storage change forwards sanitized settings");
		assert.strictEqual(Object.prototype.hasOwnProperty.call(updateMsg.data, "__proto__"), false);
		assert.strictEqual(Object.prototype.hasOwnProperty.call(updateMsg.data, "constructor"), false);
		assert.strictEqual(
			Object.prototype.hasOwnProperty.call(updateMsg.data["video-player-settings"], "constructor"),
			false
		);
		assert.strictEqual(
			Object.prototype.hasOwnProperty.call(updateMsg.data["video-player-settings"], "prototype"),
			false
		);
		assert.strictEqual(
			Object.prototype.hasOwnProperty.call(updateMsg.data["custom-cat"], "__proto__"),
			false
		);
		assert.strictEqual(updateMsg.data["custom-cat"].ok, 1);
		assert.strictEqual(({}).polluted, undefined, "Object.prototype must not be polluted");

		// Runtime message shinku_yt_save_current_video awaits correlated SHINKU__saveToLibrary response
		let sentResp = null;
		const saveDone = new Promise((resolve) => {
			for (const listener of mock.runtimeListeners) {
				listener({ action: "shinku_yt_save_current_video" }, {}, (r) => {
					sentResp = r;
					resolve(r);
				});
			}
		});
		await new Promise((r) => origSetTimeout(r, 15));
		const saveReqMsg = [...postedMessages].reverse().find((m) => m.type === "SHINKU__saveCurrentVideo");
		assert.ok(saveReqMsg && saveReqMsg.data?.saveRequestId, "Bridge posts correlated SHINKU__saveCurrentVideo");
		bridgePort.postMessage({
			type: "SHINKU__saveToLibrary",
			data: {
				videoId: "abc12345678",
				saveRequestId: saveReqMsg.data.saveRequestId,
				entry: { title: "Live Captured Title", currentTime: 42 },
			},
		});
		await saveDone;
		assert.strictEqual(sentResp?.success, true);
		assert.strictEqual(sentResp?.saved, true);
		assert.strictEqual(sentResp?.videoId, "abc12345678");

		// Storage change forwarding
		await mock.chrome.storage.local.set({ shinkuYtToolsEnabled: false });
		await new Promise((r) => origSetTimeout(r, 15));
		assert.ok(postedMessages.some((m) => m.type === "SHINKU__toolsDisabled"));

		// Re-enable before testing SPA navigation (navigation is gated on toolsEnabled)
		await mock.chrome.storage.local.set({ shinkuYtToolsEnabled: true });

		// SPA navigation to /live/<id>
		dom.reconfigure({ url: "https://www.youtube.com/live/liveVid12345" });
		dom.window.dispatchEvent(new dom.window.Event("yt-navigate-finish"));
		await new Promise((r) => origSetTimeout(r, 15));
		const navMsg = postedMessages.find((m) => m.type === "SHINKU__NEW_YOUTUBE_URL");
		assert.ok(navMsg, "SPA navigation posts SHINKU__NEW_YOUTUBE_URL");
		assert.strictEqual(navMsg.videoId, "liveVid12345");
	} finally {
		global.chrome = origGlobalChrome;
		bridgePort?.close?.();
		for (const id of intervals) origClearInterval(id);
		for (const id of timeouts) origClearTimeout(id);
		dom.window.close();
	}
}

async function testYtToolsService() {
	const mock = createChromeMock({ shinkuYtToolsEnabled: true });
	const origChrome = global.chrome;
	const origFetch = global.fetch;

	global.chrome = mock.chrome;
	global.fetch = async () => ({
		ok: true,
		async json() {
			return { title: "Fetched Title", author_name: "Fetched Channel" };
		},
	});

	try {
		const svc = await import(pathToFileURL(path.join(ROOT, "background/yt_tools_service.js")).href);

		// extractYouTubeVideoId
		assert.strictEqual(svc.extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
		assert.strictEqual(svc.extractYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
		assert.strictEqual(svc.extractYouTubeVideoId("https://www.youtube.com/shorts/shortId1234"), "shortId1234");
		assert.strictEqual(svc.extractYouTubeVideoId("https://www.youtube.com/live/liveId12345"), "liveId12345");
		assert.strictEqual(svc.extractYouTubeVideoId("https://example.com/watch?v=123"), null);

		// syncYtToolsRegistration scopes matches strictly to www.youtube.com, m.youtube.com, and youtube.com
		const enabled = await svc.syncYtToolsRegistration();
		assert.strictEqual(enabled, true);
		assert.strictEqual(mock.registeredScripts.length, 2);
		for (const script of mock.registeredScripts) {
			assert.deepStrictEqual(script.matches, [
				"https://www.youtube.com/*",
				"https://m.youtube.com/*",
				"https://youtube.com/*",
			]);
		}

		// handleSaveYouTubeLinkToLibrary writes canonical superset schema
		const res = await svc.handleSaveYouTubeLinkToLibrary("https://www.youtube.com/watch?v=vid12345678", null);
		assert.deepStrictEqual(res, { success: true, videoId: "vid12345678" });
		const saved = mock.localData.shinkuLibrary.vid12345678;
		assert.strictEqual(saved.id, "vid12345678");
		assert.strictEqual(saved.videoId, "vid12345678");
		assert.strictEqual(saved.title, "Fetched Title");
		assert.strictEqual(saved.channel, "Fetched Channel");
		assert.strictEqual(saved.uploader, "Fetched Channel");
		assert.strictEqual(saved.thumbnail, "https://i.ytimg.com/vi/vid12345678/mqdefault.jpg");
		assert.strictEqual(saved.url, "https://www.youtube.com/watch?v=vid12345678");
		assert.strictEqual(saved.currentTime, 0);
		assert.strictEqual(saved.duration, 0);
		assert.strictEqual(typeof saved.updatedAt, "number");

		// syncTabActionIcon switches icon when yt-dominant-on-youtube is enabled
		const iconCalls = [];
		const titleCalls = [];
		mock.chrome.action = {
			async setIcon(arg) {
				iconCalls.push(arg);
			},
			async setTitle(arg) {
				titleCalls.push(arg);
			},
		};
		await mock.chrome.storage.local.set({
			shinkuExtensionSettings: {
				"playlist-manager": { "yt-dominant-on-youtube": true },
			},
		});
		await svc.syncTabActionIcon(42, "https://www.youtube.com/watch?v=abc");
		assert.strictEqual(iconCalls[0].tabId, 42);
		assert.strictEqual(iconCalls[0].path[16], "yt-tools/icons/icon16.png", "Uses YT icon on youtube.com when dominant");
		assert.strictEqual(titleCalls[0].title, "Shinku's YouTube Tools");

		await svc.syncTabActionIcon(43, "https://example.com/");
		assert.strictEqual(iconCalls[1].path[16], "images/icon16.png", "Uses MPV icon on non-YouTube pages");
		assert.strictEqual(titleCalls[1].title, "MPV Playlist Organizer");

		// Dominant icon is gated on playlist-manager master switch
		await mock.chrome.storage.local.set({
			shinkuExtensionSettings: {
				"playlist-manager": { "playlist-manager": false, "yt-dominant-on-youtube": true },
			},
		});
		await svc.syncTabActionIcon(44, "https://www.youtube.com/watch?v=abc");
		assert.strictEqual(
			iconCalls[2].path[16],
			"images/icon16.png",
			"Uses MPV icon when playlist-manager master is disabled"
		);
		assert.strictEqual(titleCalls[2].title, "MPV Playlist Organizer");
	} finally {
		global.chrome = origChrome;
		global.fetch = origFetch;
	}
}

async function testYtDisableBeforeDomContentLoaded() {
	const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
		url: "https://www.youtube.com/",
		runScripts: "outside-only",
	});
	const realBody = dom.window.document.body;
	let currentBody = null;
	Object.defineProperty(dom.window.document, "body", {
		configurable: true,
		get: () => currentBody,
	});

	let observeCalls = 0;
	class SpyMutationObserver {
		observe() {
			observeCalls++;
		}
		disconnect() {}
	}

	try {
		runScriptInDom(dom, "yt-tools/yt_defaults.js");
		runScriptInDom(dom, "yt-tools/yt_content.js", {
			MutationObserver: SpyMutationObserver,
		});

		// Trigger initContentFilter while document.body is null -> registers DOMContentLoaded
		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: { type: "SHINKU__userSetting", data: dom.window.SHINKU_YT_DEFAULTS },
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);
		assert.strictEqual(observeCalls, 0, "Observer should not attach while body is null");

		// Disable tools before DOMContentLoaded fires
		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: { type: "SHINKU__toolsDisabled" },
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);

		// Now body becomes available and DOMContentLoaded fires
		currentBody = realBody;
		dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));

		assert.strictEqual(
			observeCalls,
			0,
			"DOMContentLoaded after disableToolsState must not attach feedObserver"
		);
	} finally {
		dom.window.close();
	}
}

async function testYtBridgeAliveAndContentConnectedRegressions() {
	// 1. yt_bridge: mainContentAlive must NOT be set by bridge's own postToMain echo
	const bridgeDom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
		url: "https://www.youtube.com/watch?v=echoTest123",
		runScripts: "outside-only",
	});
	const bridgeIntervals = [];
	const bridgeTimeouts = [];
	const bridgeMock = createChromeMock({
		shinkuYtToolsEnabled: true,
		shinkuExtensionSettings: {},
		shinkuLibrary: {},
	});
	const origBridgeSetInterval = bridgeDom.window.setInterval.bind(bridgeDom.window);
	const origBridgeClearInterval = bridgeDom.window.clearInterval.bind(bridgeDom.window);
	const origBridgeSetTimeout = bridgeDom.window.setTimeout.bind(bridgeDom.window);
	const origBridgeClearTimeout = bridgeDom.window.clearTimeout.bind(bridgeDom.window);
	bridgeDom.window.setInterval = (fn, ms, ...args) => {
		const id = origBridgeSetInterval(fn, ms, ...args);
		bridgeIntervals.push(id);
		return id;
	};
	bridgeDom.window.setTimeout = (fn, ms, ...args) => {
		const id = origBridgeSetTimeout(fn, ms, ...args);
		bridgeTimeouts.push(id);
		return id;
	};

	try {
		runScriptInDom(bridgeDom, "yt-tools/yt_defaults.js");
		runScriptInDom(bridgeDom, "yt-tools/yt_bridge.js", { chrome: bridgeMock.chrome });
		await new Promise((r) => origBridgeSetTimeout(r, 30));

		// Simulate bridge's own postToMain echo arriving on window
		bridgeDom.window.dispatchEvent(
			new bridgeDom.window.MessageEvent("message", {
				data: { type: "SHINKU__bridgeReady", data: {} },
				source: bridgeDom.window,
				origin: bridgeDom.window.location.origin,
			})
		);
		bridgeDom.window.dispatchEvent(
			new bridgeDom.window.MessageEvent("message", {
				data: { type: "SHINKU__userSetting", data: {} },
				source: bridgeDom.window,
				origin: bridgeDom.window.location.origin,
			})
		);

		let saveResp = null;
		for (const listener of bridgeMock.runtimeListeners) {
			listener({ action: "shinku_yt_save_current_video" }, {}, (r) => {
				saveResp = r;
			});
		}
		assert.strictEqual(
			saveResp?.success,
			false,
			"mainContentAlive must remain false after bridge-to-MAIN echo messages"
		);
		assert.strictEqual(saveResp?.saved, false);

		// Once a genuine MAIN-to-bridge message arrives, mainContentAlive becomes true
		const svcEcho = await import(pathToFileURL(path.join(ROOT, "background/yt_tools_service.js")).href);
		const origEchoChrome = global.chrome;
		global.chrome = bridgeMock.chrome;
		bridgeMock.chrome.runtime.sendMessage = async (msg) => {
			if (msg?.action === "shinku_yt_library_mutate") {
				return svcEcho.handleYtLibraryMutation(msg, { tab: { id: 9, url: "https://www.youtube.com/watch?v=echoTest123" } });
			}
			return { success: true };
		};
		const echoPosted = [];
		const origEchoPost = bridgeDom.window.postMessage.bind(bridgeDom.window);
		bridgeDom.window.postMessage = (msg, targetOrigin) => {
			echoPosted.push(msg);
			return origEchoPost(msg, targetOrigin);
		};
		try {
			bridgeDom.window.dispatchEvent(
				new bridgeDom.window.MessageEvent("message", {
					data: { type: "SHINKU__requestSettings" },
					source: bridgeDom.window,
					origin: bridgeDom.window.location.origin,
				})
			);
			const saveRespPromise = new Promise((resolve) => {
				for (const listener of bridgeMock.runtimeListeners) {
					listener({ action: "shinku_yt_save_current_video" }, {}, (r) => {
						saveResp = r;
						resolve(r);
					});
				}
			});
			const saveCmd = [...echoPosted].reverse().find((m) => m.type === "SHINKU__saveCurrentVideo");
			assert.ok(saveCmd?.data?.saveRequestId, "Bridge sends correlated saveRequestId");
			bridgeDom.window.dispatchEvent(
				new bridgeDom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__saveToLibrary",
						data: {
							videoId: "echoTest123",
							saveRequestId: saveCmd.data.saveRequestId,
							entry: { title: "Echo Title", currentTime: 10 },
						},
					},
					source: bridgeDom.window,
					origin: bridgeDom.window.location.origin,
				})
			);
			await saveRespPromise;
			assert.strictEqual(saveResp?.success, true, "mainContentAlive becomes true after MAIN-to-bridge message");
			assert.strictEqual(saveResp?.videoId, "echoTest123");
		} finally {
			global.chrome = origEchoChrome;
		}
	} finally {
		for (const id of bridgeIntervals) origBridgeClearInterval(id);
		for (const id of bridgeTimeouts) origBridgeClearTimeout(id);
		bridgeDom.window.close();
	}

	// 2. yt_content: bridgeConnected becomes true on SHINKU__userSetting even without SHINKU__bridgeReady
	const contentDom = new JSDOM(
		`<!DOCTYPE html><html><body>
			<div id="movie_player">
				<video class="html5-main-video"></video>
				<div class="ytp-right-controls"></div>
			</div>
		</body></html>`,
		{ url: "https://www.youtube.com/watch?v=connVid0001", runScripts: "outside-only" }
	);
	const contentTimeouts = [];
	const origContentSetTimeout = contentDom.window.setTimeout.bind(contentDom.window);
	const origContentClearTimeout = contentDom.window.clearTimeout.bind(contentDom.window);
	contentDom.window.setTimeout = (fn, ms, ...args) => {
		const id = origContentSetTimeout(fn, ms, ...args);
		contentTimeouts.push(id);
		return id;
	};
	const postedMessages = [];
	contentDom.window.postMessage = (msg) => {
		postedMessages.push(msg);
	};
	const video = contentDom.window.document.querySelector("video");
	Object.defineProperty(video, "duration", { configurable: true, get: () => 120 });
	Object.defineProperty(video, "currentTime", { configurable: true, get: () => 119, set: () => {} });
	Object.defineProperty(video, "readyState", { configurable: true, get: () => 2 });

	try {
		runScriptInDom(contentDom, "yt-tools/yt_defaults.js");
		runScriptInDom(contentDom, "yt-tools/yt_content.js", {
			requestAnimationFrame: () => 0,
			cancelAnimationFrame: () => {},
		});

		const settings = JSON.parse(JSON.stringify(contentDom.window.SHINKU_YT_DEFAULTS));
		settings["playlist-manager"]["playlist-manager"] = true;
		settings["playlist-manager"]["auto-update-library"] = true;
		settings["playlist-manager"]["auto-next"] = true;

		// Send SHINKU__userSetting & SHINKU__Library WITHOUT SHINKU__bridgeReady
		contentDom.window.dispatchEvent(
			new contentDom.window.MessageEvent("message", {
				data: { type: "SHINKU__userSetting", data: settings },
				source: contentDom.window,
				origin: contentDom.window.location.origin,
			})
		);
		contentDom.window.dispatchEvent(
			new contentDom.window.MessageEvent("message", {
				data: {
					type: "SHINKU__Library",
					data: {
						connVid0001: { id: "connVid0001", videoId: "connVid0001", updatedAt: 2000, done: false },
						connVid0002: { id: "connVid0002", videoId: "connVid0002", updatedAt: 1000, done: false },
					},
				},
				source: contentDom.window,
				origin: contentDom.window.location.origin,
			})
		);

		video.dispatchEvent(new contentDom.window.Event("ended"));
		const endSaveMsg = postedMessages.filter((m) => m.type === "SHINKU__saveToLibrary").pop();
		assert.ok(
			typeof endSaveMsg?.data?.saveId === "string" && endSaveMsg.data.saveId.startsWith("end_"),
			"bridgeConnected set via SHINKU__userSetting causes auto-next to attach saveId and wait for ack"
		);
	} finally {
		for (const id of contentTimeouts) origContentClearTimeout(id);
		contentDom.window.close();
	}
}

async function testYtRound3AuditRegressions() {
	// 1. H1 + M9: MessageChannel re-bind after __shinkuYtContentTeardown & raw postMessage rejection
	{
		const dom = new JSDOM(
			`<!doctype html><html><body>
				<ytd-rich-item-renderer id="proto-card">
					<a id="proto-link" href="//youtu.be/abc12345678?si=stripme">Proto</a>
				</ytd-rich-item-renderer>
			</body></html>`,
			{ url: "https://www.youtube.com/", runScripts: "outside-only" }
		);
		dom.window.requestAnimationFrame = () => 1;
		dom.window.cancelAnimationFrame = () => {};

		// Minimal synchronous-ish MessageChannel shim on dom.window
		class FakePort {
			constructor() {
				this.onmessage = null;
				this._peer = null;
				this._closed = false;
			}
			postMessage(data) {
				if (this._closed || !this._peer || this._peer._closed) return;
				const peer = this._peer;
				setTimeout(() => {
					if (!peer._closed && typeof peer.onmessage === "function") {
						peer.onmessage({ data });
					}
				}, 0);
			}
			close() {
				this._closed = true;
			}
		}
		class FakeMessageChannel {
			constructor() {
				this.port1 = new FakePort();
				this.port2 = new FakePort();
				this.port1._peer = this.port2;
				this.port2._peer = this.port1;
			}
		}
		dom.window.MessageChannel = FakeMessageChannel;

		// Deliver window.postMessage with origin + ports attached (JSDOM sets origin="" on native postMessage
		// and rejects custom MessagePort objects in MessageEventInit)
		let domClosed = false;
		dom.window.postMessage = (data, _origin, transfer) => {
			setTimeout(() => {
				if (domClosed) return;
				const ev = new dom.window.MessageEvent("message", {
					data,
					source: dom.window,
					origin: dom.window.location.origin,
				});
				if (transfer && transfer.length) {
					Object.defineProperty(ev, "ports", { value: transfer });
				}
				dom.window.dispatchEvent(ev);
			}, 0);
		};

		runScriptInDom(dom, "yt-tools/yt_defaults.js");
		const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
		settings["thumbnail-title-settings"]["thumbnail-master"] = true;
		settings["thumbnail-title-settings"]["strip-tracking-params"] = true;

		dom.window.chrome = {
			runtime: {
				id: "test-ext-id",
				onMessage: { addListener: () => {} },
				sendMessage: (_msg, cb) => {
					if (typeof cb === "function") cb({ success: true });
					return Promise.resolve({ success: true });
				},
			},
			storage: {
				local: {
					get: async () => ({
						shinkuExtensionSettings: settings,
						shinkuYtToolsEnabled: true,
					}),
					set: async () => {},
				},
				onChanged: { addListener: () => {} },
			},
		};

		try {
			runScriptInDom(dom, "yt-tools/yt_content.js");

			// M9: Raw window.postMessage RPC before bridgePort binds must be ignored when MessageChannel exists
			const fakeSettings = JSON.parse(JSON.stringify(settings));
			fakeSettings["thumbnail-title-settings"]["strip-tracking-params"] = true;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: fakeSettings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(
				dom.window.document.getElementById("proto-link").getAttribute("href"),
				"//youtu.be/abc12345678?si=stripme",
				"M9: Raw postMessage SHINKU__userSetting must be ignored when MessageChannel is available"
			);

			// Load yt_bridge.js — should establish MessageChannel and deliver settings
			runScriptInDom(dom, "yt-tools/yt_bridge.js");
			await new Promise((r) => setTimeout(r, 40));

			// Low #3: Protocol-relative //youtu.be/ URL must strip si= without losing host
			const cleanedHref = dom.window.document.getElementById("proto-link").getAttribute("href");
			assert.strictEqual(
				cleanedHref,
				"https://youtu.be/abc12345678",
				`Low #3: Protocol-relative URL must not be rewritten as relative path, got: ${cleanedHref}`
			);

			// H1: Tear down yt_content.js, wait past 600ms init retry window, reset link href, and re-inject yt_content.js
			dom.window.document.getElementById("proto-link").setAttribute("href", "//youtu.be/xyz98765432?si=again");
			dom.window.__shinkuYtContentTeardown();
			await new Promise((r) => setTimeout(r, 650));

			// Re-inject yt_content.js after retry window expired — SHINKU__requestSettings must trigger a fresh port handshake
			runScriptInDom(dom, "yt-tools/yt_content.js");
			await new Promise((r) => setTimeout(r, 80));

			const reInjectedHref = dom.window.document.getElementById("proto-link").getAttribute("href");
			assert.strictEqual(
				reInjectedHref,
				"https://youtu.be/xyz98765432",
				`H1: Delayed re-injected yt_content.js must re-bind to yt_bridge.js and receive settings, got: ${reInjectedHref}`
			);
		} finally {
			domClosed = true;
			if (typeof dom.window.__shinkuYtContentTeardown === "function") {
				dom.window.__shinkuYtContentTeardown();
			}
			dom.window.close();
		}
	}

	// 2. M4: onPageHide(persisted: true) preserves AudioContext; persisted: false closes it
	{
		const dom = new JSDOM(
			`<!doctype html><html><body><div id="movie_player"><video class="html5-main-video"></video></div></body></html>`,
			{ url: "https://www.youtube.com/watch?v=bfcache1234", runScripts: "outside-only" }
		);
		dom.window.requestAnimationFrame = () => 1;
		dom.window.cancelAnimationFrame = () => {};

		let closeCalls = 0;
		class FakeAudioContext {
			constructor() {
				this.state = "running";
				this.destination = {};
			}
			createMediaElementSource() {
				return { connect: () => {}, disconnect: () => {} };
			}
			createGain() {
				return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} };
			}
			resume() {
				return Promise.resolve();
			}
			close() {
				closeCalls++;
				this.state = "closed";
				return Promise.resolve();
			}
		}
		dom.window.AudioContext = FakeAudioContext;
		const video = dom.window.document.querySelector("video");
		Object.defineProperty(video, "readyState", { configurable: true, get: () => 2 });

		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_content.js");

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["video-player-settings"]["video-settings"] = true;
			settings["video-player-settings"]["volume-boost-enable"] = true;
			settings["video-player-settings"]["volume-boost-level"] = 200;

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			const persistedEv = new dom.window.Event("pagehide");
			Object.defineProperty(persistedEv, "persisted", { value: true });
			dom.window.dispatchEvent(persistedEv);
			assert.strictEqual(closeCalls, 0, "M4: pagehide with persisted=true must NOT close AudioContext");

			const unloadEv = new dom.window.Event("pagehide");
			Object.defineProperty(unloadEv, "persisted", { value: false });
			dom.window.dispatchEvent(unloadEv);
			assert.strictEqual(closeCalls, 1, "M4: pagehide with persisted=false must close AudioContext");
		} finally {
			dom.window.close();
		}
	}
}

async function main() {
	await testYtDefaults();
	await testYtBridge();
	await testYtToolsService();
	await testYtDisableBeforeDomContentLoaded();
	await testYtBridgeAliveAndContentConnectedRegressions();
	await testYtRound3AuditRegressions();
	console.log("test_yt_tools_core passed!");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
