/**
 * Unit tests for Shinku's YouTube Tools sub-extension:
 * 1. yt-tools/yt_defaults.js
 * 2. yt-tools/yt_bridge.js
 * 3. yt-tools/yt_content.js
 * 4. background/yt_tools_service.js
 * 5. popup/popup_youtube.js
 */
const assert = require("node:assert").strict;
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "../..");

function createChromeMock(initialLocal = {}) {
	const localData = { ...initialLocal };
	const storageListeners = [];
	const runtimeListeners = [];
	const registeredScripts = [];

	return {
		localData,
		storageListeners,
		runtimeListeners,
		registeredScripts,
		chrome: {
			storage: {
				local: {
					async get(keys) {
						if (Array.isArray(keys)) {
							const out = {};
							for (const k of keys) {
								if (Object.prototype.hasOwnProperty.call(localData, k)) {
									out[k] = localData[k];
								}
							}
							return out;
						}
						if (typeof keys === "string") {
							return Object.prototype.hasOwnProperty.call(localData, keys)
								? { [keys]: localData[keys] }
								: {};
						}
						return { ...localData };
					},
					async set(obj) {
						const changes = {};
						for (const [k, v] of Object.entries(obj)) {
							changes[k] = { oldValue: localData[k], newValue: v };
							localData[k] = v;
						}
						for (const fn of storageListeners) {
							fn(changes, "local");
						}
					},
				},
				onChanged: {
					addListener(fn) {
						storageListeners.push(fn);
					},
				},
			},
			runtime: {
				onMessage: {
					addListener(fn) {
						runtimeListeners.push(fn);
					},
				},
				async sendMessage() {
					return { success: true };
				},
			},
			scripting: {
				async getRegisteredContentScripts({ ids } = {}) {
					if (!Array.isArray(ids)) return [...registeredScripts];
					return registeredScripts.filter((s) => ids.includes(s.id));
				},
				async registerContentScripts(scripts) {
					registeredScripts.push(...scripts);
				},
				async unregisterContentScripts({ ids } = {}) {
					for (let i = registeredScripts.length - 1; i >= 0; i--) {
						if (!ids || ids.includes(registeredScripts[i].id)) {
							registeredScripts.splice(i, 1);
						}
					}
				},
				async executeScript() {
					return [];
				},
			},
			tabs: {
				async query() {
					return [];
				},
				async sendMessage() {
					return { success: true };
				},
				create() {},
			},
		},
	};
}

function runScriptInDom(dom, relPath, extraGlobals = {}) {
	const code = fs.readFileSync(path.join(ROOT, relPath), "utf8");
	const ctx = dom.getInternalVMContext();
	Object.assign(ctx, extraGlobals);
	vm.runInContext(code, ctx, { filename: relPath });
}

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

async function testYtContentGuardsAndSchema() {
	const dom = new JSDOM(
		`<!DOCTYPE html><html><body>
			<div id="movie_player">
				<video class="html5-main-video"></video>
				<div class="ytp-right-controls"></div>
			</div>
			<h1 class="ytd-watch-metadata"><yt-formatted-string>Test Video Title</yt-formatted-string></h1>
			<ytd-watch-metadata><div id="channel-name"><a>Test Channel</a></div></ytd-watch-metadata>
		</body></html>`,
		{
			url: "https://www.youtube.com/live/live1234567",
			runScripts: "outside-only",
		}
	);

	const timeouts = [];
	const origSetTimeout = dom.window.setTimeout.bind(dom.window);
	const origClearTimeout = dom.window.clearTimeout.bind(dom.window);
	dom.window.setTimeout = (fn, ms, ...args) => {
		const id = origSetTimeout(fn, ms, ...args);
		timeouts.push(id);
		return id;
	};
	dom.window.requestAnimationFrame = () => 1;
	dom.window.cancelAnimationFrame = () => {};

	const postedMessages = [];
	const origPostMessage = dom.window.postMessage.bind(dom.window);
	dom.window.postMessage = (msg, targetOrigin) => {
		postedMessages.push(msg);
		return origPostMessage(msg, targetOrigin);
	};

	const player = dom.window.document.getElementById("movie_player");
	const video = dom.window.document.querySelector("video.html5-main-video");

	let currentPlayerVideoId = "staleOldId1";
	const qualityCalls = [];
	const seekCalls = [];
	let pauseCalled = false;

	player.getVideoData = () => ({ video_id: currentPlayerVideoId });
	player.setPlaybackQualityRange = (q) => qualityCalls.push(q);
	player.setPlaybackQuality = () => {};
	player.seekTo = (t) => seekCalls.push(t);
	player.pauseVideo = () => {
		pauseCalled = true;
	};
	player.getPlayerState = () => 1;

	Object.defineProperty(video, "readyState", { configurable: true, get: () => currentReadyState });
	Object.defineProperty(video, "duration", { configurable: true, get: () => 200 });
	Object.defineProperty(video, "currentTime", { configurable: true, get: () => 45, set: () => {} });
	Object.defineProperty(video, "paused", { configurable: true, get: () => false });
	let currentReadyState = 0;

	let assignedUrl = null;
	const locationProxy = new Proxy(
		{},
		{
			get(_target, prop) {
				if (prop === "assign") {
					return (u) => {
						assignedUrl = u;
					};
				}
				const val = Reflect.get(dom.window.location, prop, dom.window.location);
				return typeof val === "function" ? val.bind(dom.window.location) : val;
			},
		}
	);
	const windowProxy = new Proxy(dom.window, {
		get(target, prop) {
			if (prop === "location") return locationProxy;
			if (prop === "window" || prop === "globalThis" || prop === "self") return windowProxy;
			if (prop === "addEventListener") {
				return (type, fn, opts) => {
					if (type !== "message") return target.addEventListener(type, fn, opts);
					return target.addEventListener(
						type,
						(ev) => {
							const wrapped = new Proxy(ev, {
								get(t, p) {
									if (p === "source") return windowProxy;
									const v = Reflect.get(t, p, t);
									return typeof v === "function" ? v.bind(t) : v;
								},
							});
							return fn.call(windowProxy, wrapped);
						},
						opts
					);
				};
			}
			const val = Reflect.get(target, prop, target);
			return typeof val === "function" ? val.bind(target) : val;
		},
		set(target, prop, value) {
			return Reflect.set(target, prop, value, target);
		},
	});

	try {
		runScriptInDom(dom, "yt-tools/yt_defaults.js");
		const contentCode = fs.readFileSync(path.join(ROOT, "yt-tools/yt_content.js"), "utf8");
		const contentCtx = vm.createContext({
			window: windowProxy,
			globalThis: windowProxy,
			self: windowProxy,
			document: dom.window.document,
			URL: dom.window.URL,
			MutationObserver: dom.window.MutationObserver,
			setTimeout: dom.window.setTimeout,
			clearTimeout: dom.window.clearTimeout,
			requestAnimationFrame: dom.window.requestAnimationFrame,
			cancelAnimationFrame: dom.window.cancelAnimationFrame,
			console,
		});
		vm.runInContext(contentCode, contentCtx, { filename: "yt-tools/yt_content.js" });

		const defaults = dom.window.SHINKU_YT_DEFAULTS;
		// Send library with saved timestamp and multiple entries for sorting test
		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: {
					type: "SHINKU__Library",
					data: {
						live1234567: { id: "live1234567", videoId: "live1234567", currentTime: 50, updatedAt: 2000 },
						olderVid001: { id: "olderVid001", videoId: "olderVid001", currentTime: 10, updatedAt: 1000 },
						newestVid02: { id: "newestVid02", videoId: "newestVid02", currentTime: 20, updatedAt: 3000 },
					},
				},
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);

		// First userSetting triggers initWatchPage(0) while player.getVideoData().video_id is stale
		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: { type: "SHINKU__userSetting", data: defaults },
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);

		assert.strictEqual(qualityCalls.length, 0, "Stale player video_id must block applyQualityLock");
		assert.strictEqual(seekCalls.length, 0, "Stale player video_id must block applyFastResume");
		assert.strictEqual(pauseCalled, false, "Stale player video_id must block applyAutoPause");

		// Now player updates video_id, but readyState is still 0
		currentPlayerVideoId = "live1234567";
		await new Promise((r) => origSetTimeout(r, 270));
		assert.strictEqual(qualityCalls.length, 0, "readyState < 1 must defer applyQualityLock");
		assert.strictEqual(seekCalls.length, 0, "readyState < 1 must defer applyFastResume");
		assert.strictEqual(pauseCalled, false, "readyState < 1 must defer applyAutoPause");
		// /live/<id> isWatchPage() should have created the plus button
		assert.ok(
			dom.window.document.getElementById("Shinku-plus-button"),
			"isWatchPage() includes /live/<id> and renders bookmark button"
		);

		// Trigger loadedmetadata with readyState >= 1
		currentReadyState = 1;
		video.dispatchEvent(new dom.window.Event("loadedmetadata"));
		assert.deepStrictEqual(qualityCalls, ["hd1080"], "Quality lock applied once metadata ready");
		assert.deepStrictEqual(seekCalls, [50], "Fast resume applied once metadata ready");

		// Test bookmarkVideo() canonical schema
		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: { type: "SHINKU__saveCurrentVideo" },
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);
		const saveMsg = postedMessages.find((m) => m.type === "SHINKU__saveToLibrary");
		assert.ok(saveMsg && saveMsg.data && saveMsg.data.entry, "bookmarkVideo posts SHINKU__saveToLibrary");
		const entry = saveMsg.data.entry;
		assert.strictEqual(entry.id, "live1234567");
		assert.strictEqual(entry.videoId, "live1234567");
		assert.strictEqual(entry.title, "Test Video Title");
		assert.strictEqual(entry.channel, "Test Channel");
		assert.strictEqual(entry.uploader, "Test Channel");
		assert.strictEqual(entry.thumbnail, "https://i.ytimg.com/vi/live1234567/mqdefault.jpg");
		assert.strictEqual(entry.url, "https://www.youtube.com/live/live1234567");
		assert.strictEqual(entry.currentTime, 45);
		assert.strictEqual(entry.duration, 200);
		assert.strictEqual(typeof entry.updatedAt, "number");

		// Test decoupled auto-next (auto-update-library: false, auto-next: true) + updatedAt descending sort
		const customSettings = JSON.parse(JSON.stringify(defaults));
		customSettings["playlist-manager"]["auto-update-library"] = false;
		customSettings["playlist-manager"]["auto-next"] = true;
		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: { type: "SHINKU__updateUserSetting", data: customSettings },
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);

		video.dispatchEvent(new dom.window.Event("ended"));
		const endSaveMsg = postedMessages.filter((m) => m.type === "SHINKU__saveToLibrary").pop();
		if (endSaveMsg?.data?.saveId) {
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__saveToLibraryAck", data: { saveId: endSaveMsg.data.saveId } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
		}
		// Sorted descending by updatedAt: [live1234567 (just bookmarked -> newest), newestVid02 (3000), olderVid001 (1000)]
		// Next after live1234567 is newestVid02
		assert.strictEqual(
			assignedUrl,
			"https://www.youtube.com/watch?v=newestVid02",
			"handleVideoEnded picks next video sorted by updatedAt descending"
		);
	} finally {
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

async function testPopupYoutube() {
	const dom = new JSDOM(
		`<!DOCTYPE html><html><body>
			<div id="popup-extension-tabs">
				<button class="ext-tab-btn active" data-ext-tab="mpv"></button>
				<button class="ext-tab-btn" data-ext-tab="yt"></button>
			</div>
			<span id="yt-tools-status-dot"></span>
			<div id="mini-controller-view"></div>
			<div id="folder-management-view"></div>
			<div id="youtube-tools-view" style="display:none">
				<input type="checkbox" id="yt-tools-master-enable" />
				<div id="yt-tools-disabled-notice"></div>
				<button class="yt-subview-btn active" data-yt-subview="library"></button>
				<button class="yt-subview-btn" data-yt-subview="settings"></button>
				<div id="yt-tools-library-panel">
					<div id="yt-library-list"></div>
					<div id="yt-library-empty"></div>
				</div>
				<div id="yt-tools-settings-panel" style="display:none">
					<div id="yt-video-player-settings"></div>
					<div id="yt-frame-removal-settings"></div>
					<div id="yt-playlist-manager-settings"></div>
				</div>
			</div>
		</body></html>`,
		{ url: "https://example.invalid/popup.html", runScripts: "outside-only" }
	);

	const origWindow = global.window;
	const origDocument = global.document;
	const origChrome = global.chrome;
	const origDefaults = global.SHINKU_YT_DEFAULTS;
	const origQualities = global.SHINKU_YT_QUALITIES;
	const origSchema = global.SHINKU_YT_UI_SCHEMA;

	const mock = createChromeMock({
		shinkuYtToolsEnabled: false,
		shinkuExtensionSettings: {
			"video-player-settings": {
				"video-settings": true,
				"seek-override": 10,
			},
		},
		shinkuLibrary: {},
	});

	const svc = await import(pathToFileURL(path.join(ROOT, "background/yt_tools_service.js")).href);
	let sendMessageResult = { success: false, error: "Bridge error" };
	mock.chrome.runtime.sendMessage = async (msg) => {
		if (msg?.action === "shinku_yt_library_mutate") {
			return svc.handleYtLibraryMutation(msg, {});
		}
		return sendMessageResult;
	};

	global.window = dom.window;
	global.document = dom.window.document;
	global.chrome = mock.chrome;

	try {
		runScriptInDom(dom, "yt-tools/yt_defaults.js");
		global.SHINKU_YT_DEFAULTS = dom.window.SHINKU_YT_DEFAULTS;
		global.SHINKU_YT_QUALITIES = dom.window.SHINKU_YT_QUALITIES;
		// Test object-schema branch with groupId, controls, and masterKey
		global.SHINKU_YT_UI_SCHEMA = {
			"video-player-settings": {
				id: "video-player-settings",
				title: "Video Player Settings",
				masterKey: "video-settings",
				controls: [
					{ key: "seek-override", label: "Seek Seconds", type: "number", min: 1, max: 300 },
					{ key: "pause", label: "Auto-Pause", type: "toggle" },
				],
			},
		};

		const { createYouTubeToolsManager } = await import(
			pathToFileURL(path.join(ROOT, "popup/popup_youtube.js")).href
		);

		const statusCalls = [];
		const manager = createYouTubeToolsManager({
			showStatus: (msg, isErr) => statusCalls.push({ msg, isErr }),
		});
		await manager.initialize();

		const seekInput = document.getElementById("yt-setting-seek-override");
		assert.ok(seekInput, "Object-schema controls rendered");
		assert.ok(document.getElementById("yt-setting-video-settings"), "Object-schema masterKey auto-inserted");
		assert.strictEqual(seekInput.value, "10");

		// Clicking section header collapse button minimizes children without disabling master toggle
		const vpGroup = document.getElementById("yt-video-player-settings");
		const collapseBtn = vpGroup.querySelector(".yt-settings-collapse-btn");
		const childrenEl = vpGroup.querySelector(".yt-settings-children");
		assert.ok(collapseBtn && childrenEl, "Header collapse button and children container rendered");
		assert.strictEqual(childrenEl.classList.contains("collapsed"), false);
		collapseBtn.click();
		assert.strictEqual(childrenEl.classList.contains("collapsed"), true, "Header click minimizes section");
		assert.strictEqual(
			document.getElementById("yt-setting-video-settings").checked,
			true,
			"Minimizing section does not disable master toggle"
		);
		collapseBtn.click();
		assert.strictEqual(childrenEl.classList.contains("collapsed"), false, "Header click expands section again");

		// Empty number input restores previous value instead of saving 0
		seekInput.value = "";
		seekInput.dispatchEvent(new dom.window.Event("change"));
		assert.strictEqual(seekInput.value, "10", "Empty number input restores previous value");
		assert.strictEqual(
			mock.localData.shinkuExtensionSettings["video-player-settings"]["seek-override"],
			10,
			"Empty number input does not overwrite stored value with 0"
		);

		// Out-of-range number input clamps to max
		seekInput.value = "999";
		seekInput.dispatchEvent(new dom.window.Event("change"));
		assert.strictEqual(seekInput.value, "300", "Number input clamps to max");
		assert.strictEqual(mock.localData.shinkuExtensionSettings["video-player-settings"]["seek-override"], 300);

		// In-place storage.onChanged preserves DOM node identity and focus
		seekInput.focus();
		assert.strictEqual(document.activeElement, seekInput);
		seekInput.value = "42"; // user mid-edit value
		await mock.chrome.storage.local.set({
			shinkuExtensionSettings: {
				"video-player-settings": {
					"video-settings": true,
					"seek-override": 15,
					pause: false,
				},
			},
		});
		assert.strictEqual(
			document.getElementById("yt-setting-seek-override"),
			seekInput,
			"storage.onChanged updates in-place without recreating DOM nodes"
		);
		assert.strictEqual(seekInput.value, "42", "Focused input value preserved on storage.onChanged");
		assert.strictEqual(
			document.getElementById("yt-setting-pause").checked,
			false,
			"Unfocused control updated in-place on storage.onChanged"
		);

		// Master toggle reverts UI on set_yt_tools_enabled failure
		const masterCb = document.getElementById("yt-tools-master-enable");
		assert.strictEqual(masterCb.checked, false);
		masterCb.checked = true;
		masterCb.dispatchEvent(new dom.window.Event("change"));
		await new Promise((r) => setTimeout(r, 20));
		assert.strictEqual(masterCb.checked, false, "Master toggle reverted on failure");
		assert.ok(statusCalls.some((s) => s.isErr && s.msg.includes("Bridge error")));

		// Done subfolder: splits done videos, supports Clear Selected and Clear Folder
		await mock.chrome.storage.local.set({
			shinkuLibrary: {
				active1: { id: "active1", title: "Active Video", currentTime: 12, duration: 100, updatedAt: 300 },
				done1: { id: "done1", title: "Done One", currentTime: 90, duration: 90, done: true, doneAt: 200 },
				done2: { id: "done2", title: "Done Two", currentTime: 50, duration: 50, done: true, doneAt: 100 },
			},
		});

		const activeCards = document.querySelectorAll("#yt-library-list .yt-library-card");
		assert.strictEqual(activeCards.length, 1, "Active list only shows non-done videos");

		const doneFolder = document.getElementById("yt-library-done-folder");
		assert.ok(doneFolder && doneFolder.style.display !== "none", "Done subfolder is visible");
		assert.strictEqual(doneFolder.querySelector(".yt-done-folder-count").textContent, "2");

		// Expand Done subfolder
		doneFolder.querySelector(".yt-done-folder-header").click();
		const doneCheckboxes = doneFolder.querySelectorAll(".yt-done-select-checkbox");
		assert.strictEqual(doneCheckboxes.length, 2, "Done subfolder lists both done videos");

		const clearSelectedBtn = document.getElementById("yt-done-clear-selected");
		assert.strictEqual(clearSelectedBtn.disabled, true, "Clear Selected disabled when nothing selected");

		// Select first done video and clear selected
		doneCheckboxes[0].checked = true;
		doneCheckboxes[0].dispatchEvent(new dom.window.Event("change"));
		assert.strictEqual(clearSelectedBtn.disabled, false, "Clear Selected enabled when item selected");
		clearSelectedBtn.click();
		await new Promise((r) => setTimeout(r, 20));

		assert.strictEqual(mock.localData.shinkuLibrary.done1, undefined, "Selected done video removed");
		assert.ok(mock.localData.shinkuLibrary.done2, "Unselected done video preserved");
		assert.ok(mock.localData.shinkuLibrary.active1, "Active video preserved");

		// Clear entire Done folder requires two-click inline confirmation
		const clearAllBtn = document.getElementById("yt-done-clear-all");
		clearAllBtn.click();
		await new Promise((r) => setTimeout(r, 20));
		assert.ok(mock.localData.shinkuLibrary.done2, "First Clear Folder click only asks for confirmation");
		assert.ok(clearAllBtn.classList.contains("is-confirming"), "Clear Folder enters confirming state");

		clearAllBtn.click();
		await new Promise((r) => setTimeout(r, 20));

		assert.strictEqual(mock.localData.shinkuLibrary.done2, undefined, "All done videos cleared");
		assert.ok(mock.localData.shinkuLibrary.active1, "Active video still preserved after Clear Folder");
		assert.strictEqual(doneFolder.style.display, "none", "Done subfolder hidden when empty");

		// Switching top-level tab & subview persists and restores on next initialize()
		manager.switchExtTab("yt");
		manager.switchSubview("settings");
		await new Promise((r) => setTimeout(r, 20));
		assert.strictEqual(mock.localData.popupActiveExtTab, "yt");
		assert.strictEqual(mock.localData.popupYtSubview, "settings");

		const manager2 = createYouTubeToolsManager({});
		await manager2.initialize();
		assert.strictEqual(manager2.getActiveExtTab(), "yt", "Restores last active top-level tab");
		assert.strictEqual(
			document.getElementById("yt-tools-settings-panel").style.display,
			"flex",
			"Restores last active YT subview"
		);

		// Dominant-on-YouTube setting overrides popupActiveExtTab="mpv" on YouTube tabs
		mock.localData.shinkuYtToolsEnabled = true;
		mock.localData.popupActiveExtTab = "mpv";
		mock.localData.shinkuExtensionSettings = {
			"playlist-manager": { "yt-dominant-on-youtube": true },
		};
		mock.chrome.tabs.query = async () => [{ id: 9, url: "https://www.youtube.com/watch?v=xyz" }];
		const manager3 = createYouTubeToolsManager({});
		await manager3.initialize();
		assert.strictEqual(
			manager3.getActiveExtTab(),
			"yt",
			"Opens YT tab automatically on YouTube when yt-dominant-on-youtube is enabled"
		);

		// Dominant-on-YouTube is gated on playlist-manager master switch
		mock.localData.popupActiveExtTab = "mpv";
		mock.localData.shinkuExtensionSettings = {
			"playlist-manager": { "playlist-manager": false, "yt-dominant-on-youtube": true },
		};
		const manager4 = createYouTubeToolsManager({});
		await manager4.initialize();
		assert.strictEqual(
			manager4.getActiveExtTab(),
			"mpv",
			"Does not switch to YT tab when playlist-manager master is disabled"
		);
	} finally {
		global.window = origWindow;
		global.document = origDocument;
		global.chrome = origChrome;
		global.SHINKU_YT_DEFAULTS = origDefaults;
		global.SHINKU_YT_QUALITIES = origQualities;
		global.SHINKU_YT_UI_SCHEMA = origSchema;
		dom.window.close();
	}
}

async function testYtFeedFilterAndHoverGuard() {
	const dom = new JSDOM(
		`<!DOCTYPE html><html><body>
			<div id="movie_player">
				<video id="main-player-vid"></video>
				<ytd-thumbnail id="player-non-endscreen-thumb"><a id="thumbnail" href="/watch?v=main0001"></a></ytd-thumbnail>
				<div class="ytp-fullscreen-grid">
					<div class="ytp-fullscreen-grid-stills-container">
						<a id="modern-endscreen-still" class="ytp-modern-videowall-still" href="/watch?v=end00001">
							<div class="ytp-modern-videowall-still-image"></div>
						</a>
						<div id="nested-endscreen-still" class="ytp-modern-videowall-still">
							<a href="/watch?v=end00003">
								<yt-thumbnail-view-model id="endscreen-modern-thumb"></yt-thumbnail-view-model>
							</a>
						</div>
					</div>
				</div>
				<div class="html5-endscreen">
					<div class="ytp-endscreen-content">
						<a id="classic-endscreen-still" class="ytp-videowall-still" href="/watch?v=end00002">
							<div class="ytp-videowall-still-image"></div>
						</a>
					</div>
				</div>
			</div>
			<ytd-video-preview><video id="inline-preview-vid"></video></ytd-video-preview>
			<ytd-rich-section-renderer id="playables-section">
				<ytd-rich-shelf-renderer><h2 id="title">YouTube Playables</h2></ytd-rich-shelf-renderer>
			</ytd-rich-section-renderer>
			<ytd-rich-item-renderer id="playable-card">
				<ytd-mini-game-card-view-model><a href="/playables/123">Game</a></ytd-mini-game-card-view-model>
			</ytd-rich-item-renderer>
			<grid-shelf-view-model id="shorts-grid-shelf">
				<yt-shelf-header-layout><h2>Shorts</h2></yt-shelf-header-layout>
			</grid-shelf-view-model>
			<yt-lockup-view-model id="lockup-live">
				<yt-thumbnail-view-model><yt-thumbnail-badge-view-model>LIVE</yt-thumbnail-badge-view-model></yt-thumbnail-view-model>
			</yt-lockup-view-model>
			<yt-lockup-view-model id="lockup-streamed">
				<yt-content-metadata-view-model>Streamed 2 days ago</yt-content-metadata-view-model>
			</yt-lockup-view-model>
			<yt-lockup-view-model id="lockup-normal">
				<a class="yt-lockup-view-model__content-image" href="/watch?v=normal01">
					<yt-thumbnail-view-model id="modern-thumb"><img alt="" /></yt-thumbnail-view-model>
				</a>
				<yt-content-metadata-view-model>10K views • 1 day ago</yt-content-metadata-view-model>
			</yt-lockup-view-model>
			<ytd-rich-item-renderer id="classic-normal">
				<ytd-thumbnail id="classic-thumb">
					<a id="thumbnail" href="/watch?v=classic1"></a>
				</ytd-thumbnail>
			</ytd-rich-item-renderer>
		</body></html>`,
		{
			url: "https://www.youtube.com/",
			runScripts: "outside-only",
		}
	);

	const timeouts = [];
	const origSetTimeout = dom.window.setTimeout.bind(dom.window);
	const origClearTimeout = dom.window.clearTimeout.bind(dom.window);
	dom.window.setTimeout = (fn, ms, ...args) => {
		const id = origSetTimeout(fn, ms, ...args);
		timeouts.push(id);
		return id;
	};
	dom.window.requestAnimationFrame = () => 1;
	dom.window.cancelAnimationFrame = () => {};

	const windowProxy = new Proxy(dom.window, {
		get(target, prop) {
			if (prop === "window" || prop === "globalThis" || prop === "self") return windowProxy;
			if (prop === "addEventListener") {
				return (type, fn, opts) => {
					if (type !== "message") return target.addEventListener(type, fn, opts);
					return target.addEventListener(
						type,
						(ev) => {
							const wrapped = new Proxy(ev, {
								get(t, p) {
									if (p === "source") return windowProxy;
									const v = Reflect.get(t, p, t);
									return typeof v === "function" ? v.bind(t) : v;
								},
							});
							return fn.call(windowProxy, wrapped);
						},
						opts
					);
				};
			}
			const val = Reflect.get(target, prop, target);
			return typeof val === "function" ? val.bind(target) : val;
		},
		set(target, prop, value) {
			return Reflect.set(target, prop, value, target);
		},
	});

	try {
		runScriptInDom(dom, "yt-tools/yt_defaults.js");
		const contentCode = fs.readFileSync(path.join(ROOT, "yt-tools/yt_content.js"), "utf8");
		const contentCtx = vm.createContext({
			window: windowProxy,
			globalThis: windowProxy,
			self: windowProxy,
			document: dom.window.document,
			URL: dom.window.URL,
			MutationObserver: dom.window.MutationObserver,
			setTimeout: dom.window.setTimeout,
			clearTimeout: dom.window.clearTimeout,
			requestAnimationFrame: dom.window.requestAnimationFrame,
			cancelAnimationFrame: dom.window.cancelAnimationFrame,
			console,
		});
		vm.runInContext(contentCode, contentCtx, { filename: "yt-tools/yt_content.js" });

		const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
		settings["thumbnail-title-settings"]["hover-preview-delay"] = 0.05; // 50ms for fast test

		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: { type: "SHINKU__userSetting", data: settings },
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);

		const doc = dom.window.document;
		assert.strictEqual(doc.getElementById("playables-section").style.display, "none", "Playables shelf hidden");
		assert.strictEqual(doc.getElementById("playable-card").style.display, "none", "Playable card hidden");
		assert.strictEqual(doc.getElementById("shorts-grid-shelf").style.display, "none", "Grid Shorts shelf hidden");
		assert.strictEqual(doc.getElementById("lockup-live").style.display, "none", "Modern lockup live hidden");
		assert.strictEqual(doc.getElementById("lockup-streamed").style.display, "none", "Modern lockup streamed hidden");
		assert.strictEqual(doc.getElementById("lockup-normal").style.display, "", "Normal lockup remains visible");

		// Hover guard: must NOT attach to non-endscreen thumbnails inside #movie_player, MUST attach on normal thumbnails
		assert.strictEqual(
			doc.querySelectorAll("#player-non-endscreen-thumb .shinku-hover-shield").length,
			0,
			"Hover shield must not attach to non-endscreen thumbnails inside #movie_player"
		);
		const classicThumb = doc.getElementById("classic-thumb");
		const classicShield = classicThumb.querySelector(".shinku-hover-shield");
		assert.ok(classicShield, "Hover shield attached to classic ytd-thumbnail");
		assert.ok(doc.querySelector("#modern-thumb .shinku-hover-shield"), "Hover shield attached to yt-thumbnail-view-model");
		assert.strictEqual(
			doc.documentElement.classList.contains("shinku-hover-guard-locked"),
			true,
			"Hover guard lock class is set on documentElement while locked"
		);
		assert.ok(doc.getElementById("shinku-hover-guard-style"), "Hover guard lock style tag injected");

		// Verify hover & pointer/mousemove events are blocked while locked (except active drag with buttons !== 0)
		let thumbMouseoverCount = 0;
		let thumbMoveCount = 0;
		classicThumb.addEventListener("mouseover", () => {
			thumbMouseoverCount++;
		});
		classicThumb.addEventListener("mousemove", () => {
			thumbMoveCount++;
		});
		classicThumb.addEventListener("pointermove", () => {
			thumbMoveCount++;
		});
		classicShield.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
		assert.strictEqual(thumbMouseoverCount, 0, "mouseover blocked from reaching thumbnail while shield is active");
		classicShield.dispatchEvent(new dom.window.MouseEvent("mousemove", { bubbles: true, buttons: 0 }));
		classicShield.dispatchEvent(new dom.window.MouseEvent("pointermove", { bubbles: true, buttons: 0 }));
		assert.strictEqual(thumbMoveCount, 0, "mousemove/pointermove blocked when buttons === 0");
		classicShield.dispatchEvent(new dom.window.MouseEvent("mousemove", { bubbles: true, buttons: 1 }));
		assert.strictEqual(thumbMoveCount, 1, "mousemove allowed through when dragging (buttons === 1)");

		// Inline preview video play is paused while locked, main #movie_player video is never paused
		const inlineVid = doc.getElementById("inline-preview-vid");
		const mainVid = doc.getElementById("main-player-vid");
		let inlinePaused = false;
		let inlinePauseCount = 0;
		let mainPaused = false;
		let mainPauseCount = 0;
		Object.defineProperty(inlineVid, "paused", { get: () => inlinePaused, configurable: true });
		inlineVid.pause = () => {
			inlinePaused = true;
			inlinePauseCount++;
		};
		Object.defineProperty(mainVid, "paused", { get: () => mainPaused, configurable: true });
		mainVid.pause = () => {
			mainPaused = true;
			mainPauseCount++;
		};
		inlineVid.dispatchEvent(new dom.window.Event("play"));
		assert.ok(inlinePauseCount >= 1 && inlinePaused, "Inline preview video paused while guard is locked");
		mainVid.dispatchEvent(new dom.window.Event("play"));
		assert.strictEqual(mainPauseCount, 0, "Main #movie_player video is never paused by hover guard");

		// Leaving before delay cancels timer and keeps shield active
		classicShield.dispatchEvent(new dom.window.MouseEvent("mouseenter", { bubbles: false }));
		await new Promise((r) => origSetTimeout(r, 15));
		classicShield.dispatchEvent(new dom.window.MouseEvent("mouseleave", { bubbles: false }));
		await new Promise((r) => origSetTimeout(r, 60));
		assert.notStrictEqual(classicShield.style.display, "none", "Shield stays active if mouse leaves before delay");

		// Hovering for full delay unlocks shield and dispatches synthetic mouseover to underlying thumbnail
		classicShield.dispatchEvent(new dom.window.MouseEvent("mouseenter", { bubbles: false, clientX: 10, clientY: 20 }));
		await new Promise((r) => origSetTimeout(r, 80));
		assert.strictEqual(classicShield.style.display, "none", "Shield hidden after hover delay");
		assert.strictEqual(classicShield.style.pointerEvents, "none", "Shield pointerEvents disabled after hover delay");
		assert.ok(thumbMouseoverCount > 0, "Synthetic mouseover dispatched to thumbnail after delay");
		assert.strictEqual(
			doc.documentElement.classList.contains("shinku-hover-guard-locked"),
			false,
			"Hover guard lock class removed after delay unlocks shield"
		);
		inlinePaused = false;
		inlinePauseCount = 0;
		inlineVid.dispatchEvent(new dom.window.Event("play"));
		assert.strictEqual(inlinePauseCount, 0, "Inline preview video allowed to play after delay unlocks");

		// Moving mouse elsewhere on the page restores the shield and lock state for future hovers
		doc.body.dispatchEvent(new dom.window.MouseEvent("mousemove", { bubbles: true }));
		assert.strictEqual(classicShield.style.display, "block", "Shield restored when pointer moves away");
		assert.strictEqual(classicShield.style.pointerEvents, "auto", "Shield pointerEvents restored when pointer moves away");
		assert.strictEqual(
			doc.documentElement.classList.contains("shinku-hover-guard-locked"),
			true,
			"Hover guard lock class restored when pointer moves away"
		);
		inlinePaused = false;
		inlinePauseCount = 0;
		inlineVid.dispatchEvent(new dom.window.Event("play"));
		assert.ok(inlinePauseCount >= 1 && inlinePaused, "Inline preview video paused again once re-locked");

		// Empty string or null hover-preview-delay must fall back to 3000ms (never 0ms)
		for (const badDelay of ["", null]) {
			settings["thumbnail-title-settings"]["hover-preview-delay"] = badDelay;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__updateUserSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			classicShield.dispatchEvent(new dom.window.MouseEvent("mouseenter", { bubbles: false, clientX: 10, clientY: 20 }));
			await new Promise((r) => origSetTimeout(r, 40));
			assert.notStrictEqual(
				classicShield.style.display,
				"none",
				`hover-preview-delay=${JSON.stringify(badDelay)} must not unlock immediately (3000ms fallback)`
			);
			classicShield.dispatchEvent(new dom.window.MouseEvent("mouseleave", { bubbles: false }));
		}

		// Updating hover-preview-delay to a longer duration (0.12s = 120ms) is respected dynamically
		settings["thumbnail-title-settings"]["hover-preview-delay"] = 0.12;
		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: { type: "SHINKU__updateUserSetting", data: settings },
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);
		classicShield.dispatchEvent(new dom.window.MouseEvent("mouseenter", { bubbles: false, clientX: 10, clientY: 20 }));
		await new Promise((r) => origSetTimeout(r, 60));
		assert.notStrictEqual(classicShield.style.display, "none", "Shield stays locked at 60ms when delay is 120ms");
		await new Promise((r) => origSetTimeout(r, 100));
		assert.strictEqual(classicShield.style.display, "none", "Shield unlocks after full 120ms delay");
		doc.body.dispatchEvent(new dom.window.MouseEvent("mousemove", { bubbles: true }));

		// Restore 50ms test delay for subsequent endscreen assertions
		settings["thumbnail-title-settings"]["hover-preview-delay"] = 0.05;
		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: { type: "SHINKU__updateUserSetting", data: settings },
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);

		// End-of-video recommendation tiles overlaid inside #movie_player MUST be shielded
		const modernEndscreenStill = doc.getElementById("modern-endscreen-still");
		const modernEndscreenShield = modernEndscreenStill.querySelector(".shinku-hover-shield");
		assert.ok(modernEndscreenShield, "Hover shield attached to .ytp-modern-videowall-still");
		assert.ok(modernEndscreenShield.closest("a[href]"), "Endscreen shield stays inside anchor link");
		assert.strictEqual(modernEndscreenShield.style.zIndex, "100", "Endscreen shield sits above inner tile layers");

		let modernEndscreenMouseovers = 0;
		modernEndscreenStill.addEventListener("mouseover", () => {
			modernEndscreenMouseovers++;
		});
		modernEndscreenShield.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
		assert.strictEqual(modernEndscreenMouseovers, 0, "mouseover blocked on modern endscreen still before delay");

		modernEndscreenShield.dispatchEvent(
			new dom.window.MouseEvent("mouseenter", { bubbles: false, clientX: 25, clientY: 35 })
		);
		await new Promise((r) => origSetTimeout(r, 80));
		assert.strictEqual(modernEndscreenShield.style.display, "none", "Endscreen shield unlocks after hover delay");
		assert.strictEqual(modernEndscreenMouseovers, 1, "Synthetic mouseover dispatched once to endscreen still");

		doc.body.dispatchEvent(new dom.window.MouseEvent("mousemove", { bubbles: true }));
		assert.strictEqual(modernEndscreenShield.style.display, "block", "Endscreen shield restored when pointer moves away");
		assert.strictEqual(modernEndscreenShield.style.pointerEvents, "auto", "Endscreen shield pointerEvents restored");

		// Classic .ytp-videowall-still must also be shielded and block mouseover
		const classicEndscreenStill = doc.getElementById("classic-endscreen-still");
		const classicEndscreenShield = classicEndscreenStill.querySelector(".shinku-hover-shield");
		assert.ok(classicEndscreenShield, "Hover shield attached to .ytp-videowall-still");
		let classicEndscreenMouseovers = 0;
		classicEndscreenStill.addEventListener("mouseover", () => {
			classicEndscreenMouseovers++;
		});
		classicEndscreenShield.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
		assert.strictEqual(classicEndscreenMouseovers, 0, "mouseover blocked on classic videowall still");

		// Nested endscreen container wraps yt-thumbnail-view-model without double-shielding
		const nestedEndscreenStill = doc.getElementById("nested-endscreen-still");
		assert.strictEqual(
			nestedEndscreenStill.querySelectorAll(".shinku-hover-shield").length,
			1,
			"Nested endscreen still gets exactly 1 shield"
		);
		assert.ok(
			doc.querySelector("#endscreen-modern-thumb .shinku-hover-shield"),
			"Shield attaches to inner yt-thumbnail-view-model inside nested endscreen still"
		);

		// Lazy on-demand shielding blocks hover immediately before MutationObserver debounce fires
		const stillsContainer = doc.querySelector(".ytp-fullscreen-grid-stills-container");
		const lazyStill = doc.createElement("a");
		lazyStill.id = "lazy-endscreen-still";
		lazyStill.className = "ytp-modern-videowall-still";
		lazyStill.setAttribute("href", "/watch?v=end00004");
		const lazyImg = doc.createElement("div");
		lazyImg.className = "ytp-modern-videowall-still-image";
		lazyStill.appendChild(lazyImg);
		stillsContainer.appendChild(lazyStill);

		let lazyMouseovers = 0;
		lazyStill.addEventListener("mouseover", () => {
			lazyMouseovers++;
		});
		lazyImg.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
		assert.ok(
			lazyStill.querySelector(".shinku-hover-shield"),
			"Lazy endscreen still shielded synchronously on first hover event"
		);
		assert.strictEqual(lazyMouseovers, 0, "First mouseover blocked synchronously on newly injected endscreen still");

		// Turning off hover-preview-guard removes all shields
		settings["thumbnail-title-settings"]["hover-preview-guard"] = false;
		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: { type: "SHINKU__updateUserSetting", data: settings },
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);
		assert.strictEqual(doc.querySelectorAll(".shinku-hover-shield").length, 0, "All shields removed when disabled");
		assert.strictEqual(
			doc.documentElement.classList.contains("shinku-hover-guard-locked"),
			false,
			"Hover guard lock class removed when disabled"
		);
		assert.strictEqual(
			doc.getElementById("shinku-hover-guard-style"),
			null,
			"Hover guard lock style removed when disabled"
		);
	} finally {
		for (const id of timeouts) origClearTimeout(id);
		dom.window.close();
	}
}

async function testYtExtendedSettingsFeatures() {
	const dom = new JSDOM(
		`<!DOCTYPE html><html><head></head><body>
			<a id="logo" href="/">YouTube</a>
			<ytd-watch-flexy></ytd-watch-flexy>
			<div id="movie_player">
				<video class="html5-main-video"></video>
				<button class="ytp-size-button"></button>
				<button class="ytp-autonav-toggle-button" aria-checked="true"></button>
				<div class="ytp-right-controls"></div>
			</div>
			<ytd-rich-item-renderer id="mix-card">
				<a href="/watch?v=mix1&start_radio=1">Mix</a>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="members-card">
				<div class="badge-style-type-members-only">Members only</div>
			</ytd-rich-item-renderer>
			<ytd-backstage-post-thread-renderer id="post-card">Poll</ytd-backstage-post-thread-renderer>
			<ytd-shelf-renderer id="search-filler-shelf"><h2 id="title">People also watched</h2></ytd-shelf-renderer>
			<ytd-statement-banner-renderer id="news-banner">Breaking News</ytd-statement-banner-renderer>
			<ytd-rich-item-renderer id="watched-card">
				<ytd-thumbnail-overlay-resume-playback-renderer><div id="progress" style="width: 95%"></div></ytd-thumbnail-overlay-resume-playback-renderer>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="keyword-card">
				<ytd-thumbnail id="kw-thumb">
					<a id="thumbnail" href="/watch?v=kw123456789&si=track123&pp=abc">
						<img id="kw-img" src="https://i.ytimg.com/vi/kw123456789/hqdefault.jpg" />
					</a>
				</ytd-thumbnail>
				<h3 id="video-title">INSANE Spoiler REVIEW!!!</h3>
			</ytd-rich-item-renderer>
		</body></html>`,
		{
			url: "https://www.youtube.com/watch?v=watch123456",
			runScripts: "outside-only",
		}
	);

	dom.window.requestAnimationFrame = () => 1;
	dom.window.cancelAnimationFrame = () => {};

	const postedMessages = [];
	const origPostMessage = dom.window.postMessage.bind(dom.window);
	dom.window.postMessage = (msg, targetOrigin) => {
		postedMessages.push(msg);
		return origPostMessage(msg, targetOrigin);
	};

	const player = dom.window.document.getElementById("movie_player");
	const video = dom.window.document.querySelector("video.html5-main-video");
	const sizeBtn = dom.window.document.querySelector(".ytp-size-button");
	const autonavBtn = dom.window.document.querySelector(".ytp-autonav-toggle-button");

	let rateSet = null;
	let theaterClicked = false;
	let autonavClicked = false;

	player.getVideoData = () => ({ video_id: "watch123456" });
	player.setPlaybackRate = (r) => {
		rateSet = r;
	};
	sizeBtn.addEventListener("click", () => {
		theaterClicked = true;
	});
	autonavBtn.addEventListener("click", () => {
		autonavClicked = true;
		autonavBtn.setAttribute("aria-checked", "false");
	});
	Object.defineProperty(video, "readyState", { configurable: true, get: () => 2 });
	Object.defineProperty(video, "duration", { configurable: true, get: () => 120 });

	const windowProxy = new Proxy(dom.window, {
		get(target, prop) {
			if (prop === "window" || prop === "globalThis" || prop === "self") return windowProxy;
			if (prop === "addEventListener") {
				return (type, fn, opts) => {
					if (type !== "message") return target.addEventListener(type, fn, opts);
					return target.addEventListener(
						type,
						(ev) =>
							fn.call(
								windowProxy,
								new Proxy(ev, {
									get(t, p) {
										if (p === "source") return windowProxy;
										const v = Reflect.get(t, p, t);
										return typeof v === "function" ? v.bind(t) : v;
									},
								})
							),
						opts
					);
				};
			}
			const val = Reflect.get(target, prop, target);
			return typeof val === "function" ? val.bind(target) : val;
		},
		set(target, prop, value) {
			return Reflect.set(target, prop, value, target);
		},
	});

	try {
		runScriptInDom(dom, "yt-tools/yt_defaults.js");
		const contentCode = fs.readFileSync(path.join(ROOT, "yt-tools/yt_content.js"), "utf8");
		const ctx = vm.createContext({
			window: windowProxy,
			globalThis: windowProxy,
			self: windowProxy,
			document: dom.window.document,
			URL: dom.window.URL,
			MutationObserver: dom.window.MutationObserver,
			setTimeout: dom.window.setTimeout,
			clearTimeout: dom.window.clearTimeout,
			requestAnimationFrame: dom.window.requestAnimationFrame,
			cancelAnimationFrame: dom.window.cancelAnimationFrame,
			console,
		});
		vm.runInContext(contentCode, ctx, { filename: "yt-tools/yt_content.js" });

		const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
		settings["frame-removal-settings"]["mixes-removal"] = true;
		settings["frame-removal-settings"]["members-removal"] = true;
		settings["frame-removal-settings"]["posts-removal"] = true;
		settings["frame-removal-settings"]["watched-removal"] = true;
		settings["frame-removal-settings"]["search-filler-removal"] = true;
		settings["frame-removal-settings"]["news-movies-removal"] = true;
		settings["frame-removal-settings"]["blocked-keywords"] = "spoiler";
		settings["distraction-settings"]["hide-comments"] = true;
		settings["distraction-settings"]["hide-related-sidebar"] = true;
		settings["distraction-settings"]["redirect-home-to-subs"] = true;
		settings["video-player-settings"]["playback-speed"] = "1.5";
		settings["video-player-settings"]["auto-theater"] = true;
		settings["video-player-settings"]["disable-native-autoplay"] = true;
		settings["video-player-settings"]["disable-ambient-mode"] = true;
		settings["video-player-settings"]["cinema-mode"] = true;
		settings["video-player-settings"]["screenshot-btn"] = true;
		settings["video-player-settings"]["loop-btn"] = true;
		settings["video-player-settings"]["shift-scroll-speed"] = true;
		settings["video-player-settings"]["hide-endscreens"] = true;
		settings["thumbnail-title-settings"]["clean-clickbait-titles"] = true;
		settings["thumbnail-title-settings"]["still-frame-thumbnails"] = true;
		settings["thumbnail-title-settings"]["hide-social-counts"] = true;
		settings["thumbnail-title-settings"]["strip-tracking-params"] = true;
		settings["playlist-manager"]["thumbnail-bookmark-btn"] = true;

		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: { type: "SHINKU__userSetting", data: settings },
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);

		const doc = dom.window.document;
		assert.strictEqual(doc.getElementById("mix-card").style.display, "none", "Mix card hidden");
		assert.strictEqual(doc.getElementById("members-card").style.display, "none", "Members-only card hidden");
		assert.strictEqual(doc.getElementById("post-card").style.display, "none", "Community post hidden");
		assert.strictEqual(doc.getElementById("search-filler-shelf").style.display, "none", "Search filler shelf hidden");
		assert.strictEqual(doc.getElementById("news-banner").style.display, "none", "News banner hidden");
		assert.strictEqual(doc.getElementById("watched-card").style.display, "none", "90%+ watched card hidden");
		assert.strictEqual(doc.getElementById("keyword-card").style.display, "none", "Blocked keyword card hidden");

		assert.ok(doc.getElementById("shinku-distraction-style"), "Distraction stylesheet injected");
		assert.strictEqual(doc.getElementById("logo").getAttribute("href"), "/feed/subscriptions", "Logo redirected to subscriptions");

		assert.strictEqual(rateSet, 1.5, "Playback speed applied");
		assert.strictEqual(video.playbackRate, 1.5, "Video playbackRate set");
		assert.strictEqual(theaterClicked, true, "Auto-theater clicked size button");
		assert.strictEqual(autonavClicked, true, "Disable native autoplay clicked autonav button");
		assert.ok(doc.getElementById("shinku-hide-endscreens-style"), "Hide-endscreens style injected");
		assert.ok(doc.getElementById("shinku-player-comfort-style"), "Player comfort style injected");
		assert.ok(doc.getElementById("shinku-cinema-backdrop"), "Cinema backdrop injected");
		assert.ok(doc.getElementById("shinku-screenshot-button"), "Screenshot button injected");
		const loopBtn = doc.getElementById("shinku-loop-button");
		assert.ok(loopBtn, "Loop button injected");
		loopBtn.click();
		assert.strictEqual(video.loop, true, "Loop button toggles video.loop");

		// Shift + Wheel adjusts playback speed
		player.dispatchEvent(new dom.window.WheelEvent("wheel", { deltaY: -100, shiftKey: true, bubbles: true, cancelable: true }));
		assert.strictEqual(video.playbackRate, 1.75, "Shift+scroll increases playbackRate");

		// Thumbnail, Title & Link transforms
		assert.strictEqual(doc.getElementById("video-title").textContent, "Insane Spoiler Review!", "Clickbait title cleaned");
		assert.strictEqual(
			doc.getElementById("kw-img").getAttribute("src"),
			"https://i.ytimg.com/vi/kw123456789/hq2.jpg",
			"Thumbnail replaced with video still"
		);
		assert.ok(!doc.getElementById("thumbnail").getAttribute("href").includes("si="), "Tracking params stripped");
		assert.ok(doc.getElementById("shinku-thumbnail-style"), "Thumbnail social-counts style injected");

		// Clearing blocked-keywords restores keyword-hidden item
		settings["frame-removal-settings"]["blocked-keywords"] = "";
		// Turning off overarching category masters cleanly disables everything inside each submenu
		settings["distraction-settings"]["distraction-master"] = false;
		settings["video-player-settings"]["video-settings"] = false;
		settings["thumbnail-title-settings"]["thumbnail-master"] = false;
		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: { type: "SHINKU__updateUserSetting", data: settings },
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);
		assert.strictEqual(doc.getElementById("keyword-card").style.display, "", "Keyword card restored when cleared");
		assert.strictEqual(doc.getElementById("shinku-distraction-style"), null, "Distraction style removed when master off");
		assert.strictEqual(doc.getElementById("logo").getAttribute("href"), "/", "Logo href restored when distraction master off");
		assert.strictEqual(doc.getElementById("shinku-cinema-backdrop"), null, "Cinema backdrop removed when player master off");
		assert.strictEqual(doc.getElementById("shinku-screenshot-button"), null, "Screenshot button removed when player master off");
		assert.strictEqual(doc.getElementById("shinku-loop-button"), null, "Loop button removed when player master off");
		assert.strictEqual(video.loop, false, "video.loop reset when player master off");
		assert.strictEqual(doc.getElementById("shinku-thumbnail-style"), null, "Thumbnail style removed when thumbnail master off");
		assert.strictEqual(doc.getElementById("video-title").textContent, "INSANE Spoiler REVIEW!!!", "Original title restored when thumbnail master off");
		assert.strictEqual(
			doc.getElementById("kw-img").getAttribute("src"),
			"https://i.ytimg.com/vi/kw123456789/hqdefault.jpg",
			"Original thumbnail src restored when thumbnail master off"
		);
		assert.ok(doc.getElementById("thumbnail").getAttribute("href").includes("si=track123"), "Original link restored when thumbnail master off");
		assert.strictEqual(doc.querySelectorAll(".shinku-hover-shield").length, 0, "Hover shields removed when thumbnail master off");

		// Thumbnail bookmark (+) button saves and removes video
		const thumbBtn = doc.querySelector("#kw-thumb .shinku-thumb-bookmark-btn");
		assert.ok(thumbBtn, "Thumbnail bookmark (+) button attached");
		assert.strictEqual(thumbBtn.textContent, "+");
		thumbBtn.click();
		assert.strictEqual(thumbBtn.textContent, "✓", "Clicking + marks video saved");
		assert.ok(
			postedMessages.some((m) => m.type === "SHINKU__saveToLibrary" && m.data?.videoId === "kw123456789"),
			"Posts SHINKU__saveToLibrary for thumbnail bookmark"
		);
		thumbBtn.click();
		assert.strictEqual(thumbBtn.textContent, "+", "Clicking ✓ removes video");
	} finally {
		dom.window.close();
	}
}

async function testYtAuditBugFixes() {
	const dom = new JSDOM(
		`<!DOCTYPE html><html><body>
			<ytd-watch-flexy id="watch-flexy">
				<div id="full-bleed-container"></div>
				<div id="player">
					<div id="movie_player"><video class="html5-main-video"></video></div>
				</div>
			</ytd-watch-flexy>
			<ytd-shelf-renderer id="mix-shelf">
				<h2 id="title">Recommended</h2>
				<ytd-video-renderer id="shelf-bad-video">
					<span id="video-title">Blocked Keyword Video</span>
				</ytd-video-renderer>
				<ytd-video-renderer id="shelf-good-video">
					<span id="video-title">Safe Video</span>
				</ytd-video-renderer>
			</ytd-shelf-renderer>
			<ytd-thumbnail>
				<img id="webp-thumb" src="https://i.ytimg.com/vi_webp/vid99999999/hq720.webp?sqp=123" />
			</ytd-thumbnail>
		</body></html>`,
		{
			url: "https://www.youtube.com/watch?v=audit12345",
			runScripts: "outside-only",
		}
	);
	try {
		const win = dom.window;
		const doc = win.document;
		win.innerWidth = 1280;
		win.innerHeight = 720;

		const playerEl = doc.getElementById("player");
		const fullBleedEl = doc.getElementById("full-bleed-container");
		const watchFlexy = doc.getElementById("watch-flexy");

		playerEl.getBoundingClientRect = () => ({
			left: 24,
			top: 56,
			right: 874,
			bottom: 536,
			width: 850,
			height: 480,
		});
		fullBleedEl.getBoundingClientRect = () => ({
			left: 0,
			top: 56,
			right: 1280,
			bottom: 656,
			width: 1280,
			height: 600,
		});

		runScriptInDom(dom, "yt-tools/yt_defaults.js");
		const contentCode = fs.readFileSync(path.join(ROOT, "yt-tools/yt_content.js"), "utf8");
		const windowProxy = new Proxy(win, {
			get(target, prop) {
				if (prop === "window" || prop === "globalThis" || prop === "self") return windowProxy;
				if (prop === "addEventListener") {
					return (type, fn, opts) => {
						if (type !== "message") return target.addEventListener(type, fn, opts);
						return target.addEventListener(
							type,
							(ev) =>
								fn.call(
									windowProxy,
									new Proxy(ev, {
										get(t, p) {
											if (p === "source") return windowProxy;
											const v = Reflect.get(t, p, t);
											return typeof v === "function" ? v.bind(t) : v;
										},
									})
								),
							opts
						);
					};
				}
				const val = Reflect.get(target, prop, target);
				return typeof val === "function" ? val.bind(target) : val;
			},
			set(target, prop, value) {
				return Reflect.set(target, prop, value, target);
			},
		});
		const ctx = vm.createContext({
			window: windowProxy,
			document: doc,
			location: win.location,
			Element: win.Element,
			HTMLElement: win.HTMLElement,
			Node: win.Node,
			Event: win.Event,
			MouseEvent: win.MouseEvent,
			KeyboardEvent: win.KeyboardEvent,
			WheelEvent: win.WheelEvent,
			MutationObserver: win.MutationObserver,
			URL: win.URL,
			setTimeout: win.setTimeout,
			clearTimeout: win.clearTimeout,
			requestAnimationFrame: win.requestAnimationFrame || (() => 0),
			cancelAnimationFrame: win.cancelAnimationFrame || (() => {}),
			console,
		});
		vm.runInContext(contentCode, ctx, { filename: "yt-tools/yt_content.js" });

		const settings = JSON.parse(JSON.stringify(win.SHINKU_YT_DEFAULTS));
		settings["frame-removal-settings"]["blocked-keywords"] = "blocked keyword";
		settings["distraction-settings"]["hide-ai-summaries"] = true;
		settings["video-player-settings"]["cinema-mode"] = true;
		settings["thumbnail-title-settings"]["still-frame-thumbnails"] = true;

		win.dispatchEvent(
			new win.MessageEvent("message", {
				data: { type: "SHINKU__userSetting", data: settings },
				source: win,
				origin: win.location.origin,
			})
		);

		// 1. Cinema mode uses high-z fixed backdrop with clip-path cutout and no player zIndex mutation
		const backdrop = doc.getElementById("shinku-cinema-backdrop");
		assert.ok(backdrop, "Cinema backdrop created");
		assert.strictEqual(backdrop.style.zIndex, "2147483645");
		assert.ok(
			backdrop.style.clipPath.includes("24px 56px, 874px 56px, 874px 536px, 24px 536px"),
			"Cinema backdrop cuts out normal player rect"
		);
		assert.strictEqual(playerEl.style.zIndex, "", "Does not mutate player container z-index");

		// Toggling theater attribute moves #movie_player into #full-bleed-container and updates cutout
		fullBleedEl.appendChild(doc.getElementById("movie_player"));
		watchFlexy.setAttribute("theater", "");
		await new Promise((r) => win.setTimeout(r, 20));
		assert.ok(
			backdrop.style.clipPath.includes("0px 56px, 1280px 56px, 1280px 656px, 0px 656px"),
			"Cinema backdrop updates cutout for #full-bleed-container in theater mode"
		);

		// 2. hide-ai-summaries scopes Ask button selector
		const distractionStyle = doc.getElementById("shinku-distraction-style");
		assert.ok(distractionStyle, "Distraction style injected");
		assert.ok(
			distractionStyle.textContent.includes('ytd-watch-metadata button[aria-label="Ask" i]') &&
				distractionStyle.textContent.includes('#actions button[aria-label="Ask" i]'),
			"Ask button selector is scoped to watch metadata/action bar with exact/prefix match"
		);
		assert.ok(
			!/,\s*button\[aria-label[*^]?="Ask/i.test(distractionStyle.textContent),
			"No unscoped global Ask button selector"
		);

		// 3. still-frame-thumbnails handles /vi_webp/ and hq720
		const webpThumb = doc.getElementById("webp-thumb");
		assert.strictEqual(
			webpThumb.getAttribute("src"),
			"https://i.ytimg.com/vi/vid99999999/hq2.jpg",
			"Rewrites /vi_webp/.../hq720.webp to hq2.jpg"
		);

		// 4. blocked-keywords hides matching video inside shelf without hiding the shelf container
		assert.strictEqual(
			doc.getElementById("shelf-bad-video").style.display,
			"none",
			"Matching video inside shelf is hidden"
		);
		assert.strictEqual(
			doc.getElementById("shelf-good-video").style.display,
			"",
			"Non-matching video inside shelf remains visible"
		);
		assert.strictEqual(
			doc.getElementById("mix-shelf").style.display,
			"",
			"Shelf container itself is not hidden by blocked-keywords"
		);

		// Disabling cinema-mode and still-frame-thumbnails restores DOM cleanly
		settings["video-player-settings"]["cinema-mode"] = false;
		settings["thumbnail-title-settings"]["still-frame-thumbnails"] = false;
		win.dispatchEvent(
			new win.MessageEvent("message", {
				data: { type: "SHINKU__updateUserSetting", data: settings },
				source: win,
				origin: win.location.origin,
			})
		);
		assert.strictEqual(doc.getElementById("shinku-cinema-backdrop"), null, "Cinema backdrop removed");
		assert.strictEqual(
			webpThumb.getAttribute("src"),
			"https://i.ytimg.com/vi_webp/vid99999999/hq720.webp?sqp=123",
			"Original webp thumbnail src restored"
		);
	} finally {
		dom.window.close();
	}
}

async function testYtIntegrationAndRegressionFixes() {
	// 1. Progress bar / status badge zero childList churn, Shadow DOM hijackedSeek, shinkuWheelKey,
	//    hover shield inside <a>, drag mousemove pass-through, recycled SPA cards, disable teardown
	const dom = new JSDOM(
		`<!DOCTYPE html><html><head></head><body>
			<div id="movie_player">
				<video class="html5-main-video"></video>
				<div class="ytp-right-controls"></div>
			</div>
			<div id="mpv-shadow-host"></div>
			<ytd-rich-item-renderer id="recycled-card">
				<ytd-thumbnail id="recycled-thumb">
					<a id="thumbnail" href="/watch?v=oldVid11111"></a>
				</ytd-thumbnail>
				<h3 id="video-title">OLD CLICKBAIT TITLE!!!</h3>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="watched-streamed-card">
				<div id="metadata-line">Streamed 2 days ago</div>
				<div id="progress" style="width: 95%"></div>
			</ytd-rich-item-renderer>
			<tp-yt-paper-dialog id="hidden-idle-dialog" style="display: none;" aria-hidden="true">
				<span>Continue watching?</span>
				<button id="confirm-button">Yes</button>
			</tp-yt-paper-dialog>
		</body></html>`,
		{ url: "https://www.youtube.com/watch?v=watch000001", runScripts: "outside-only" }
	);

	const timeouts = [];
	const origSetTimeout = dom.window.setTimeout.bind(dom.window);
	const origClearTimeout = dom.window.clearTimeout.bind(dom.window);
	dom.window.setTimeout = (fn, ms, ...args) => {
		const id = origSetTimeout(fn, ms, ...args);
		timeouts.push(id);
		return id;
	};

	const rafQueue = [];
	dom.window.requestAnimationFrame = (cb) => {
		rafQueue.push(cb);
		return rafQueue.length;
	};
	dom.window.cancelAnimationFrame = () => {};

	try {
		const win = dom.window;
		const doc = win.document;
		const player = doc.getElementById("movie_player");
		const video = doc.querySelector("video.html5-main-video");

		let currentRate = 1;
		let playVideoCount = 0;
		let pauseVideoCount = 0;
		const seekCalls = [];
		const audioTrackCalls = [];
		let resumeCount = 0;
		let audioCtxState = "suspended";

		player.getVideoData = () => ({ video_id: "watch000001" });
		player.setPlaybackRate = (r) => { currentRate = r; };
		player.playVideo = () => { playVideoCount++; };
		player.pauseVideo = () => { pauseVideoCount++; };
		player.seekTo = (t) => seekCalls.push(t);
		player.getAvailableAudioTracks = () => [
			{ id: "en-dub", name: "English (auto-dubbed)", isDefault: true },
			{ id: "ja-orig", name: "Japanese (original)", isDefault: false },
		];
		player.setAudioTrack = (tr) => audioTrackCalls.push(tr);

		Object.defineProperty(video, "readyState", { configurable: true, get: () => 2 });
		Object.defineProperty(video, "duration", { configurable: true, get: () => 200 });
		let curTime = 50;
		Object.defineProperty(video, "currentTime", {
			configurable: true,
			get: () => curTime,
			set: (v) => { curTime = v; },
		});
		let isPaused = true;
		Object.defineProperty(video, "paused", { configurable: true, get: () => isPaused });

		let hiddenDialogClicks = 0;
		doc.getElementById("confirm-button").addEventListener("click", () => { hiddenDialogClicks++; });

		class FakeAudioContext {
			constructor() { this.state = audioCtxState; this.destination = {}; }
			createMediaElementSource() { return { connect: () => {} }; }
			createGain() { return { gain: { value: 1 }, connect: () => {} }; }
			async resume() { resumeCount++; audioCtxState = "running"; this.state = "running"; }
		}

		const postedMessages = [];
		const origPostMessage = win.postMessage.bind(win);
		win.postMessage = (msg, origin) => {
			postedMessages.push(msg);
			return origPostMessage(msg, origin);
		};

		let assignedUrl = null;
		const locationProxy = new Proxy({}, {
			get(_t, prop) {
				if (prop === "assign") return (u) => { assignedUrl = u; };
				const v = Reflect.get(win.location, prop, win.location);
				return typeof v === "function" ? v.bind(win.location) : v;
			},
		});

		const windowProxy = new Proxy(win, {
			get(target, prop) {
				if (prop === "location") return locationProxy;
				if (prop === "window" || prop === "globalThis" || prop === "self") return windowProxy;
				if (prop === "AudioContext") return FakeAudioContext;
				if (prop === "addEventListener") {
					return (type, fn, opts) => {
						if (type !== "message") return target.addEventListener(type, fn, opts);
						return target.addEventListener(type, (ev) => {
							const wrapped = new Proxy(ev, {
								get(t, p) {
									if (p === "source") return windowProxy;
									const v = Reflect.get(t, p, t);
									return typeof v === "function" ? v.bind(t) : v;
								},
							});
							return fn.call(windowProxy, wrapped);
						}, opts);
					};
				}
				const val = Reflect.get(target, prop, target);
				return typeof val === "function" ? val.bind(target) : val;
			},
			set(target, prop, value) {
				return Reflect.set(target, prop, value, target);
			},
		});

		runScriptInDom(dom, "yt-tools/yt_defaults.js");
		const contentCode = fs.readFileSync(path.join(ROOT, "yt-tools/yt_content.js"), "utf8");
		const ctx = vm.createContext({
			window: windowProxy,
			globalThis: windowProxy,
			self: windowProxy,
			document: doc,
			URL: win.URL,
			MutationObserver: win.MutationObserver,
			MouseEvent: win.MouseEvent,
			KeyboardEvent: win.KeyboardEvent,
			WheelEvent: win.WheelEvent,
			Event: win.Event,
			setTimeout: win.setTimeout,
			clearTimeout: win.clearTimeout,
			setInterval: win.setInterval,
			clearInterval: win.clearInterval,
			requestAnimationFrame: win.requestAnimationFrame,
			cancelAnimationFrame: win.cancelAnimationFrame,
			AudioContext: FakeAudioContext,
			console,
		});
		vm.runInContext(contentCode, ctx, { filename: "yt-tools/yt_content.js" });

		// Simulate bridge ready & library
		win.dispatchEvent(new win.MessageEvent("message", {
			data: { type: "SHINKU__bridgeReady" },
			source: win,
			origin: win.location.origin,
		}));
		win.dispatchEvent(new win.MessageEvent("message", {
			data: {
				type: "SHINKU__Library",
				data: {
					watch000001: { id: "watch000001", videoId: "watch000001", currentTime: 30, updatedAt: 2000 },
					nextVid0002: { id: "nextVid0002", videoId: "nextVid0002", currentTime: 10, updatedAt: 1000 },
				},
			},
			source: win,
			origin: win.location.origin,
		}));

		const settings = JSON.parse(JSON.stringify(win.SHINKU_YT_DEFAULTS));
		settings["frame-removal-settings"]["streamed-removal"] = false;
		settings["frame-removal-settings"]["watched-removal"] = true;
		settings["video-player-settings"]["playback-speed"] = "2";
		settings["video-player-settings"]["disable-auto-dubbing"] = true;
		settings["video-player-settings"]["volume-boost-enable"] = true;
		settings["video-player-settings"]["prevent-idle-pause"] = true;
		settings["thumbnail-title-settings"]["clean-clickbait-titles"] = true;
		settings["playlist-manager"]["auto-next"] = true;

		win.dispatchEvent(new win.MessageEvent("message", {
			data: { type: "SHINKU__userSetting", data: settings },
			source: win,
			origin: win.location.origin,
		}));

		// 1. Progress bar rAF should produce 0 childList mutations when timestamp unchanged
		let childListMutations = 0;
		const obs = new win.MutationObserver((recs) => {
			for (const r of recs) {
				if (r.type === "childList") childListMutations++;
			}
		});
		obs.observe(doc.documentElement, { childList: true, subtree: true });
		for (let i = 0; i < 5 && rafQueue.length > 0; i++) {
			rafQueue.shift()();
		}
		await new Promise((r) => origSetTimeout(r, 15));
		// First frame updates "00:00 / 00:00" -> "00:50 / 03:20", remaining 4 frames must emit 0 childList mutations
		assert.ok(childListMutations <= 1, `Expected <=1 childList mutation across 5 frames, got ${childListMutations}`);
		obs.disconnect();

		// 2. Hover shield mounted inside <a> on classic thumbnail + local stacking + drag mousemove pass-through
		const recycledThumb = doc.getElementById("recycled-thumb");
		const shield = recycledThumb.querySelector(".shinku-hover-shield");
		assert.ok(shield, "Hover shield attached");
		assert.ok(shield.closest("a[href]"), "Hover shield sits inside <a> so native link context menus work");
		assert.strictEqual(recycledThumb.style.isolation, "isolate", "Thumbnail creates isolated stacking context");
		assert.strictEqual(shield.style.zIndex, "20", "Shield uses local zIndex instead of 2147483646");

		let docMouseMoves = 0;
		doc.addEventListener("mousemove", () => { docMouseMoves++; });
		shield.dispatchEvent(new win.MouseEvent("mousemove", { bubbles: true, cancelable: true, buttons: 0 }));
		assert.strictEqual(docMouseMoves, 0, "Idle mousemove over shield is blocked while locked");
		shield.dispatchEvent(new win.MouseEvent("mousemove", { bubbles: true, cancelable: true, buttons: 1 }));
		assert.strictEqual(docMouseMoves, 1, "mousemove reaches document-level Draggable/Resizable over shield when dragging (buttons: 1)");
		doc.body.classList.add("mpv-controller-dragging");
		shield.dispatchEvent(new win.MouseEvent("mousemove", { bubbles: true, cancelable: true, buttons: 0 }));
		doc.body.classList.remove("mpv-controller-dragging");
		assert.strictEqual(docMouseMoves, 2, "mousemove reaches document-level Draggable/Resizable over shield when drag class active");

		// 3. Shadow DOM hijackedSeek does not steal ArrowRight from focused Shadow DOM <select>
		seekCalls.length = 0; // ignore initial applyFastResume seek to 30s
		const shadowHost = doc.getElementById("mpv-shadow-host");
		const shadow = shadowHost.attachShadow({ mode: "open" });
		const shadowSelect = doc.createElement("select");
		shadow.appendChild(shadowSelect);
		shadowSelect.focus();
		const arrowEv = new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true, composed: true });
		shadowSelect.dispatchEvent(arrowEv);
		assert.strictEqual(arrowEv.defaultPrevented, false, "hijackedSeek must not intercept Shadow DOM select");
		assert.strictEqual(seekCalls.length, 0, "YouTube video must not seek when Shadow DOM select focused");

		// 4. disable-auto-dubbing prefers 'original' track over isDefault dubbed track
		assert.strictEqual(audioTrackCalls[0]?.id, "ja-orig", "Auto-dubbing switch prefers original track");

		// 5. applyAutoPause does not burn flag when already paused
		assert.strictEqual(pauseVideoCount, 0, "Auto-pause does not fire while video is already paused");
		isPaused = false;
		video.dispatchEvent(new win.Event("play"));
		assert.strictEqual(pauseVideoCount, 1, "Auto-pause fires when playback actually starts");

		// 6. prevent-idle-pause ignores hidden dialog
		assert.strictEqual(hiddenDialogClicks, 0, "Hidden idle dialog must not be clicked");
		assert.strictEqual(playVideoCount, 0, "Hidden idle dialog must not call playVideo");

		// 7. classifyFeedItem lets watched-removal hide 95%-watched streamed item when streamed-removal is false
		assert.strictEqual(
			doc.getElementById("watched-streamed-card").style.display,
			"none",
			"watched-removal not shadowed when streamed-removal is disabled"
		);

		// 8. Recycled SPA card updates clean-clickbait-titles and thumbnail bookmark videoId
		doc.querySelector("#recycled-card #video-title").textContent = "BRAND NEW RECYCLED TITLE!!!";
		doc.querySelector("#recycled-thumb a").setAttribute("href", "/watch?v=newVid22222");
		settings["thumbnail-title-settings"]["hover-preview-guard"] = true;
		win.dispatchEvent(new win.MessageEvent("message", {
			data: { type: "SHINKU__updateUserSetting", data: settings },
			source: win,
			origin: win.location.origin,
		}));
		assert.strictEqual(
			doc.querySelector("#recycled-card #video-title").textContent,
			"Brand New Recycled Title!",
			"Recycled card updates clickbait title"
		);
		assert.strictEqual(
			doc.querySelector("#recycled-thumb .shinku-thumb-bookmark-btn").dataset.shinkuVideoId,
			"newVid22222",
			"Recycled card updates thumbnail bookmark videoId"
		);

		// 9. auto-next waits for SHINKU__saveToLibraryAck when bridgeConnected is true
		video.dispatchEvent(new win.Event("ended"));
		assert.strictEqual(assignedUrl, null, "auto-next waits for saveToLibraryAck before navigating");
		const endSaveMsg = postedMessages.filter((m) => m.type === "SHINKU__saveToLibrary").pop();
		assert.ok(endSaveMsg?.data?.saveId, "auto-next attaches saveId for ack");
		win.dispatchEvent(new win.MessageEvent("message", {
			data: { type: "SHINKU__saveToLibraryAck", data: { saveId: endSaveMsg.data.saveId } },
			source: win,
			origin: win.location.origin,
		}));
		assert.strictEqual(
			assignedUrl,
			"https://www.youtube.com/watch?v=nextVid0002",
			"auto-next navigates once saveToLibraryAck arrives"
		);

		// 10. volume-boost-enable resumes suspended AudioContext on play even after disable,
		//     and SHINKU__toolsDisabled resets playbackRate to 1
		assert.strictEqual(video.playbackRate, 2, "Playback speed set to 2x before disable");
		settings["video-player-settings"]["volume-boost-enable"] = false;
		win.dispatchEvent(new win.MessageEvent("message", {
			data: { type: "SHINKU__updateUserSetting", data: settings },
			source: win,
			origin: win.location.origin,
		}));
		video.dispatchEvent(new win.Event("play"));
		await new Promise((r) => origSetTimeout(r, 10));
		assert.ok(resumeCount >= 1, "Suspended AudioContext resumed even after volume boost disabled");

		const recycledTitleEl = doc.querySelector("#recycled-card #video-title");
		recycledTitleEl.textContent = "Fresh Video After Recycle";

		win.dispatchEvent(new win.MessageEvent("message", {
			data: { type: "SHINKU__toolsDisabled" },
			source: win,
			origin: win.location.origin,
		}));
		assert.strictEqual(video.playbackRate, 1, "SHINKU__toolsDisabled resets video.playbackRate to 1");
		assert.strictEqual(currentRate, 1, "SHINKU__toolsDisabled resets player playback rate to 1");
		assert.strictEqual(
			recycledTitleEl.textContent,
			"Fresh Video After Recycle",
			"Recycled title must not revert to stale original on disable"
		);
		assert.strictEqual(recycledTitleEl.hasAttribute("data-shinku-orig-title"), false);
		assert.strictEqual(recycledTitleEl.hasAttribute("data-shinku-cleaned-title"), false);

		const msgCountBeforeBridgeReady = postedMessages.length;
		win.dispatchEvent(new win.MessageEvent("message", {
			data: { type: "SHINKU__bridgeReady" },
			source: win,
			origin: win.location.origin,
		}));
		assert.ok(
			postedMessages.slice(msgCountBeforeBridgeReady).some((m) => m.type === "SHINKU__requestSettings"),
			"SHINKU__bridgeReady requests settings while disabled"
		);
		win.dispatchEvent(new win.MessageEvent("message", {
			data: { type: "SHINKU__NEW_YOUTUBE_URL", videoId: "watch000001" },
			source: win,
			origin: win.location.origin,
		}));
		assert.strictEqual(video.playbackRate, 1, "SHINKU__bridgeReady must not re-enable disabled tools");
	} finally {
		for (const id of timeouts) origClearTimeout(id);
		dom.window.close();
	}

	// 11. Security & serialization checks in yt_tools_service.js + popup_youtube.js
	const mock = createChromeMock({
		shinkuYtToolsEnabled: false,
		shinkuLibrary: [
			{ id: "done1", videoId: "done1", title: "Done Item", done: true, doneAt: 123, currentTime: 50, duration: 50 },
		],
	});
	const origChrome = global.chrome;
	const origFetch = global.fetch;
	global.chrome = mock.chrome;
	global.fetch = async () => ({
		ok: true,
		async json() { return { title: "Safe Title", author_name: "Author" }; },
	});
	try {
		const svc = await import(pathToFileURL(path.join(ROOT, "background/yt_tools_service.js")).href);
		assert.strictEqual(svc.extractYouTubeVideoId("https://notyoutube.com/watch?v=dQw4w9WgXcQ"), null);
		assert.strictEqual(svc.extractYouTubeVideoId("https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ"), null);
		assert.strictEqual(svc.extractYouTubeVideoId("ftp://youtube.com/watch?v=dQw4w9WgXcQ"), null);
		assert.strictEqual(svc.extractYouTubeVideoId("https://www.youtube.com/watch?v=__proto__"), null);
		assert.strictEqual(svc.extractYouTubeVideoId("https://youtu.be/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");

		// Rapid ON -> OFF toggle serialization leaves 0 scripts registered
		const pOn = svc.setYtToolsEnabled(true);
		const pOff = svc.setYtToolsEnabled(false);
		await Promise.all([pOn, pOff]);
		assert.strictEqual(mock.localData.shinkuYtToolsEnabled, false);
		assert.strictEqual(mock.registeredScripts.length, 0, "Serialized toggle leaves 0 scripts registered");

		// Re-saving a Done item resets done: false and normalizes array shinkuLibrary cleanly
		await svc.handleSaveYouTubeLinkToLibrary("https://www.youtube.com/watch?v=done1", null);
		assert.strictEqual(Array.isArray(mock.localData.shinkuLibrary), false);
		assert.strictEqual(mock.localData.shinkuLibrary.done1.done, false, "Re-save resets done flag");
		assert.strictEqual(mock.localData.shinkuLibrary.done1.doneAt, null, "Re-save resets doneAt");

		// Concurrent saves don't clobber each other
		await Promise.all([
			svc.handleSaveYouTubeLinkToLibrary("https://www.youtube.com/watch?v=concurA", null),
			svc.handleSaveYouTubeLinkToLibrary("https://www.youtube.com/watch?v=concurB", null),
		]);
		assert.ok(mock.localData.shinkuLibrary.concurA && mock.localData.shinkuLibrary.concurB, "Concurrent saves preserved");
	} finally {
		global.chrome = origChrome;
		global.fetch = origFetch;
	}

	// 12. popup_youtube.js dominance on non-YT tab, serialized saves/deletes, Infinity/blank library resilience
	const popupDom = new JSDOM(
		`<!DOCTYPE html><html><body>
			<div id="popup-extension-tabs">
				<button class="ext-tab-btn active" data-ext-tab="mpv"></button>
				<button class="ext-tab-btn" data-ext-tab="yt"></button>
			</div>
			<div id="mini-controller-view"></div>
			<div id="folder-management-view"></div>
			<div id="youtube-tools-view" style="display:none">
				<input type="checkbox" id="yt-tools-master-enable" />
				<div id="yt-tools-disabled-notice" style="display:none"></div>
				<div id="yt-tools-library-panel">
					<div id="yt-library-list"></div>
					<div id="yt-library-empty"></div>
				</div>
				<div id="yt-tools-settings-panel" style="display:none">
					<div id="yt-frame-removal-settings"></div>
					<div id="yt-playlist-manager-settings"></div>
				</div>
			</div>
		</body></html>`,
		{ url: "https://example.invalid/popup.html", runScripts: "outside-only" }
	);
	const origWin2 = global.window;
	const origDoc2 = global.document;
	const origChrome2 = global.chrome;
	const origDefaults2 = global.SHINKU_YT_DEFAULTS;
	const origQualities2 = global.SHINKU_YT_QUALITIES;
	const origSchema2 = global.SHINKU_YT_UI_SCHEMA;

	const popupMock = createChromeMock({
		shinkuYtToolsEnabled: true,
		popupActiveExtTab: "yt",
		shinkuExtensionSettings: {
			"playlist-manager": { "playlist-manager": true, "yt-dominant-on-youtube": true },
			"frame-removal-settings": { "frame-removal": true, "shorts-removal": true, "live-removal": true },
		},
		shinkuLibrary: {
			v1: { id: "v1", title: "Vid 1", currentTime: 10, duration: 100, updatedAt: 200 },
			v2: { id: "v2", title: "Vid 2", currentTime: "Infinity", duration: "Infinity", updatedAt: 100 },
			"": { title: "Blank Key" },
			arrBad: ["corrupt"],
		},
	});
	// Add artificial async storage delay to exercise races
	const origSet = popupMock.chrome.storage.local.set;
	popupMock.chrome.storage.local.set = async (obj) => {
		await new Promise((r) => setTimeout(r, 15));
		return origSet(obj);
	};
	popupMock.chrome.tabs.query = async () => [{ id: 1, url: "https://example.com/" }];
	const svcForPopup = await import(pathToFileURL(path.join(ROOT, "background/yt_tools_service.js")).href);
	popupMock.chrome.runtime.sendMessage = async (msg) => {
		if (msg?.action === "shinku_yt_library_mutate") {
			return svcForPopup.handleYtLibraryMutation(msg, {});
		}
		return { success: true };
	};

	global.window = popupDom.window;
	global.document = popupDom.window.document;
	global.chrome = popupMock.chrome;
	try {
		runScriptInDom(popupDom, "yt-tools/yt_defaults.js");
		global.SHINKU_YT_DEFAULTS = popupDom.window.SHINKU_YT_DEFAULTS;
		global.SHINKU_YT_QUALITIES = popupDom.window.SHINKU_YT_QUALITIES;
		global.SHINKU_YT_UI_SCHEMA = popupDom.window.SHINKU_YT_UI_SCHEMA;

		const { createYouTubeToolsManager } = await import(
			pathToFileURL(path.join(ROOT, "popup/popup_youtube.js")).href
		);
		const mgr = createYouTubeToolsManager({});
		await mgr.initialize();

		// Dominant mode on non-YouTube tab opens MPV instead of trapping on YT tab
		assert.strictEqual(mgr.getActiveExtTab(), "mpv", "Dominant mode defaults to mpv on non-YouTube pages");
		// Corrupted entries ("" key, array value) filtered out; Infinity rendered safely as 0:00
		const cards = popupDom.window.document.querySelectorAll("#yt-library-list .yt-library-card");
		assert.strictEqual(cards.length, 2, "Only valid object entries rendered");
		assert.ok(
			!popupDom.window.document.getElementById("yt-library-list").textContent.includes("Infinity"),
			"Non-finite timestamp does not render Infinity:NaN:NaN"
		);

		// Concurrent library removes serialize properly without resurrecting v1
		const removeBtns = popupDom.window.document.querySelectorAll(".yt-lib-remove-btn");
		removeBtns[0].click();
		removeBtns[1].click();
		await new Promise((r) => setTimeout(r, 80));
		assert.strictEqual(Object.keys(popupMock.localData.shinkuLibrary).includes("v1"), false, "v1 deleted");
		assert.strictEqual(Object.keys(popupMock.localData.shinkuLibrary).includes("v2"), false, "v2 deleted");

		// Rapid settings toggles serialize properly without dropping intermediate change
		const cbShorts = popupDom.window.document.getElementById("yt-setting-shorts-removal");
		const cbLive = popupDom.window.document.getElementById("yt-setting-live-removal");
		cbShorts.checked = false;
		cbShorts.dispatchEvent(new popupDom.window.Event("change"));
		cbLive.checked = false;
		cbLive.dispatchEvent(new popupDom.window.Event("change"));
		await new Promise((r) => setTimeout(r, 80));
		assert.strictEqual(popupMock.localData.shinkuExtensionSettings["frame-removal-settings"]["shorts-removal"], false);
		assert.strictEqual(popupMock.localData.shinkuExtensionSettings["frame-removal-settings"]["live-removal"], false);

		// Number input saves on "input" immediately without requiring blur/"change", and does not clobber mid-typing out-of-range values
		const delayInput = popupDom.window.document.getElementById("yt-setting-hover-preview-delay");
		const boostInput = popupDom.window.document.getElementById("yt-setting-volume-boost-level");
		assert.ok(delayInput && boostInput, "Number inputs for hover-preview-delay and volume-boost-level rendered");
		delayInput.value = "5";
		delayInput.dispatchEvent(new popupDom.window.Event("input"));
		await new Promise((r) => setTimeout(r, 80));
		assert.strictEqual(
			popupMock.localData.shinkuExtensionSettings["thumbnail-title-settings"]["hover-preview-delay"],
			5,
			"hover-preview-delay saved immediately on input without blur"
		);
		const prevBoost = popupMock.localData.shinkuExtensionSettings["video-player-settings"]["volume-boost-level"];
		boostInput.value = "1";
		boostInput.dispatchEvent(new popupDom.window.Event("input"));
		await new Promise((r) => setTimeout(r, 40));
		assert.strictEqual(boostInput.value, "1", "Out-of-range intermediate input value not overwritten during typing");
		assert.strictEqual(
			popupMock.localData.shinkuExtensionSettings["video-player-settings"]["volume-boost-level"],
			prevBoost,
			"Out-of-range intermediate input value not saved to storage"
		);
	} finally {
		global.window = origWin2;
		global.document = origDoc2;
		global.chrome = origChrome2;
		global.SHINKU_YT_DEFAULTS = origDefaults2;
		global.SHINKU_YT_QUALITIES = origQualities2;
		global.SHINKU_YT_UI_SCHEMA = origSchema2;
		popupDom.window.close();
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

async function testPhase6AuditRegressions() {
	const svc = await import(pathToFileURL(path.join(ROOT, "background/yt_tools_service.js")).href);

	// 1. yt_bridge.js defaults toolsEnabled=false until initSettings confirms shinkuYtToolsEnabled===true
	{
		const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
			url: "https://www.youtube.com/watch?v=disabled001",
			runScripts: "outside-only",
		});
		const mock = createChromeMock({
			// shinkuYtToolsEnabled intentionally omitted (undefined => disabled)
			shinkuLibrary: { existing1: { id: "existing1", title: "Existing" } },
		});
		const posted = [];
		const origPost = dom.window.postMessage.bind(dom.window);
		dom.window.postMessage = (msg, targetOrigin) => {
			posted.push(msg);
			return origPost(msg, targetOrigin);
		};
		let mutateCalls = 0;
		mock.chrome.runtime.sendMessage = async (msg) => {
			if (msg?.action === "shinku_yt_library_mutate") mutateCalls++;
			return { success: true };
		};
		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_bridge.js", { chrome: mock.chrome });
			// Immediately before initSettings resolves, attempt save and library request
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__saveToLibrary", data: { videoId: "spoofVid123", entry: { title: "Spoof" } } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__requestLibrary" },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			await new Promise((r) => setTimeout(r, 30));
			// Also fire storage.onChanged for shinkuLibrary while disabled
			await mock.chrome.storage.local.set({
				shinkuLibrary: { existing1: { id: "existing1", title: "Changed" } },
			});
			await new Promise((r) => setTimeout(r, 20));

			assert.strictEqual(mutateCalls, 0, "Disabled bridge must block SHINKU__saveToLibrary");
			assert.strictEqual(
				posted.some((m) => m.type === "SHINKU__Library"),
				false,
				"Disabled bridge must block SHINKU__requestLibrary"
			);
			assert.strictEqual(
				posted.some((m) => m.type === "SHINKU__updatingLibrary"),
				false,
				"Disabled bridge must block storage.onChanged[shinkuLibrary]"
			);
			assert.ok(
				posted.some((m) => m.type === "SHINKU__toolsDisabled"),
				"Bridge posts SHINKU__toolsDisabled when shinkuYtToolsEnabled is unset"
			);
		} finally {
			dom.window.close();
		}
	}

	// 2. Host exclusion guard for music/studio/accounts/tv.youtube.com in yt_bridge.js and yt_content.js
	for (const blockedHost of [
		"music.youtube.com",
		"studio.youtube.com",
		"accounts.youtube.com",
		"tv.youtube.com",
	]) {
		const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
			url: `https://${blockedHost}/watch?v=abc12345678`,
			runScripts: "outside-only",
		});
		const mock = createChromeMock({ shinkuYtToolsEnabled: true });
		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_bridge.js", { chrome: mock.chrome });
			runScriptInDom(dom, "yt-tools/yt_content.js");
			assert.strictEqual(dom.window.__shinkuYtBridgeLoaded, undefined, `yt_bridge skips ${blockedHost}`);
			assert.strictEqual(dom.window.__shinkuYtContentLoaded, undefined, `yt_content skips ${blockedHost}`);
		} finally {
			dom.window.close();
		}
	}

	// 3. URL & thumbnail allowlists, 1000-entry eviction, and shinku_yt_library_mutate serialization & privilege boundary
	{
		const mock = createChromeMock({ shinkuYtToolsEnabled: true, shinkuLibrary: {} });
		const origChrome = global.chrome;
		global.chrome = mock.chrome;
		const origSet = mock.chrome.storage.local.set;
		mock.chrome.storage.local.set = async (obj) => {
			await new Promise((r) => setTimeout(r, 5));
			return origSet(obj);
		};
		try {
			// Reject evil/http/oversized thumbnail and url; accept valid i.ytimg.com / i9.ytimg.com / youtube.com / youtu.be
			const saveRes = await svc.handleYtLibraryMutation(
				{
					op: "save",
					videoId: "allowTest01",
					entry: {
						title: "Allowlist Test",
						thumbnail: "https://evil.example.com/pixel.png",
						url: "https://evil.example.com/watch?v=allowTest01",
					},
				},
				{ tab: { id: 1, url: "https://www.youtube.com/watch?v=allowTest01" } }
			);
			assert.strictEqual(saveRes.success, true);
			assert.strictEqual(mock.localData.shinkuLibrary.allowTest01.thumbnail, undefined, "Non-ytimg thumbnail stripped");
			assert.strictEqual(mock.localData.shinkuLibrary.allowTest01.url, undefined, "Non-YouTube url stripped");

			await svc.handleYtLibraryMutation(
				{
					op: "save",
					videoId: "allowTest02",
					entry: {
						title: "Valid Allowlist",
						thumbnail: "https://i9.ytimg.com/vi/allowTest02/mqdefault.jpg",
						url: "https://youtu.be/allowTest02",
						note: "Watch soon",
						pinned: true,
					},
				},
				{ tab: { id: 1, url: "https://www.youtube.com/watch?v=allowTest02" } }
			);
			assert.strictEqual(
				mock.localData.shinkuLibrary.allowTest02.thumbnail,
				"https://i9.ytimg.com/vi/allowTest02/mqdefault.jpg"
			);
			assert.strictEqual(mock.localData.shinkuLibrary.allowTest02.url, "https://youtu.be/allowTest02");
			assert.strictEqual(mock.localData.shinkuLibrary.allowTest02.note, "Watch soon");
			assert.strictEqual(mock.localData.shinkuLibrary.allowTest02.pinned, true);

			// Oversized thumbnail (>256) and URL (>512) rejected
			assert.strictEqual(
				svc.isAllowedYouTubeThumbnailUrl(`https://i.ytimg.com/${"a".repeat(250)}`),
				false,
				"Thumbnail > 256 chars rejected"
			);
			assert.strictEqual(
				svc.isAllowedYouTubeVideoUrl(`https://www.youtube.com/watch?v=abc&pad=${"x".repeat(500)}`),
				false,
				"URL > 512 chars rejected"
			);
			assert.strictEqual(
				svc.isAllowedYouTubeThumbnailUrl("http://i.ytimg.com/vi/abc/mqdefault.jpg"),
				false,
				"Non-HTTPS thumbnail rejected"
			);

			// Tab sender forbidden from update/delete/clear/import
			for (const forbiddenOp of ["update", "delete", "clear", "import"]) {
				const denied = await svc.handleYtLibraryMutation({ op: forbiddenOp, videoId: "allowTest01" }, { tab: { id: 2 } });
				assert.strictEqual(denied.success, false, `sender.tab must be forbidden from op=${forbiddenOp}`);
			}

			// Popup sender allowed for update, delete, clear, import & serialized under concurrent mutations
			const [r1, r2, r3] = await Promise.all([
				svc.handleYtLibraryMutation(
					{ op: "save", videoId: "raceVidA", entry: { title: "A" } },
					{ tab: { id: 1, url: "https://www.youtube.com/watch?v=raceVidA" } }
				),
				svc.handleYtLibraryMutation(
					{ op: "save", videoId: "raceVidB", entry: { title: "B" } },
					{ tab: { id: 1, url: "https://www.youtube.com/watch?v=raceVidB" } }
				),
				svc.handleYtLibraryMutation({ op: "delete", videoIds: ["allowTest01"] }, {}),
			]);
			assert.ok(r1.success && r2.success && r3.success);
			assert.ok(mock.localData.shinkuLibrary.raceVidA && mock.localData.shinkuLibrary.raceVidB, "Concurrent saves serialized");
			assert.strictEqual(mock.localData.shinkuLibrary.allowTest01, undefined, "Concurrent delete serialized");

			// 1000-entry eviction: evicts oldest done first, then oldest updatedAt
			const bulk = {};
			bulk.oldestDone = { id: "oldestDone", videoId: "oldestDone", done: true, doneAt: 100, updatedAt: 999999 };
			bulk.newerDone = { id: "newerDone", videoId: "newerDone", done: true, doneAt: 200, updatedAt: 999999 };
			bulk.oldestActive = { id: "oldestActive", videoId: "oldestActive", done: false, updatedAt: 50 };
			for (let i = 0; i < 1000; i++) {
				const id = `bulkVid_${String(i).padStart(4, "0")}`;
				bulk[id] = { id, videoId: id, done: false, updatedAt: 1000 + i };
			}
			const impRes = await svc.handleYtLibraryMutation({ op: "import", library: bulk, replace: true }, {});
			assert.strictEqual(impRes.success, true);
			assert.strictEqual(impRes.count, 1000, "Library capped at 1000 entries");
			assert.strictEqual(mock.localData.shinkuLibrary.oldestDone, undefined, "Oldest done evicted first");
			assert.strictEqual(mock.localData.shinkuLibrary.newerDone, undefined, "Second done evicted next");
			assert.strictEqual(mock.localData.shinkuLibrary.oldestActive, undefined, "Oldest active evicted third");
			assert.ok(mock.localData.shinkuLibrary.bulkVid_0999, "Newest active entry preserved");
		} finally {
			global.chrome = origChrome;
		}
	}

	// 4. shinku_yt_save_current_video 800ms timeout fallback when yt_content.js never responds
	{
		const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
			url: "https://www.youtube.com/watch?v=timeoutVid1",
			runScripts: "outside-only",
		});
		const intervals = [];
		const timeouts = [];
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
		const mock = createChromeMock({ shinkuYtToolsEnabled: true, shinkuLibrary: {} });
		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_bridge.js", { chrome: mock.chrome });
			await new Promise((r) => origSetTimeout(r, 30));

			// Mark mainContentAlive = true, then do NOT respond to SHINKU__saveCurrentVideo
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__requestSettings" },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			const resp = await new Promise((resolve) => {
				for (const listener of mock.runtimeListeners) {
					const asyncRet = listener({ action: "shinku_yt_save_current_video" }, {}, resolve);
					assert.strictEqual(asyncRet, true, "Bridge keeps message channel open while awaiting save");
				}
			});
			assert.strictEqual(resp.success, false, "Timed-out save returns success:false for oEmbed fallback");
			assert.strictEqual(resp.saved, false);
		} finally {
			for (const id of intervals) origClearInterval(id);
			for (const id of timeouts) origClearTimeout(id);
			dom.window.close();
		}
	}

	// 5. video.__shinkuAudioBoost non-enumerable reuse across yt_content.js re-injection
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=boostVid001", runScripts: "outside-only" }
		);
		let audioCtxCreations = 0;
		let mediaSourceCreations = 0;
		const createdGainNodes = [];
		class FakeAudioContext {
			constructor() {
				audioCtxCreations++;
				this.state = "running";
				this.destination = { id: "dest" };
			}
			createMediaElementSource() {
				mediaSourceCreations++;
				if (mediaSourceCreations > 1) {
					throw new Error("InvalidStateError: HTMLMediaElement already connected");
				}
				return { connect() {} };
			}
			createGain() {
				const node = { gain: { value: 1 }, connect() {} };
				createdGainNodes.push(node);
				return node;
			}
			async resume() {}
		}
		dom.window.AudioContext = FakeAudioContext;
		dom.window.requestAnimationFrame = () => 1;
		dom.window.cancelAnimationFrame = () => {};
		const video = dom.window.document.querySelector("video");
		Object.defineProperty(video, "readyState", { configurable: true, get: () => 2 });

		const sendSettings = (boostLevel) => {
			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["video-player-settings"]["video-settings"] = true;
			settings["video-player-settings"]["volume-boost-enable"] = true;
			settings["video-player-settings"]["volume-boost-level"] = boostLevel;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
		};

		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_content.js");
			sendSettings(200);
			assert.strictEqual(audioCtxCreations, 1, "First injection creates AudioContext once");
			assert.strictEqual(mediaSourceCreations, 1, "First injection creates MediaElementAudioSourceNode once");
			assert.strictEqual(createdGainNodes[0].gain.value, 2, "Gain set to 2.0");
			assert.strictEqual(
				Object.prototype.propertyIsEnumerable.call(video, "__shinkuAudioBoost"),
				false,
				"__shinkuAudioBoost must be non-enumerable"
			);

			// Re-inject yt_content.js (simulates OFF -> ON toggle)
			runScriptInDom(dom, "yt-tools/yt_content.js");
			assert.strictEqual(createdGainNodes[0].gain.value, 1, "Teardown resets gain to 1.0");
			sendSettings(250);
			assert.strictEqual(audioCtxCreations, 1, "Re-injection reuses existing AudioContext");
			assert.strictEqual(mediaSourceCreations, 1, "Re-injection does not call createMediaElementSource again");
			assert.strictEqual(createdGainNodes[0].gain.value, 2.5, "Re-injected script updates reused gainNode");
		} finally {
			if (typeof dom.window.__shinkuYtContentTeardown === "function") {
				dom.window.__shinkuYtContentTeardown();
			}
			dom.window.close();
		}
	}

	// 6. popup_youtube.js: createLibraryCard rejects evil thumbnail URLs & flushes pending text writes on pagehide
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="youtube-tools-view">
					<input type="checkbox" id="yt-tools-master-enable" />
					<div id="yt-tools-library-panel">
						<div id="yt-library-list"></div>
						<div id="yt-library-empty"></div>
					</div>
					<div id="yt-tools-settings-panel">
						<div id="yt-frame-removal-settings"></div>
					</div>
				</div>
			</body></html>`,
			{ url: "https://example.invalid/popup.html", runScripts: "outside-only" }
		);
		const origWindow = global.window;
		const origDocument = global.document;
		const origChrome = global.chrome;
		const origDefaults = global.SHINKU_YT_DEFAULTS;
		const origQualities = global.SHINKU_YT_QUALITIES;
		const origSchema = global.SHINKU_YT_UI_SCHEMA;

		const mock = createChromeMock({
			shinkuYtToolsEnabled: true,
			shinkuLibrary: {
				evilThumb01: {
					id: "evilThumb01",
					title: "Tracker Test",
					thumbnail: "https://tracker.evil.example/beacon.gif",
					updatedAt: 500,
				},
			},
			shinkuExtensionSettings: {
				"frame-removal-settings": { "frame-removal": true, "blocked-keywords": "" },
			},
		});
		global.window = dom.window;
		global.document = dom.window.document;
		global.chrome = mock.chrome;
		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			global.SHINKU_YT_DEFAULTS = dom.window.SHINKU_YT_DEFAULTS;
			global.SHINKU_YT_QUALITIES = dom.window.SHINKU_YT_QUALITIES;
			global.SHINKU_YT_UI_SCHEMA = [
				{
					id: "frame-removal-settings",
					title: "Feed Filtering",
					masterKey: "frame-removal",
					controls: [{ key: "blocked-keywords", label: "Blocked Keywords", type: "text" }],
				},
			];
			const { createYouTubeToolsManager } = await import(
				pathToFileURL(path.join(ROOT, "popup/popup_youtube.js")).href
			);
			const mgr = createYouTubeToolsManager({});
			await mgr.initialize();

			const img = document.querySelector("#yt-library-list .yt-lib-thumb");
			assert.strictEqual(
				img.src,
				"https://i.ytimg.com/vi/evilThumb01/mqdefault.jpg",
				"createLibraryCard replaces non-ytimg thumbnail with safe fallback"
			);

			const textInput = document.getElementById("yt-setting-blocked-keywords");
			textInput.value = "spoiler, clickbait";
			textInput.dispatchEvent(new dom.window.Event("input"));
			// Trigger pagehide immediately before 200ms debounce expires
			dom.window.dispatchEvent(new dom.window.Event("pagehide"));
			await new Promise((r) => setTimeout(r, 10));
			assert.strictEqual(
				mock.localData.shinkuExtensionSettings["frame-removal-settings"]["blocked-keywords"],
				"spoiler, clickbait",
				"pagehide flushes pending debounced text input write immediately"
			);
		} finally {
			global.window = origWindow;
			global.document = origDocument;
			global.chrome = origChrome;
			global.SHINKU_YT_DEFAULTS = origDefaults;
			global.SHINKU_YT_QUALITIES = origQualities;
			global.SHINKU_YT_UI_SCHEMA = origSchema;
			dom.window.close();
		}
	}
}

async function testYtLiveChatFullContainerRemoval() {
	console.log("Running testYtLiveChatFullContainerRemoval...");
	const dom = new JSDOM(
		`<!DOCTYPE html><html><head></head><body>
			<ytd-watch-flexy live-chat-present-and-expanded="">
				<div id="secondary-inner">
					<div id="chat-container">
						<ytd-live-chat-frame id="chat">
							<div id="show-hide-button"><button id="chat-collapse-btn" type="button">Hide chat</button></div>
						</ytd-live-chat-frame>
					</div>
				</div>
				<ytd-engagement-panel-section-list-renderer target-id="engagement-panel-live-chat-replay" visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED">
					<div id="visibility-button"><button id="panel-close-btn" type="button">Close</button></div>
				</ytd-engagement-panel-section-list-renderer>
			</ytd-watch-flexy>
		</body></html>`,
		{ url: "https://www.youtube.com/watch?v=streamVod01", runScripts: "outside-only" }
	);

	let frameCloseClicks = 0;
	let panelCloseClicks = 0;
	const frame = dom.window.document.getElementById("chat");
	const frameBtn = dom.window.document.getElementById("chat-collapse-btn");
	const panel = dom.window.document.querySelector('ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-live-chat-replay"]');
	const panelBtn = dom.window.document.getElementById("panel-close-btn");
	frameBtn.addEventListener("click", () => {
		frameCloseClicks++;
		frame.setAttribute("collapsed", "");
	});
	panelBtn.addEventListener("click", () => {
		panelCloseClicks++;
		panel.setAttribute("visibility", "ENGAGEMENT_PANEL_VISIBILITY_HIDDEN");
	});

	const origSetTimeout = dom.window.setTimeout.bind(dom.window);
	const origClearTimeout = dom.window.clearTimeout.bind(dom.window);
	const timers = [];
	dom.window.setTimeout = (fn, ms, ...args) => {
		const id = origSetTimeout(fn, ms, ...args);
		timers.push(id);
		return id;
	};
	dom.window.requestAnimationFrame = () => 1;
	dom.window.cancelAnimationFrame = () => {};

	const windowProxy = new Proxy(dom.window, {
		get(target, prop) {
			if (prop === "window" || prop === "globalThis" || prop === "self") return windowProxy;
			if (prop === "addEventListener") {
				return (type, fn, opts) => {
					if (type !== "message") return target.addEventListener(type, fn, opts);
					return target.addEventListener(
						type,
						(ev) => {
							const wrapped = new Proxy(ev, {
								get(t, p) {
									if (p === "source") return windowProxy;
									const v = Reflect.get(t, p, t);
									return typeof v === "function" ? v.bind(t) : v;
								},
							});
							return fn.call(windowProxy, wrapped);
						},
						opts
					);
				};
			}
			const val = Reflect.get(target, prop, target);
			return typeof val === "function" ? val.bind(target) : val;
		},
		set(target, prop, value) {
			return Reflect.set(target, prop, value, target);
		},
	});

	const context = vm.createContext({
		window: windowProxy,
		globalThis: windowProxy,
		self: windowProxy,
		document: dom.window.document,
		location: dom.window.location,
		navigator: dom.window.navigator,
		MutationObserver: dom.window.MutationObserver,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		Node: dom.window.Node,
		Event: dom.window.Event,
		MouseEvent: dom.window.MouseEvent,
		MessageEvent: dom.window.MessageEvent,
		CustomEvent: dom.window.CustomEvent,
		URL: dom.window.URL,
		setTimeout: dom.window.setTimeout,
		clearTimeout: dom.window.clearTimeout,
		setInterval: () => 1,
		clearInterval: () => {},
		requestAnimationFrame: dom.window.requestAnimationFrame,
		cancelAnimationFrame: dom.window.cancelAnimationFrame,
		console,
	});

	try {
		vm.runInContext(fs.readFileSync(path.join(ROOT, "yt-tools/yt_content.js"), "utf8"), context);
		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: {
					type: "SHINKU__updateUserSetting",
					data: {
						"distraction-settings": {
							"distraction-master": true,
							"hide-live-chat": true,
						},
					},
				},
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);

		const styleEl = dom.window.document.getElementById("shinku-distraction-style");
		assert.ok(styleEl, "Distraction style tag should be injected");
		assert.ok(styleEl.textContent.includes("#chat-container"), "CSS must hide outer #chat-container box");
		assert.ok(styleEl.textContent.includes("engagement-panel-live-chat-replay"), "CSS must hide live chat replay engagement panel");
		assert.ok(styleEl.textContent.includes("#panels-full-bleed-container"), "CSS must hide theater full-bleed chat container");
		assert.strictEqual(frameCloseClicks, 1, "Expanded live chat frame close button must be clicked once");
		assert.strictEqual(panelCloseClicks, 1, "Expanded live chat replay panel close button must be clicked once");
		assert.strictEqual(
			dom.window.document.querySelector("ytd-watch-flexy").hasAttribute("live-chat-present-and-expanded"),
			false,
			"ytd-watch-flexy must have live-chat-present-and-expanded cleared"
		);

		// Re-sending settings on the same video must NOT click collapse a second time
		dom.window.dispatchEvent(
			new dom.window.MessageEvent("message", {
				data: {
					type: "SHINKU__updateUserSetting",
					data: {
						"distraction-settings": {
							"distraction-master": true,
							"hide-live-chat": true,
						},
					},
				},
				source: dom.window,
				origin: dom.window.location.origin,
			})
		);
		assert.strictEqual(frameCloseClicks, 1, "Already-collapsed chat frame must not be toggled back open");
	} finally {
		for (const id of timers) origClearTimeout(id);
		dom.window.close();
	}
}

async function testYtSettingsComprehensiveAuditRegressions() {
	// 1. Bridge re-enable from initially-disabled state must load saved user settings, not raw defaults
	{
		const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
			url: "https://www.youtube.com/watch?v=reenable1234",
			runScripts: "outside-only",
		});
		const mock = createChromeMock({
			shinkuYtToolsEnabled: false,
			shinkuExtensionSettings: {
				"video-player-settings": { "quality-selection": "hd720", pause: false },
			},
		});
		const posted = [];
		const origPost = dom.window.postMessage.bind(dom.window);
		dom.window.postMessage = (msg, origin) => {
			posted.push(msg);
			return origPost(msg, origin);
		};
		const intervals = [];
		const timeouts = [];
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
			runScriptInDom(dom, "yt-tools/yt_bridge.js", { chrome: mock.chrome });
			await new Promise((r) => origSetTimeout(r, 20));

			posted.length = 0;
			await mock.chrome.storage.local.set({ shinkuYtToolsEnabled: true });
			await new Promise((r) => origSetTimeout(r, 30));

			const settingsMsg = posted.find(
				(m) => m.type === "SHINKU__userSetting" || m.type === "SHINKU__toolsEnabled"
			);
			assert.ok(settingsMsg, "Re-enabling bridge must post settings to MAIN world");
			assert.strictEqual(
				settingsMsg.data["video-player-settings"]["quality-selection"],
				"hd720",
				"Re-enabling bridge must preserve saved user quality-selection"
			);
			assert.strictEqual(
				settingsMsg.data["video-player-settings"].pause,
				false,
				"Re-enabling bridge must preserve saved user pause preference"
			);
		} finally {
			for (const id of intervals) origClearInterval(id);
			for (const id of timeouts) origClearTimeout(id);
			dom.window.close();
		}
	}

	// 2. Content script: Shift+Scroll deltaX, sticky fullscreen guard, cinema fullscreen hide,
	//    unrelated hot-reload preserves manual speed/quality, and toolsEnabled re-requests library
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<ytd-watch-flexy>
					<div id="player">
						<div id="movie_player">
							<video class="html5-main-video"></video>
							<div class="ytp-right-controls"></div>
						</div>
					</div>
				</ytd-watch-flexy>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=auditVid1234", runScripts: "outside-only" }
		);
		const win = dom.window;
		const doc = win.document;
		const player = doc.getElementById("movie_player");
		const video = doc.querySelector("video.html5-main-video");
		let playerRate = 1;
		let playerQuality = "auto";
		let qualityCalls = 0;
		player.setPlaybackRate = (r) => {
			playerRate = r;
		};
		player.setPlaybackQuality = (q) => {
			playerQuality = q;
			qualityCalls++;
		};
		player.setPlaybackQualityRange = () => {};
		Object.defineProperty(video, "readyState", { value: 2, configurable: true });
		Object.defineProperty(video, "duration", { value: 120, configurable: true });
		video.playbackRate = 1;
		Object.defineProperty(win, "scrollY", { value: 600, writable: true, configurable: true });

		const posted = [];
		const origPost = win.postMessage.bind(win);
		win.postMessage = (msg, origin) => {
			posted.push(msg);
			return origPost(msg, origin);
		};
		const timeouts = [];
		const origSetTimeout = win.setTimeout.bind(win);
		const origClearTimeout = win.clearTimeout.bind(win);
		win.setTimeout = (fn, ms, ...args) => {
			const id = origSetTimeout(fn, ms, ...args);
			timeouts.push(id);
			return id;
		};
		win.requestAnimationFrame = () => 1;
		win.cancelAnimationFrame = () => {};

		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_content.js");

			const settings = JSON.parse(JSON.stringify(win.SHINKU_YT_DEFAULTS));
			settings["video-player-settings"]["playback-speed"] = "1.5";
			settings["video-player-settings"]["quality-selection"] = "hd1080";
			settings["video-player-settings"]["shift-scroll-speed"] = true;
			settings["video-player-settings"]["sticky-mini-player"] = true;
			settings["video-player-settings"]["cinema-mode"] = true;

			win.dispatchEvent(
				new win.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: win,
					origin: win.location.origin,
				})
			);

			assert.strictEqual(video.playbackRate, 1.5, "Initial playback speed applied");
			assert.strictEqual(playerQuality, "hd1080", "Initial quality applied");
			const initialQualityCalls = qualityCalls;

			// Shift + wheel with deltaY=0, deltaX=-100 (Chrome/Linux horizontal swap)
			const wheelEvt = new win.WheelEvent("wheel", {
				shiftKey: true,
				deltaY: 0,
				deltaX: -100,
				bubbles: true,
				cancelable: true,
			});
			player.dispatchEvent(wheelEvt);
			assert.strictEqual(video.playbackRate, 1.75, "Shift+Scroll with deltaX must adjust playback speed");
			assert.strictEqual(playerRate, 1.75);

			// Unrelated setting change (hide-comments) must NOT clobber manual speed/quality
			const updatedUnrelated = JSON.parse(JSON.stringify(settings));
			updatedUnrelated["distraction-settings"]["hide-comments"] = true;
			win.dispatchEvent(
				new win.MessageEvent("message", {
					data: { type: "SHINKU__updateUserSetting", data: updatedUnrelated },
					source: win,
					origin: win.location.origin,
				})
			);
			assert.strictEqual(video.playbackRate, 1.75, "Unrelated setting update must not reset manual speed");
			assert.strictEqual(qualityCalls, initialQualityCalls, "Unrelated setting update must not re-force quality");

			// Changing playback-speed itself MUST apply immediately
			const updatedSpeed = JSON.parse(JSON.stringify(updatedUnrelated));
			updatedSpeed["video-player-settings"]["playback-speed"] = "2";
			win.dispatchEvent(
				new win.MessageEvent("message", {
					data: { type: "SHINKU__updateUserSetting", data: updatedSpeed },
					source: win,
					origin: win.location.origin,
				})
			);
			assert.strictEqual(video.playbackRate, 2, "Changing playback-speed setting must apply immediately");

			// Sticky mini-player CSS must guard against fullscreen
			const stickyStyle = doc.getElementById("shinku-sticky-player-style");
			assert.ok(stickyStyle, "Sticky mini-player style tag must exist");
			assert.ok(
				stickyStyle.textContent.includes("#movie_player:not(.ytp-fullscreen)"),
				"Sticky mini-player CSS must exclude fullscreen player"
			);

			// Cinema backdrop must hide in fullscreen and restore on exit
			const backdrop = doc.getElementById("shinku-cinema-backdrop");
			assert.ok(backdrop, "Cinema backdrop should exist");
			assert.strictEqual(backdrop.style.display, "");
			const watchFlexy = doc.querySelector("ytd-watch-flexy");
			watchFlexy.setAttribute("fullscreen", "");
			win.dispatchEvent(new win.Event("resize"));
			assert.strictEqual(backdrop.style.display, "none", "Cinema backdrop must hide during fullscreen");
			watchFlexy.removeAttribute("fullscreen");
			win.dispatchEvent(new win.Event("resize"));
			assert.strictEqual(backdrop.style.display, "", "Cinema backdrop must restore after exiting fullscreen");

			// SHINKU__toolsEnabled must re-request library
			posted.length = 0;
			win.dispatchEvent(
				new win.MessageEvent("message", {
					data: { type: "SHINKU__toolsEnabled", data: updatedSpeed },
					source: win,
					origin: win.location.origin,
				})
			);
			assert.ok(
				posted.some((m) => m.type === "SHINKU__requestLibrary"),
				"SHINKU__toolsEnabled must re-request library to sync changes made while disabled"
			);
		} finally {
			if (typeof win.__shinkuYtContentTeardown === "function") {
				win.__shinkuYtContentTeardown();
			}
			for (const id of timeouts) origClearTimeout(id);
			win.close();
		}
	}

	// 3. Popup YT settings: inner FORBIDDEN_KEYS/undefined filtering, invalid select fallback,
	//    and delayed self-echo storage.onChanged protection
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="popup-extension-tabs">
					<button class="ext-tab-btn active" data-ext-tab="mpv"></button>
					<button class="ext-tab-btn" data-ext-tab="yt"></button>
				</div>
				<div id="youtube-tools-view" style="display:none;">
					<input type="checkbox" id="yt-tools-master-enable">
					<div id="yt-tools-disabled-notice"></div>
					<div id="yt-tools-library-panel"><div id="yt-library-list"></div><div id="yt-library-empty"></div></div>
					<div id="yt-tools-settings-panel">
						<div id="yt-frame-removal-settings" class="yt-settings-group"></div>
						<div id="yt-distraction-settings" class="yt-settings-group"></div>
						<div id="yt-video-player-settings" class="yt-settings-group"></div>
						<div id="yt-thumbnail-title-settings" class="yt-settings-group"></div>
						<div id="yt-playlist-manager-settings" class="yt-settings-group"></div>
					</div>
				</div>
			</body></html>`,
			{ url: "https://extension.local/popup.html", runScripts: "outside-only" }
		);
		const origDoc = global.document;
		const origWin = global.window;
		const origChrome = global.chrome;
		const origDefaults = global.SHINKU_YT_DEFAULTS;
		const origQualities = global.SHINKU_YT_QUALITIES;
		const origSpeeds = global.SHINKU_YT_SPEEDS;
		const origCodecs = global.SHINKU_YT_CODECS;
		const origSchema = global.SHINKU_YT_UI_SCHEMA;

		runScriptInDom(dom, "yt-tools/yt_defaults.js");
		const poisonedStored = JSON.parse(
			'{"video-player-settings":{"quality-selection":"invalid_quality_value","constructor":"evil","prototype":"evil"}}'
		);
		poisonedStored["video-player-settings"]["pause"] = undefined;

		const storageListeners = [];
		const localData = {
			shinkuYtToolsEnabled: true,
			shinkuExtensionSettings: poisonedStored,
			shinkuLibrary: {},
		};
		const delayedOnChangedEvents = [];
		const customChrome = {
			storage: {
				local: {
					async get(keys) {
						const out = {};
						for (const k of Array.isArray(keys) ? keys : [keys]) {
							if (Object.prototype.hasOwnProperty.call(localData, k)) out[k] = localData[k];
						}
						return out;
					},
					async set(obj) {
						const changes = {};
						for (const [k, v] of Object.entries(obj)) {
							changes[k] = { oldValue: localData[k], newValue: v };
							localData[k] = v;
						}
						// Queue onChanged instead of firing synchronously to simulate real Chrome async delivery
						delayedOnChangedEvents.push(changes);
					},
				},
				onChanged: {
					addListener(fn) {
						storageListeners.push(fn);
					},
				},
			},
			runtime: { sendMessage: async () => ({ success: true }) },
			tabs: { query: async () => [] },
		};

		global.document = dom.window.document;
		global.window = dom.window;
		global.chrome = customChrome;
		global.SHINKU_YT_DEFAULTS = dom.window.SHINKU_YT_DEFAULTS;
		global.SHINKU_YT_QUALITIES = dom.window.SHINKU_YT_QUALITIES;
		global.SHINKU_YT_SPEEDS = dom.window.SHINKU_YT_SPEEDS;
		global.SHINKU_YT_CODECS = dom.window.SHINKU_YT_CODECS;
		global.SHINKU_YT_UI_SCHEMA = dom.window.SHINKU_YT_UI_SCHEMA;

		try {
			const { createYouTubeToolsManager } = await import(
				pathToFileURL(path.join(ROOT, "popup/popup_youtube.js")).href
			);
			const manager = createYouTubeToolsManager();
			await manager.initialize();

			const qualitySelect = dom.window.document.getElementById("yt-setting-quality-selection");
			assert.strictEqual(
				qualitySelect.value,
				"hd1080",
				"Invalid stored select value must fall back to default option instead of blank"
			);

			const pauseCb = dom.window.document.getElementById("yt-setting-pause");
			assert.strictEqual(
				pauseCb.checked,
				true,
				"undefined stored value must not overwrite default true"
			);

			// Trigger Write A (shorts-removal = false), let it resolve, then trigger Write B (live-removal = false)
			const shortsCb = dom.window.document.getElementById("yt-setting-shorts-removal");
			const liveCb = dom.window.document.getElementById("yt-setting-live-removal");
			shortsCb.checked = false;
			shortsCb.dispatchEvent(new dom.window.Event("change"));
			await new Promise((r) => setTimeout(r, 10));

			liveCb.checked = false;
			liveCb.dispatchEvent(new dom.window.Event("change"));
			await new Promise((r) => setTimeout(r, 10));

			assert.strictEqual(delayedOnChangedEvents.length, 2, "Two writes queued");
			// Deliver stale Write A's onChanged AFTER Write B already completed
			for (const fn of storageListeners) {
				fn(delayedOnChangedEvents[0], "local");
			}
			assert.strictEqual(
				liveCb.checked,
				false,
				"Delayed self-echo of Write A must not revert Write B in UI"
			);
			assert.strictEqual(
				Object.prototype.hasOwnProperty.call(
					localData.shinkuExtensionSettings["video-player-settings"],
					"constructor"
				),
				false,
				"Inner FORBIDDEN_KEYS must be stripped before saving"
			);
		} finally {
			global.document = origDoc;
			global.window = origWin;
			global.chrome = origChrome;
			global.SHINKU_YT_DEFAULTS = origDefaults;
			global.SHINKU_YT_QUALITIES = origQualities;
			global.SHINKU_YT_SPEEDS = origSpeeds;
			global.SHINKU_YT_CODECS = origCodecs;
			global.SHINKU_YT_UI_SCHEMA = origSchema;
			dom.window.close();
		}
	}
}

async function testYtAuditRegressionGuards() {
	// 1. yt_tools_service: handleSaveYouTubeLinkToLibrary preserves existing title/channel when oEmbed fails
	{
		const mock = createChromeMock({
			shinkuYtToolsEnabled: true,
			shinkuLibrary: {
				keepVid1234: {
					id: "keepVid1234",
					videoId: "keepVid1234",
					title: "Existing Saved Title",
					channel: "Existing Channel",
					uploader: "Existing Channel",
					currentTime: 77,
					duration: 300,
					updatedAt: 1000,
				},
			},
		});
		const origChrome = global.chrome;
		const origFetch = global.fetch;
		global.chrome = mock.chrome;
		global.fetch = async () => {
			throw new Error("oEmbed network failure");
		};
		try {
			const svc = await import(pathToFileURL(path.join(ROOT, "background/yt_tools_service.js")).href);
			const res = await svc.handleSaveYouTubeLinkToLibrary(
				"https://www.youtube.com/watch?v=keepVid1234",
				null
			);
			assert.deepStrictEqual(res, { success: true, videoId: "keepVid1234" });
			const saved = mock.localData.shinkuLibrary.keepVid1234;
			assert.strictEqual(saved.title, "Existing Saved Title", "oEmbed failure must preserve existing title");
			assert.strictEqual(saved.channel, "Existing Channel", "oEmbed failure must preserve existing channel");
			assert.strictEqual(saved.uploader, "Existing Channel", "oEmbed failure must preserve existing uploader");

			// 2. yt_tools_service: handleYtLibraryMutation rejects op: "save" from non-YouTube tab sender.tab
			const badSenderRes = await svc.handleYtLibraryMutation(
				{
					action: "shinku_yt_library_mutate",
					op: "save",
					videoId: "evilTab1234",
					entry: { title: "Evil Tab Save" },
				},
				{ tab: { id: 99, url: "https://evil.example.com/page" } }
			);
			assert.strictEqual(badSenderRes.success, false, "Non-YouTube sender.tab must be rejected");
			assert.strictEqual(
				mock.localData.shinkuLibrary.evilTab1234,
				undefined,
				"Non-YouTube sender.tab must not write to shinkuLibrary"
			);
		} finally {
			global.chrome = origChrome;
			global.fetch = origFetch;
		}
	}

	// 3. yt_content.js: isAdPlaying() blocks handleVideoEnded, flushVideoProgress, applyAutoPause, applyFastResume
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player" class="ad-showing">
					<video class="html5-main-video"></video>
					<div class="ytp-right-controls"></div>
				</div>
				<h1 class="ytd-watch-metadata"><yt-formatted-string>Main Video</yt-formatted-string></h1>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=adGuard1234", runScripts: "outside-only" }
		);
		const timeouts = [];
		const origSetTimeout = dom.window.setTimeout.bind(dom.window);
		const origClearTimeout = dom.window.clearTimeout.bind(dom.window);
		dom.window.setTimeout = (fn, ms, ...args) => {
			const id = origSetTimeout(fn, ms, ...args);
			timeouts.push(id);
			return id;
		};
		dom.window.requestAnimationFrame = () => 1;
		dom.window.cancelAnimationFrame = () => {};

		const postedMessages = [];
		const origPostMessage = dom.window.postMessage.bind(dom.window);
		dom.window.postMessage = (msg, targetOrigin) => {
			postedMessages.push(msg);
			return origPostMessage(msg, targetOrigin);
		};

		const player = dom.window.document.getElementById("movie_player");
		const video = dom.window.document.querySelector("video.html5-main-video");
		const seekCalls = [];
		let pauseCalled = false;
		let assignedUrl = null;
		player.getVideoData = () => ({ video_id: "adGuard1234" });
		player.seekTo = (t) => seekCalls.push(t);
		player.pauseVideo = () => {
			pauseCalled = true;
		};
		player.getPlayerState = () => 1;
		player.setPlaybackQualityRange = () => {};
		player.setPlaybackQuality = () => {};
		Object.defineProperty(video, "readyState", { configurable: true, get: () => 2 });
		Object.defineProperty(video, "duration", { configurable: true, get: () => 180 });
		Object.defineProperty(video, "currentTime", { configurable: true, get: () => 30, set: () => {} });
		Object.defineProperty(video, "paused", { configurable: true, get: () => false });

		const locationProxy = new Proxy(
			{},
			{
				get(_target, prop) {
					if (prop === "assign") {
						return (u) => {
							assignedUrl = u;
						};
					}
					const val = Reflect.get(dom.window.location, prop, dom.window.location);
					return typeof val === "function" ? val.bind(dom.window.location) : val;
				},
			}
		);
		const windowProxy = new Proxy(dom.window, {
			get(target, prop) {
				if (prop === "location") return locationProxy;
				if (prop === "window" || prop === "globalThis" || prop === "self") return windowProxy;
				if (prop === "addEventListener") {
					return (type, fn, opts) => {
						if (type !== "message") return target.addEventListener(type, fn, opts);
						return target.addEventListener(
							type,
							(ev) =>
								fn.call(
									windowProxy,
									new Proxy(ev, {
										get(t, p) {
											if (p === "source") return windowProxy;
											const v = Reflect.get(t, p, t);
											return typeof v === "function" ? v.bind(t) : v;
										},
									})
								),
							opts
						);
					};
				}
				const val = Reflect.get(target, prop, target);
				return typeof val === "function" ? val.bind(target) : val;
			},
			set(target, prop, value) {
				return Reflect.set(target, prop, value, target);
			},
		});

		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			const contentCode = fs.readFileSync(path.join(ROOT, "yt-tools/yt_content.js"), "utf8");
			const contentCtx = vm.createContext({
				window: windowProxy,
				globalThis: windowProxy,
				self: windowProxy,
				document: dom.window.document,
				URL: dom.window.URL,
				MutationObserver: dom.window.MutationObserver,
				setTimeout: dom.window.setTimeout,
				clearTimeout: dom.window.clearTimeout,
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
				console,
			});
			vm.runInContext(contentCode, contentCtx, { filename: "yt-tools/yt_content.js" });

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["video-player-settings"].pause = true;
			settings["playlist-manager"]["auto-update-library"] = true;
			settings["playlist-manager"]["auto-next"] = true;

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__Library",
						data: {
							adGuard1234: { id: "adGuard1234", videoId: "adGuard1234", currentTime: 65, updatedAt: 2000 },
							nextVid9999: { id: "nextVid9999", videoId: "nextVid9999", currentTime: 0, updatedAt: 1000 },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			video.dispatchEvent(new dom.window.Event("loadedmetadata"));
			video.dispatchEvent(new dom.window.Event("pause"));
			video.dispatchEvent(new dom.window.Event("ended"));
			dom.window.dispatchEvent(new dom.window.Event("pagehide"));

			assert.strictEqual(seekCalls.length, 0, "isAdPlaying must block applyFastResume");
			assert.strictEqual(pauseCalled, false, "isAdPlaying must block applyAutoPause");
			assert.strictEqual(assignedUrl, null, "isAdPlaying must block handleVideoEnded auto-next");
			assert.strictEqual(
				postedMessages.filter((m) => m.type === "SHINKU__saveToLibrary").length,
				0,
				"isAdPlaying must block flushVideoProgress / handleVideoEnded library saves"
			);
		} finally {
			for (const id of timeouts) origClearTimeout(id);
			dom.window.close();
		}
	}

	// 4. yt_content.js: classifyFeedItem shelf safety, hover shield bookmark ignore,
	//    isWatchedProgressHigh px vs %, strip-tracking-params external links, clean-clickbait-titles DOM & acronyms
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<ytd-rich-section-renderer id="mixed-section">
					<span id="title">Recommended</span>
					<a href="/shorts/oneShort123">Short</a>
				</ytd-rich-section-renderer>
				<ytd-rich-item-renderer id="px-progress-card">
					<div class="ytThumbnailOverlayProgressBarHostWatchedProgressBarSegment" style="width: 120px;"></div>
				</ytd-rich-item-renderer>
				<ytd-rich-item-renderer id="pct-progress-card">
					<div class="ytThumbnailOverlayProgressBarHostWatchedProgressBarSegment" style="width: 95%;"></div>
				</ytd-rich-item-renderer>
				<ytd-rich-item-renderer id="hover-card">
					<ytd-thumbnail id="hover-thumb"><a href="/watch?v=hoverVid123"></a></ytd-thumbnail>
				</ytd-rich-item-renderer>
				<a id="ext-link" href="https://example.com/page?si=keepme&pp=keepme">External</a>
				<a id="yt-link" href="https://www.youtube.com/watch?v=track123456&si=stripme&pp=stripme">YT</a>
				<div id="video-title" class="title-with-child"><span>NASA AND CPU AMAZING!!</span><em id="child-badge">4K</em></div>
			</body></html>`,
			{ url: "https://www.youtube.com/", runScripts: "outside-only" }
		);
		dom.window.requestAnimationFrame = () => 1;
		dom.window.cancelAnimationFrame = () => {};
		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_content.js");

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["frame-removal-settings"]["frame-removal"] = true;
			settings["frame-removal-settings"]["shorts-removal"] = true;
			settings["frame-removal-settings"]["watched-removal"] = true;
			settings["thumbnail-title-settings"]["thumbnail-master"] = true;
			settings["thumbnail-title-settings"]["hover-preview-guard"] = true;
			settings["thumbnail-title-settings"]["strip-tracking-params"] = true;
			settings["thumbnail-title-settings"]["clean-clickbait-titles"] = true;
			settings["playlist-manager"]["playlist-manager"] = true;
			settings["playlist-manager"]["thumbnail-bookmark-btn"] = true;

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			// Shelf safety: mixed ytd-rich-section-renderer with a single /shorts/ link must NOT be hidden
			const mixedSection = dom.window.document.getElementById("mixed-section");
			assert.strictEqual(
				mixedSection.hasAttribute("data-shinku-hidden"),
				false,
				"classifyFeedItem must not hide a whole ytd-rich-section-renderer just for containing one Shorts link"
			);

			// isWatchedProgressHigh: ignores px widths, hides percentage >= 90%
			assert.strictEqual(
				dom.window.document.getElementById("px-progress-card").hasAttribute("data-shinku-hidden"),
				false,
				"isWatchedProgressHigh must ignore pixel widths like 120px"
			);
			assert.strictEqual(
				dom.window.document.getElementById("pct-progress-card").hasAttribute("data-shinku-hidden"),
				true,
				"isWatchedProgressHigh must match percentages like 95%"
			);

			// Hover shield ignores pointer events targeting .shinku-thumb-bookmark-btn
			const bmBtn = dom.window.document.querySelector("#hover-thumb .shinku-thumb-bookmark-btn");
			assert.ok(bmBtn, "Thumbnail bookmark button should be attached");
			const hoverEv = new dom.window.MouseEvent("mouseover", { bubbles: true, cancelable: true });
			bmBtn.dispatchEvent(hoverEv);
			assert.strictEqual(
				hoverEv.defaultPrevented,
				false,
				"Hover shield must ignore pointer events targeting .shinku-thumb-bookmark-btn"
			);

			// strip-tracking-params must NOT strip si=/pp= from non-YouTube external links
			assert.strictEqual(
				dom.window.document.getElementById("ext-link").getAttribute("href"),
				"https://example.com/page?si=keepme&pp=keepme",
				"strip-tracking-params must preserve si=/pp= on non-YouTube links"
			);
			assert.strictEqual(
				dom.window.document.getElementById("yt-link").getAttribute("href"),
				"https://www.youtube.com/watch?v=track123456",
				"strip-tracking-params must strip si=/pp= on YouTube links"
			);

			// clean-clickbait-titles preserves child elements and acronyms (NASA, CPU)
			const childBadge = dom.window.document.getElementById("child-badge");
			assert.ok(childBadge, "clean-clickbait-titles must preserve child elements");
			assert.strictEqual(childBadge.textContent, "4K");
			const cleanedText = dom.window.document.querySelector("#video-title span").textContent;
			assert.ok(cleanedText.includes("NASA"), `NASA acronym must be preserved, got: ${cleanedText}`);
			assert.ok(cleanedText.includes("CPU"), `CPU acronym must be preserved, got: ${cleanedText}`);
			assert.ok(cleanedText.includes("Amazing!"), `Clickbait caps/bangs cleaned, got: ${cleanedText}`);
		} finally {
			dom.window.close();
		}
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

async function testYtChannelFilterProofingAndSubscriptionSync() {
	// 1. Per-channel filter-proofing & hot-reload restore in yt_content.js
	{
		const html = `<!DOCTYPE html><html><body>
			<ytd-rich-item-renderer id="card-a-live">
				<ytd-channel-name><a href="/@ChannelAlpha">Channel Alpha</a></ytd-channel-name>
				<div overlay-style="LIVE"></div>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="card-a-streamed">
				<ytd-channel-name><a href="/@ChannelAlpha">Channel Alpha</a></ytd-channel-name>
				<div id="metadata-line"><span>10K views</span><span>Streamed 2 days ago</span></div>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="card-a-shorts">
				<ytd-channel-name><a href="/@ChannelAlpha">Channel Alpha</a></ytd-channel-name>
				<a href="/shorts/abc123">Short</a>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="card-b-shorts">
				<a id="avatar-link" href="/channel/UC1234567890abcdef" title="Channel Beta"></a>
				<a href="/shorts/def456">Short</a>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="card-c-live">
				<ytd-channel-name><a href="/@ChannelGamma">Channel Gamma</a></ytd-channel-name>
				<div overlay-style="LIVE"></div>
			</ytd-rich-item-renderer>
		</body></html>`;
		const dom = new JSDOM(html, {
			url: "https://www.youtube.com/feed/subscriptions",
			runScripts: "outside-only",
		});
		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_content.js");

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["frame-removal-settings"]["frame-removal"] = true;
			settings["frame-removal-settings"]["live-removal"] = true;
			settings["frame-removal-settings"]["streamed-removal"] = true;
			settings["frame-removal-settings"]["shorts-removal"] = true;

			const rules = {
				"@channelalpha": {
					key: "@channelalpha",
					handle: "@channelalpha",
					name: "Channel Alpha",
					exemptFilters: ["live", "streamed"],
				},
				UC1234567890abcdef: {
					key: "UC1234567890abcdef",
					channelId: "UC1234567890abcdef",
					name: "Channel Beta",
					exemptFilters: ["all"],
				},
			};

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__channelFilterRules", data: rules },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			const cardALive = dom.window.document.getElementById("card-a-live");
			const cardAStreamed = dom.window.document.getElementById("card-a-streamed");
			const cardAShorts = dom.window.document.getElementById("card-a-shorts");
			const cardBShorts = dom.window.document.getElementById("card-b-shorts");
			const cardCLive = dom.window.document.getElementById("card-c-live");

			assert.strictEqual(cardALive.hasAttribute("data-shinku-hidden"), false, "Alpha live should be filter-proofed");
			assert.strictEqual(cardAStreamed.hasAttribute("data-shinku-hidden"), false, "Alpha streamed should be filter-proofed");
			assert.strictEqual(cardAShorts.getAttribute("data-shinku-hidden"), "shorts", "Alpha shorts should still be hidden");
			assert.strictEqual(cardBShorts.hasAttribute("data-shinku-hidden"), false, "Beta (all) shorts should be filter-proofed");
			assert.strictEqual(cardCLive.getAttribute("data-shinku-hidden"), "live", "Gamma live should be hidden");

			// Hot-reload rules: add Gamma, remove Alpha
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__updateChannelFilterRules",
						data: {
							"@channelgamma": {
								key: "@channelgamma",
								handle: "@channelgamma",
								name: "Channel Gamma",
								exemptFilters: ["live"],
							},
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			assert.strictEqual(cardCLive.hasAttribute("data-shinku-hidden"), false, "Gamma live should be restored on rule add");
			assert.strictEqual(cardALive.getAttribute("data-shinku-hidden"), "live", "Alpha live should be hidden on rule remove");
		} finally {
			dom.window.close();
		}
	}

	// 2. Subscription scraping via /feed/channels in yt_content.js
	{
		const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
			url: "https://www.youtube.com/",
			runScripts: "outside-only",
		});
		try {
			const fakeInitialData = {
				contents: {
					items: [
						{
							channelRenderer: {
								channelId: "UC999888777666555",
								title: { simpleText: "Tech Streamer" },
								navigationEndpoint: {
									browseEndpoint: { canonicalBaseUrl: "/@TechStreamer" },
								},
								thumbnail: {
									thumbnails: [{ url: "//yt3.ggpht.com/avatar1.jpg" }],
								},
							},
						},
					],
				},
			};
			dom.window.fetch = async (url) => {
				if (String(url).includes("/feed/channels")) {
					return {
						ok: true,
						text: async () =>
							`<script>var ytInitialData = ${JSON.stringify(fakeInitialData)};</script>`,
					};
				}
				return { ok: false, text: async () => "" };
			};

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_content.js");

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__scrapeSubscriptions", data: { syncRequestId: "sync_1" } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			await new Promise((r) => setTimeout(r, 30));
			const reply = posted.find((m) => m && m.type === "SHINKU__subscriptionsScraped");
			assert.ok(reply, "Expected SHINKU__subscriptionsScraped reply");
			assert.strictEqual(reply.data.syncRequestId, "sync_1");
			assert.strictEqual(reply.data.success, true);
			assert.strictEqual(reply.data.channels.length, 1);
			assert.strictEqual(reply.data.channels[0].channelId, "UC999888777666555");
			assert.strictEqual(reply.data.channels[0].handle, "@techstreamer");
			assert.strictEqual(reply.data.channels[0].name, "Tech Streamer");
			assert.strictEqual(reply.data.channels[0].avatar, "https://yt3.ggpht.com/avatar1.jpg");
		} finally {
			dom.window.close();
		}
	}

	// 3. Service sanitization & popup-only enforcement
	{
		const svc = await import("../../background/yt_tools_service.js");
		const tabRes = await svc.handleSyncYouTubeSubscriptions({ tab: { id: 99 } });
		assert.strictEqual(tabRes.success, false, "Tab caller must be rejected from syncing subscriptions");

		const sanitizedSubs = svc.sanitizeSubscribedChannels([
			{
				channelId: "UC111222333444555",
				handle: "@GoodChannel",
				name: "Good Channel",
				avatar: "https://yt3.ggpht.com/ok.jpg",
			},
			{
				channelId: "UC555444333222111",
				handle: "@EvilAvatar",
				name: "Evil Avatar",
				avatar: "https://evil.example/xss.png",
			},
			{ key: "__proto__", channelId: "__proto__", name: "" },
		]);
		assert.strictEqual(sanitizedSubs.length, 2);
		assert.strictEqual(sanitizedSubs[0].avatar, "https://yt3.ggpht.com/ok.jpg");
		assert.strictEqual(sanitizedSubs[1].avatar, "", "Untrusted avatar host must be stripped");

		const sanitizedRules = svc.sanitizeChannelFilterRules({
			"@good": {
				key: "@good",
				handle: "@good",
				name: "Good",
				exemptFilters: ["live", "invalid-cat", "streamed"],
			},
			__proto__: { exemptFilters: ["all"] },
		});
		assert.deepStrictEqual(Object.keys(sanitizedRules), ["@good"]);
		assert.deepStrictEqual(sanitizedRules["@good"].exemptFilters, ["live", "streamed"]);
	}

	// 4. Popup Channels tab UI (manual add + per-channel filter chips + XSS safety)
	{
		const popupHtml = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
		const dom = new JSDOM(popupHtml, { url: "chrome-extension://test/popup.html" });
		const prevDoc = globalThis.document;
		const prevWin = globalThis.window;
		const prevChrome = globalThis.chrome;
		const prevDefaults = globalThis.SHINKU_YT_DEFAULTS;
		const prevSchema = globalThis.SHINKU_YT_UI_SCHEMA;
		const prevCats = globalThis.SHINKU_YT_CHANNEL_FILTER_CATEGORIES;
		try {
			globalThis.document = dom.window.document;
			globalThis.window = dom.window;
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuSubscribedChannels: {
					syncedAt: Date.now(),
					channels: [
						{
							key: "UCabc1234567890",
							channelId: "UCabc1234567890",
							handle: "@streamerx",
							name: "<img src=x onerror=alert(1)> Streamer X",
							avatar: "",
						},
					],
				},
			});
			globalThis.chrome = mock.chrome;

			const defaultsSrc = fs.readFileSync(path.join(ROOT, "yt-tools/yt_defaults.js"), "utf8");
			new Function(defaultsSrc)();

			const { createYouTubeToolsManager } = await import("../../popup/popup_youtube.js");
			const manager = createYouTubeToolsManager({});
			await manager.initialize();

			manager.switchSubview("channels", { persist: false });
			assert.strictEqual(
				dom.window.document.getElementById("yt-tools-channels-panel").style.display,
				"flex",
				"Channels panel should be visible"
			);

			const channelNameEl = dom.window.document.querySelector(".yt-channel-name");
			assert.ok(channelNameEl, "Synced subscription should render");
			assert.strictEqual(
				channelNameEl.querySelector("img"),
				null,
				"Channel name must render as textContent (XSS-safe)"
			);

			// Manual add @myfav
			const manualInput = dom.window.document.getElementById("yt-channel-manual-input");
			const manualBtn = dom.window.document.getElementById("yt-channel-manual-add-btn");
			manualInput.value = "@MyFav";
			manualBtn.click();
			await new Promise((r) => setTimeout(r, 20));

			assert.ok(
				mock.localData.shinkuChannelFilterRules?.["@myfav"],
				"Manual add should persist @myfav rule"
			);
			assert.deepStrictEqual(
				mock.localData.shinkuChannelFilterRules["@myfav"].exemptFilters,
				["all"]
			);

			// Click Live chip (switches from All -> ["live"]), then Streamed -> ["live", "streamed"]
			const chips = Array.from(dom.window.document.querySelectorAll(".yt-channel-chip"));
			const liveChip = chips.find((c) => c.textContent === "Live");
			assert.ok(liveChip, "Live chip should render on protected channel");
			liveChip.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.deepStrictEqual(
				mock.localData.shinkuChannelFilterRules["@myfav"].exemptFilters,
				["live"]
			);

			const chipsAfter = Array.from(dom.window.document.querySelectorAll(".yt-channel-chip"));
			const streamedChip = chipsAfter.find((c) => c.textContent === "Streamed");
			streamedChip.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.deepStrictEqual(
				mock.localData.shinkuChannelFilterRules["@myfav"].exemptFilters,
				["live", "streamed"]
			);

			// Verify undefined response from background surfaces explicit diagnostic
			const statuses = [];
			mock.chrome.runtime.sendMessage = async () => undefined;
			const manager2 = createYouTubeToolsManager({
				showStatus: (msg, isErr) => statuses.push({ msg, isErr }),
			});
			await manager2.initialize();
			const syncBtn = dom.window.document.getElementById("yt-sync-subs-btn");
			syncBtn.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.ok(
				statuses.some((s) => s.isErr && /no response from background/i.test(s.msg)),
				`Expected explicit no-response diagnostic, got: ${JSON.stringify(statuses)}`
			);
		} finally {
			globalThis.document = prevDoc;
			globalThis.window = prevWin;
			globalThis.chrome = prevChrome;
			globalThis.SHINKU_YT_DEFAULTS = prevDefaults;
			globalThis.SHINKU_YT_UI_SCHEMA = prevSchema;
			globalThis.SHINKU_YT_CHANNEL_FILTER_CATEGORIES = prevCats;
			dom.window.close();
		}
	}

	// 5. Direct service-worker fallback & stage-specific error reporting
	{
		const svc = await import("../../background/yt_tools_service.js");
		const prevChrome = globalThis.chrome;
		const prevFetch = globalThis.fetch;
		try {
			const mock = createChromeMock({ shinkuYtToolsEnabled: true });
			mock.chrome.tabs = {
				async query() {
					return []; // No open YouTube tabs
				},
				async sendMessage() {
					throw new Error("should not be called");
				},
			};
			globalThis.chrome = mock.chrome;

			// Direct fetch succeeds with gridChannelRenderer + decoy earlier ytInitialData mention
			const fakeGridData = {
				contents: {
					items: [
						{
							gridChannelRenderer: {
								channelId: "UC777666555444333",
								title: { simpleText: "Direct Fallback Creator" },
								navigationEndpoint: {
									browseEndpoint: { canonicalBaseUrl: "/@DirectFallback" },
								},
								thumbnail: {
									thumbnails: [{ url: "https://yt3.ggpht.com/direct.jpg" }],
								},
							},
						},
					],
				},
			};
			globalThis.fetch = async () => ({
				ok: true,
				status: 200,
				text: async () =>
					`<script>/* var ytInitialData = not_json */</script><script>var ytInitialData = ${JSON.stringify(fakeGridData)};</script>`,
			});

			const directRes = await svc.handleSyncYouTubeSubscriptions(null);
			assert.strictEqual(directRes.success, true, `Direct fallback should succeed: ${JSON.stringify(directRes)}`);
			assert.strictEqual(directRes.count, 1);
			assert.strictEqual(directRes.source, "service_worker_fetch");
			assert.strictEqual(
				mock.localData.shinkuSubscribedChannels.channels[0].handle,
				"@directfallback"
			);

			// When both tab discovery and direct fetch fail, surface exact stage diagnostics
			globalThis.fetch = async () => ({
				ok: false,
				status: 403,
				text: async () => "",
			});
			const failRes = await svc.handleSyncYouTubeSubscriptions(null);
			assert.strictEqual(failRes.success, false);
			assert.ok(
				failRes.error.includes("no open YouTube tab found") && failRes.error.includes("HTTP 403"),
				`Expected stage-specific error, got: ${failRes.error}`
			);
		} finally {
			globalThis.chrome = prevChrome;
			globalThis.fetch = prevFetch;
		}
	}
}

async function testYtShadowResumeLibrary() {
	// 1. Service-level TTL pruning, 200-entry rolling cap, and popup-only clear guard
	{
		const svc = await import("../../background/yt_tools_service.js");
		const now = Date.now();
		const oldTs = now - 10 * 86400 * 1000;
		const freshMap = {
			oldVid12345: { videoId: "oldVid12345", time: 500, duration: 1200, updatedAt: oldTs },
			newVid12345: { videoId: "newVid12345", time: 600, duration: 1200, updatedAt: now - 1000 },
		};
		const pruned = svc.normalizeAndPruneShadowResumeMap(freshMap, { retentionDays: 7, now });
		assert.strictEqual(pruned.oldVid12345, undefined, "Expired entry (>7d) must be pruned");
		assert.strictEqual(pruned.newVid12345?.time, 600, "Fresh entry must be retained");

		// Rolling cap at 200 entries
		const bulk = {};
		for (let i = 0; i < 215; i++) {
			const id = `vid_${String(i).padStart(4, "0")}`;
			bulk[id] = { videoId: id, time: 100, duration: 600, updatedAt: now - (215 - i) * 1000 };
		}
		const capped = svc.normalizeAndPruneShadowResumeMap(bulk, { retentionDays: 7, maxEntries: 200, now });
		assert.strictEqual(Object.keys(capped).length, 200, "Shadow resume map must cap at 200 entries");
		assert.strictEqual(capped.vid_0000, undefined, "Oldest entry should be evicted");
		assert.ok(capped.vid_0214, "Newest entry should be kept");

		// Popup-only clear guard
		const prevChrome = globalThis.chrome;
		try {
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuShadowResume: { abcdef12345: { videoId: "abcdef12345", time: 200, duration: 1000, updatedAt: now } },
			});
			globalThis.chrome = mock.chrome;

			const tabClearRes = await svc.handleShadowResumeMutation(
				{ op: "clear" },
				{ tab: { id: 1, url: "https://www.youtube.com/watch?v=abcdef12345" } }
			);
			assert.strictEqual(tabClearRes.success, false, "Tab caller must not clear shadow resume history");

			const popupClearRes = await svc.handleShadowResumeMutation({ op: "clear" }, null);
			assert.strictEqual(popupClearRes.success, true);
			assert.deepStrictEqual(mock.localData.shinkuShadowResume, {});
		} finally {
			globalThis.chrome = prevChrome;
		}
	}

	// 2. Auto-resume, no-clobber before resume check, ad skip, finish delete, never touches shinkuLibrary
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=shadowVid01", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 2;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 3600, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["shadow-resume-settings"]["shadow-resume-master"] = true;
			settings["shadow-resume-settings"]["shadow-resume-mode"] = "auto";
			settings["shadow-resume-settings"]["shadow-resume-min-duration"] = 60;

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			// Pause before shadow resume data arrives must NOT overwrite saved 40:00
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Must not write shadow progress before shadow data is loaded & checked"
			);

			// Deliver saved 40:00 (2400s) -> auto-resume seeks to 2400s
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							shadowVid01: { videoId: "shadowVid01", time: 2400, duration: 3600, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(currentTime, 2400, "Auto-resume should seek to saved 2400s");

			// Advance to 2500s and pause -> saves shadow entry, never touches shinkuLibrary
			currentTime = 2500;
			video.dispatchEvent(new dom.window.Event("pause"));
			const saveMsg = posted.find((m) => m?.type === "SHINKU__saveShadowResume" && !m.data?.remove);
			assert.ok(saveMsg, "Pause should persist shadow progress");
			assert.strictEqual(saveMsg.data.time, 2500);
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveToLibrary"),
				false,
				"Shadow resume must NEVER write to main shinkuLibrary"
			);

			// Ad playing must skip recording
			const playerEl = dom.window.document.getElementById("movie_player");
			playerEl.classList.add("ad-showing");
			currentTime = 2600;
			posted.length = 0;
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(posted.length, 0, "Ad playback must not record shadow progress");
			playerEl.classList.remove("ad-showing");

			// Reaching end (within default last 20s) with default 3-day completed retention moves entry to Completed
			currentTime = 3585;
			video.dispatchEvent(new dom.window.Event("pause"));
			const completeMsg = posted.find(
				(m) => m?.type === "SHINKU__saveShadowResume" && m.data?.completed === true
			);
			assert.ok(completeMsg, "Finishing video should mark its shadow resume entry as completed");
			assert.strictEqual(completeMsg.data.videoId, "shadowVid01");
			assert.strictEqual(completeMsg.data.time, 3585);
		} finally {
			dom.window.close();
		}
	}

	// 3. Prompt toast mode & explicit ?t= respect
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=promptVid01", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 1;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1800, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["shadow-resume-settings"]["shadow-resume-mode"] = "prompt";

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							promptVid01: { videoId: "promptVid01", time: 615, duration: 1800, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			const toast = dom.window.document.getElementById("shinku-shadow-resume-toast");
			assert.ok(toast, "Prompt mode should render resume toast");
			assert.ok(toast.textContent.includes("10:15"), `Expected 10:15 in toast, got: ${toast.textContent}`);
			assert.strictEqual(currentTime, 1, "Prompt mode must not auto-seek before user clicks Resume");

			// Playing past 15s while toast is still open must NOT dismiss toast or overwrite saved timestamp
			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};
			currentTime = 25;
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.ok(
				dom.window.document.getElementById("shinku-shadow-resume-toast"),
				"Prompt toast must stay open when playback crosses 15s before user responds"
			);
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Must pause shadow writes while prompt toast is still open"
			);

			const resumeBtn = Array.from(toast.querySelectorAll("button")).find((b) => b.textContent === "Resume");
			resumeBtn.click();
			assert.strictEqual(currentTime, 615, "Clicking Resume must seek to 615s");
			assert.strictEqual(dom.window.document.getElementById("shinku-shadow-resume-toast"), null);

			// Once toast closes, subsequent pause writes resume normally
			currentTime = 630;
			video.dispatchEvent(new dom.window.Event("pause"));
			const postResumeSave = posted.find((m) => m?.type === "SHINKU__saveShadowResume");
			assert.ok(postResumeSave, "Shadow writes should resume after user clicks Resume");
			assert.strictEqual(postResumeSave.data.time, 630);
		} finally {
			dom.window.close();
		}
	}

	// 4. Explicit ?t= URL parameter must NOT be overridden
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=explicitVid1&t=120s", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 0;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1800, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							explicitVid1: { videoId: "explicitVid1", time: 900, duration: 1800, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(currentTime, 0, "Explicit ?t= URL param must prevent shadow auto-resume");
		} finally {
			dom.window.close();
		}
	}

	// 5. Popup Shadow Resume Settings UI counts + Clear Completed & Clear Shadow History buttons
	{
		const popupHtml = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
		const dom = new JSDOM(popupHtml, { url: "chrome-extension://test/popup.html" });
		const prevDoc = globalThis.document;
		const prevWin = globalThis.window;
		const prevChrome = globalThis.chrome;
		const prevDefaults = globalThis.SHINKU_YT_DEFAULTS;
		const prevSchema = globalThis.SHINKU_YT_UI_SCHEMA;
		try {
			globalThis.document = dom.window.document;
			globalThis.window = dom.window;
			const now = Date.now();
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuShadowResume: {
					vidA: { videoId: "vidA", time: 100, duration: 500, updatedAt: now },
					vidB: { videoId: "vidB", time: 200, duration: 500, updatedAt: now },
					vidDone: {
						videoId: "vidDone",
						time: 490,
						duration: 500,
						updatedAt: now,
						completed: true,
						completedAt: now,
					},
				},
			});
			let clearedCompleted = false;
			let clearedAll = false;
			mock.chrome.runtime.sendMessage = async (msg) => {
				if (msg?.action === "shinku_yt_shadow_resume_mutate" && msg.op === "clear_completed") {
					clearedCompleted = true;
					delete mock.localData.shinkuShadowResume.vidDone;
					return { success: true, count: 2, activeCount: 2, completedCount: 0 };
				}
				if (msg?.action === "shinku_yt_shadow_resume_mutate" && msg.op === "clear") {
					clearedAll = true;
					mock.localData.shinkuShadowResume = {};
					return { success: true, count: 0, activeCount: 0, completedCount: 0 };
				}
				return { success: true };
			};
			globalThis.chrome = mock.chrome;

			const defaultsSrc = fs.readFileSync(path.join(ROOT, "yt-tools/yt_defaults.js"), "utf8");
			new Function(defaultsSrc)();

			const { createYouTubeToolsManager } = await import("../../popup/popup_youtube.js");
			const manager = createYouTubeToolsManager({});
			await manager.initialize();

			const countEl = dom.window.document.getElementById("yt-shadow-resume-count");
			const clearCompletedBtn = dom.window.document.getElementById("yt-shadow-resume-clear-completed-btn");
			const clearBtn = dom.window.document.getElementById("yt-shadow-resume-clear-btn");
			assert.ok(countEl && clearCompletedBtn && clearBtn, "Shadow Resume count & clear buttons should render");
			assert.strictEqual(countEl.textContent, "In-progress: 2 · Completed: 1");
			assert.strictEqual(clearCompletedBtn.disabled, false);
			assert.strictEqual(clearBtn.disabled, false);

			clearCompletedBtn.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.strictEqual(clearedCompleted, true);
			assert.strictEqual(countEl.textContent, "In-progress: 2 · Completed: 0");
			assert.strictEqual(clearCompletedBtn.disabled, true);
			assert.strictEqual(clearBtn.disabled, false);

			clearBtn.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.strictEqual(clearedAll, true);
			assert.strictEqual(countEl.textContent, "In-progress: 0 · Completed: 0");
			assert.strictEqual(clearCompletedBtn.disabled, true);
			assert.strictEqual(clearBtn.disabled, true);
		} finally {
			globalThis.document = prevDoc;
			globalThis.window = prevWin;
			globalThis.chrome = prevChrome;
			globalThis.SHINKU_YT_DEFAULTS = prevDefaults;
			globalThis.SHINKU_YT_UI_SCHEMA = prevSchema;
			dom.window.close();
		}
	}

	// 6. Pre-roll ad defers applyShadowResume until real video starts (even without loadedmetadata)
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player" class="ad-showing"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=adResume001", runScripts: "outside-only" }
		);
		try {
			const playerEl = dom.window.document.getElementById("movie_player");
			const video = dom.window.document.querySelector("video");
			let currentTime = 0;
			let duration = 30;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => duration, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });
			dom.window.requestAnimationFrame = () => 1;

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["shadow-resume-settings"]["shadow-resume-master"] = true;
			settings["shadow-resume-settings"]["shadow-resume-mode"] = "auto";

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							adResume001: { videoId: "adResume001", time: 420, duration: 1800, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			assert.strictEqual(currentTime, 0, "Pre-roll ad must not be sought");

			// Even pausing during the ad must not write shadow progress
			currentTime = 20;
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Pre-roll ad must not record shadow progress"
			);

			// Real video starts (no loadedmetadata re-fired; ad-showing removed)
			currentTime = 0;
			duration = 1800;
			playerEl.classList.remove("ad-showing");
			await new Promise((r) => setTimeout(r, 15));
			assert.strictEqual(currentTime, 420, "Shadow resume should apply once pre-roll ad finishes");

			// Subsequent pause now records progress (proving shadowResumeCheckedForId was set for real video)
			currentTime = 450;
			video.dispatchEvent(new dom.window.Event("pause"));
			const saved = posted.find((m) => m?.type === "SHINKU__saveShadowResume");
			assert.ok(saved, "Progress should record after pre-roll ad finishes and video resumes");
			assert.strictEqual(saved.data.time, 450);
		} finally {
			dom.window.close();
		}
	}

	// 7. SPA navigation (Video A -> Video B) flushes A and blocks A's stale currentTime from bleeding into B
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=spaVidA0001", runScripts: "outside-only" }
		);
		try {
			const playerEl = dom.window.document.getElementById("movie_player");
			const video = dom.window.document.querySelector("video");
			let currentTime = 1200;
			let duration = 1800;
			let playerVideoId = "spaVidA0001";
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => duration, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });
			playerEl.getVideoData = () => (playerVideoId ? { video_id: playerVideoId } : {});
			dom.window.requestAnimationFrame = () => 1;

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["shadow-resume-settings"]["shadow-resume-master"] = true;
			settings["shadow-resume-settings"]["shadow-resume-mode"] = "auto";

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							spaVidB0002: { videoId: "spaVidB0002", time: 500, duration: 1500, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			// SPA navigate A -> B while video.currentTime is STILL Video A's 1200s
			dom.window.history.pushState({}, "", "https://www.youtube.com/watch?v=spaVidB0002");
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__NEW_YOUTUBE_URL", videoId: "spaVidB0002" },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			// Must flush Video A at 1200s
			const flushA = posted.find(
				(m) => m?.type === "SHINKU__saveShadowResume" && m.data?.videoId === "spaVidA0001"
			);
			assert.ok(flushA, "SPA navigation must flush Video A before switching pageID");
			assert.strictEqual(flushA.data.time, 1200);

			// Even if player.getVideoData() returns empty or flips to B before currentTime resets,
			// Video A's stale 1200s must NOT bleed into Video B's check or first save
			posted.length = 0;
			playerVideoId = "";
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__updatingShadowResume",
						data: {
							spaVidB0002: { videoId: "spaVidB0002", time: 500, duration: 1500, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Empty player video_id during SPA transition must not save stale time under Video B"
			);

			// Flip playerVideoId to B while currentTime is STILL Video A's stale 1200s,
			// and let initWatchPage retry bind the video element and invoke applyShadowResume()
			playerVideoId = "spaVidB0002";
			await new Promise((r) => setTimeout(r, 290));
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Video A stale currentTime (1200s) must not save under Video B before reset"
			);

			// Once Video B actually loads (currentTime resets to 0 and loadedmetadata fires), Video B resumes to 500s
			currentTime = 0;
			duration = 1500;
			video.dispatchEvent(new dom.window.Event("loadedmetadata"));
			assert.strictEqual(currentTime, 500, "Video B should resume to its own saved 500s after reset");

			currentTime = 520;
			video.dispatchEvent(new dom.window.Event("pause"));
			const saveB = posted.find(
				(m) => m?.type === "SHINKU__saveShadowResume" && m.data?.videoId === "spaVidB0002"
			);
			assert.ok(saveB, "Video B should record its own progress after resume");
			assert.strictEqual(saveB.data.time, 520);
		} finally {
			dom.window.close();
		}
	}

	// 8. Custom completion % and remaining-seconds thresholds (including remainingSec = 0)
	{
		const setupCustomThresholdDom = (videoId, durationSec) => {
			const dom = new JSDOM(
				`<!DOCTYPE html><html><body>
					<div id="movie_player"><video class="html5-main-video"></video></div>
				</body></html>`,
				{ url: `https://www.youtube.com/watch?v=${videoId}`, runScripts: "outside-only" }
			);
			const video = dom.window.document.querySelector("video");
			let currentTime = 0;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => durationSec, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			return {
				dom,
				video,
				posted,
				getCurrentTime: () => currentTime,
				setCurrentTime: (v) => {
					currentTime = v;
				},
			};
		};

		// 8a. Custom completion percent (80%) triggers completion before default 95%
		{
			const ctx = setupCustomThresholdDom("pctVid00001", 1000);
			try {
				const settings = JSON.parse(JSON.stringify(ctx.dom.window.SHINKU_YT_DEFAULTS));
				settings["shadow-resume-settings"]["shadow-resume-complete-percent"] = 80;
				settings["shadow-resume-settings"]["shadow-resume-complete-remaining-sec"] = 10;
				settings["shadow-resume-settings"]["shadow-resume-completed-retention-days"] = 3;

				ctx.dom.window.dispatchEvent(
					new ctx.dom.window.MessageEvent("message", {
						data: { type: "SHINKU__userSetting", data: settings },
						source: ctx.dom.window,
						origin: ctx.dom.window.location.origin,
					})
				);
				ctx.dom.window.dispatchEvent(
					new ctx.dom.window.MessageEvent("message", {
						data: { type: "SHINKU__shadowResume", data: {} },
						source: ctx.dom.window,
						origin: ctx.dom.window.location.origin,
					})
				);

				// Record active progress at 750s (75% < 80%)
				ctx.setCurrentTime(750);
				ctx.video.dispatchEvent(new ctx.dom.window.Event("pause"));
				const activeSave = ctx.posted.find(
					(m) => m?.type === "SHINKU__saveShadowResume" && !m.data?.completed && !m.data?.remove
				);
				assert.ok(activeSave, "75% should stay active under 80% completion threshold");

				// Cross 80% at 810s (190s remaining > 10s, but 81% >= 80%)
				ctx.posted.length = 0;
				ctx.setCurrentTime(810);
				ctx.video.dispatchEvent(new ctx.dom.window.Event("pause"));
				const completeSave = ctx.posted.find(
					(m) => m?.type === "SHINKU__saveShadowResume" && m.data?.completed === true
				);
				assert.ok(completeSave, "81% must trigger completion under custom 80% threshold");
			} finally {
				ctx.dom.window.close();
			}
		}

		// 8b. Custom remaining seconds (120s) triggers completion; remainingSec = 0 disables remaining check
		{
			const ctx = setupCustomThresholdDom("remVid00001", 1000);
			try {
				const settings = JSON.parse(JSON.stringify(ctx.dom.window.SHINKU_YT_DEFAULTS));
				settings["shadow-resume-settings"]["shadow-resume-complete-percent"] = 99;
				settings["shadow-resume-settings"]["shadow-resume-complete-remaining-sec"] = 120;
				settings["shadow-resume-settings"]["shadow-resume-completed-retention-days"] = 3;

				ctx.dom.window.dispatchEvent(
					new ctx.dom.window.MessageEvent("message", {
						data: { type: "SHINKU__userSetting", data: settings },
						source: ctx.dom.window,
						origin: ctx.dom.window.location.origin,
					})
				);
				ctx.dom.window.dispatchEvent(
					new ctx.dom.window.MessageEvent("message", {
						data: { type: "SHINKU__shadowResume", data: {} },
						source: ctx.dom.window,
						origin: ctx.dom.window.location.origin,
					})
				);

				ctx.setCurrentTime(500);
				ctx.video.dispatchEvent(new ctx.dom.window.Event("pause"));
				ctx.posted.length = 0;

				// 890s = 89% (< 99%), 110s remaining (<= 120s) -> completes!
				ctx.setCurrentTime(890);
				ctx.video.dispatchEvent(new ctx.dom.window.Event("pause"));
				const completeSave = ctx.posted.find(
					(m) => m?.type === "SHINKU__saveShadowResume" && m.data?.completed === true
				);
				assert.ok(completeSave, "110s remaining must trigger completion under 120s threshold");
			} finally {
				ctx.dom.window.close();
			}
		}

		// 8c. remainingSec = 0 disables remaining-seconds check (only percent applies)
		{
			const ctx = setupCustomThresholdDom("remZero0001", 100);
			try {
				const settings = JSON.parse(JSON.stringify(ctx.dom.window.SHINKU_YT_DEFAULTS));
				settings["shadow-resume-settings"]["shadow-resume-complete-percent"] = 95;
				settings["shadow-resume-settings"]["shadow-resume-complete-remaining-sec"] = 0;
				settings["shadow-resume-settings"]["shadow-resume-completed-retention-days"] = 3;

				ctx.dom.window.dispatchEvent(
					new ctx.dom.window.MessageEvent("message", {
						data: { type: "SHINKU__userSetting", data: settings },
						source: ctx.dom.window,
						origin: ctx.dom.window.location.origin,
					})
				);
				ctx.dom.window.dispatchEvent(
					new ctx.dom.window.MessageEvent("message", {
						data: { type: "SHINKU__shadowResume", data: {} },
						source: ctx.dom.window,
						origin: ctx.dom.window.location.origin,
					})
				);

				// 90s on 100s video = 10s remaining, 90% < 95% -> must stay active when remainingSec = 0
				ctx.setCurrentTime(90);
				ctx.video.dispatchEvent(new ctx.dom.window.Event("pause"));
				const activeSave = ctx.posted.find(
					(m) => m?.type === "SHINKU__saveShadowResume" && !m.data?.completed && !m.data?.remove
				);
				assert.ok(activeSave, "remainingSec=0 must disable remaining-seconds completion check");
			} finally {
				ctx.dom.window.close();
			}
		}
	}

	// 9. Completed bucket 3-day TTL pruning, separate rolling cap, op: "complete", op: "clear_completed", and 0-day delete
	{
		const svc = await import("../../background/yt_tools_service.js");
		const now = Date.now();
		const mixedMap = {
			activeFresh: { videoId: "activeFresh", time: 300, duration: 1000, updatedAt: now - 5 * 86400 * 1000 },
			doneFresh: {
				videoId: "doneFresh",
				time: 980,
				duration: 1000,
				updatedAt: now - 2 * 86400 * 1000,
				completed: true,
				completedAt: now - 2 * 86400 * 1000,
			},
			doneExpired: {
				videoId: "doneExpired",
				time: 990,
				duration: 1000,
				updatedAt: now - 4 * 86400 * 1000,
				completed: true,
				completedAt: now - 4 * 86400 * 1000,
			},
		};
		const pruned = svc.normalizeAndPruneShadowResumeMap(mixedMap, {
			retentionDays: 7,
			completedRetentionDays: 3,
			now,
		});
		assert.ok(pruned.activeFresh, "5-day-old active entry must survive 7-day active TTL");
		assert.ok(pruned.doneFresh && pruned.doneFresh.completed === true, "2-day-old completed entry must survive 3-day TTL");
		assert.strictEqual(pruned.doneExpired, undefined, "4-day-old completed entry must be pruned under 3-day TTL");

		// completedRetentionDays = 0 prunes all completed entries immediately while keeping active entries
		const zeroPruned = svc.normalizeAndPruneShadowResumeMap(mixedMap, {
			retentionDays: 7,
			completedRetentionDays: 0,
			now,
		});
		assert.ok(zeroPruned.activeFresh, "Active entry must remain when completedRetentionDays = 0");
		assert.strictEqual(zeroPruned.doneFresh, undefined, "Completed entry must be pruned when completedRetentionDays = 0");

		// Separate rolling cap for completed entries
		const bulkCompleted = {};
		for (let i = 0; i < 210; i++) {
			const id = `done_${String(i).padStart(4, "0")}`;
			bulkCompleted[id] = {
				videoId: id,
				time: 990,
				duration: 1000,
				updatedAt: now - (210 - i) * 1000,
				completed: true,
				completedAt: now - (210 - i) * 1000,
			};
		}
		bulkCompleted.activeKeep = { videoId: "activeKeep", time: 120, duration: 1000, updatedAt: now };
		const capped = svc.normalizeAndPruneShadowResumeMap(bulkCompleted, {
			retentionDays: 7,
			completedRetentionDays: 3,
			maxEntries: 200,
			maxCompletedEntries: 200,
			now,
		});
		assert.ok(capped.activeKeep, "Active entry must not be evicted by completed bucket cap");
		assert.strictEqual(capped.done_0000, undefined, "Oldest completed entry should be evicted at 200 cap");
		assert.ok(capped.done_0209, "Newest completed entry should be retained");
		assert.strictEqual(Object.keys(capped).length, 201, "200 completed + 1 active = 201 entries");

		// Service mutations: complete, re-activate via save, clear_completed guard & behavior, 0-day immediate delete
		const prevChrome = globalThis.chrome;
		try {
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuExtensionSettings: {
					"shadow-resume-settings": {
						"shadow-resume-retention-days": 7,
						"shadow-resume-completed-retention-days": 3,
					},
				},
				shinkuShadowResume: {
					vidActive1: { videoId: "vidActive1", time: 400, duration: 1000, updatedAt: now },
					vidToDone1: { videoId: "vidToDone1", time: 800, duration: 1000, updatedAt: now },
				},
			});
			globalThis.chrome = mock.chrome;
			const ytSender = { tab: { id: 7, url: "https://www.youtube.com/watch?v=vidToDone1" } };

			// Complete from YouTube tab
			const compRes = await svc.handleShadowResumeMutation(
				{ op: "complete", videoId: "vidToDone1", time: 970, duration: 1000 },
				ytSender
			);
			assert.strictEqual(compRes.success, true);
			assert.strictEqual(compRes.completed, true);
			assert.strictEqual(compRes.activeCount, 1);
			assert.strictEqual(compRes.completedCount, 1);
			assert.strictEqual(mock.localData.shinkuShadowResume.vidToDone1.completed, true);
			assert.ok(mock.localData.shinkuShadowResume.vidToDone1.completedAt > 0);

			// Tab cannot call clear_completed
			const tabClearComp = await svc.handleShadowResumeMutation({ op: "clear_completed" }, ytSender);
			assert.strictEqual(tabClearComp.success, false, "Tab caller must not clear completed bucket");

			// Re-activating via op: "save" clears completed flag
			const reactivateRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "vidToDone1", time: 45, duration: 1000 },
				ytSender
			);
			assert.strictEqual(reactivateRes.success, true);
			assert.strictEqual(reactivateRes.activeCount, 2);
			assert.strictEqual(reactivateRes.completedCount, 0);
			assert.strictEqual(mock.localData.shinkuShadowResume.vidToDone1.completed, undefined);

			// Mark completed again, then popup clear_completed removes only completed entries
			await svc.handleShadowResumeMutation(
				{ op: "complete", videoId: "vidToDone1", time: 980, duration: 1000 },
				ytSender
			);
			const popupClearComp = await svc.handleShadowResumeMutation({ op: "clear_completed" }, null);
			assert.strictEqual(popupClearComp.success, true);
			assert.strictEqual(popupClearComp.activeCount, 1);
			assert.strictEqual(popupClearComp.completedCount, 0);
			assert.ok(mock.localData.shinkuShadowResume.vidActive1, "clear_completed must keep active entries");
			assert.strictEqual(mock.localData.shinkuShadowResume.vidToDone1, undefined);

			// With completed-retention-days = 0, op: "complete" deletes immediately
			mock.localData.shinkuExtensionSettings["shadow-resume-settings"][
				"shadow-resume-completed-retention-days"
			] = 0;
			const zeroCompRes = await svc.handleShadowResumeMutation(
				{ op: "complete", videoId: "vidActive1", time: 990, duration: 1000 },
				ytSender
			);
			assert.strictEqual(zeroCompRes.success, true);
			assert.strictEqual(zeroCompRes.completed, false);
			assert.strictEqual(zeroCompRes.removed, true);
			assert.strictEqual(mock.localData.shinkuShadowResume.vidActive1, undefined);
		} finally {
			globalThis.chrome = prevChrome;
		}
	}

	// 10. Completed video never auto-resumes or shows toast, and re-activates when re-watched past 15s
	{
		for (const mode of ["auto", "prompt"]) {
			const dom = new JSDOM(
				`<!DOCTYPE html><html><body>
					<div id="movie_player"><video class="html5-main-video"></video></div>
				</body></html>`,
				{ url: "https://www.youtube.com/watch?v=rewatchVid1", runScripts: "outside-only" }
			);
			try {
				const video = dom.window.document.querySelector("video");
				let currentTime = 0;
				Object.defineProperty(video, "currentTime", {
					get: () => currentTime,
					set: (v) => {
						currentTime = v;
					},
					configurable: true,
				});
				Object.defineProperty(video, "duration", { get: () => 1000, configurable: true });
				Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

				const posted = [];
				const origPost = dom.window.postMessage.bind(dom.window);
				dom.window.postMessage = (msg, origin) => {
					posted.push(msg);
					return origPost(msg, origin);
				};

				runScriptInDom(dom, "yt-tools/yt_defaults.js");
				dom.window.requestAnimationFrame = () => 1;
				dom.window.cancelAnimationFrame = () => {};
				runScriptInDom(dom, "yt-tools/yt_content.js", {
					requestAnimationFrame: dom.window.requestAnimationFrame,
					cancelAnimationFrame: dom.window.cancelAnimationFrame,
				});

				const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
				settings["shadow-resume-settings"]["shadow-resume-mode"] = mode;

				dom.window.dispatchEvent(
					new dom.window.MessageEvent("message", {
						data: { type: "SHINKU__userSetting", data: settings },
						source: dom.window,
						origin: dom.window.location.origin,
					})
				);
				const now = Date.now();
				dom.window.dispatchEvent(
					new dom.window.MessageEvent("message", {
						data: {
							type: "SHINKU__shadowResume",
							data: {
								rewatchVid1: {
									videoId: "rewatchVid1",
									time: 970,
									duration: 1000,
									updatedAt: now,
									completed: true,
									completedAt: now,
								},
							},
						},
						source: dom.window,
						origin: dom.window.location.origin,
					})
				);

				assert.strictEqual(currentTime, 0, `Completed video must start at 0:00 in ${mode} mode`);
				assert.strictEqual(
					dom.window.document.getElementById("shinku-shadow-resume-toast"),
					null,
					`Completed video must not show resume toast in ${mode} mode`
				);

				// Below 15s stays completed (no write)
				posted.length = 0;
				currentTime = 10;
				video.dispatchEvent(new dom.window.Event("pause"));
				assert.strictEqual(
					posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
					false,
					"Re-watch below 15s must not re-activate completed video"
				);

				// Past 15s and below completion threshold re-activates to active tracking
				currentTime = 35;
				video.dispatchEvent(new dom.window.Event("pause"));
				const reactivateMsg = posted.find(
					(m) => m?.type === "SHINKU__saveShadowResume" && !m.data?.completed && !m.data?.remove
				);
				assert.ok(reactivateMsg, `Re-watch past 15s must re-activate tracking in ${mode} mode`);
				assert.strictEqual(reactivateMsg.data.time, 35);
			} finally {
				dom.window.close();
			}
		}
	}

	// 11. 0-day completed retention deletes immediately on completion in content script
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=zeroRetVid1", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 500;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1000, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["shadow-resume-settings"]["shadow-resume-completed-retention-days"] = 0;

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							zeroRetVid1: { videoId: "zeroRetVid1", time: 500, duration: 1000, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			currentTime = 985;
			video.dispatchEvent(new dom.window.Event("pause"));
			const removeMsg = posted.find((m) => m?.type === "SHINKU__saveShadowResume" && m.data?.remove === true);
			assert.ok(removeMsg, "0-day completed retention must immediately delete on completion");
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume" && m.data?.completed === true),
				false,
				"0-day completed retention must not emit completed: true"
			);
		} finally {
			dom.window.close();
		}
	}
}

async function testYtStage1AuditExpansion() {
	// 1. Channel filter-proofing: shelf containers never exempted, display-name & keyword/watched/members/posts/mixes/upcoming exemptions
	{
		const html = `<!DOCTYPE html><html><body>
			<ytd-reel-shelf-renderer id="shorts-shelf">
				<span id="title">Shorts</span>
				<ytd-channel-name><a href="/@SafeCreator">Safe Creator</a></ytd-channel-name>
			</ytd-reel-shelf-renderer>
			<ytd-rich-item-renderer id="card-name-keyword">
				<ytd-channel-name>Plain Display Name</ytd-channel-name>
				<a id="video-title">Huge Clickbait Spoiler Video</a>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="card-watched-exempt">
				<ytd-channel-name><a href="/@SafeCreator">Safe Creator</a></ytd-channel-name>
				<div id="progress" style="width: 96%;"></div>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="card-members-not-exempt">
				<ytd-channel-name><a href="/@SafeCreator">Safe Creator</a></ytd-channel-name>
				<div class="badge-style-type-members-only">Members only</div>
			</ytd-rich-item-renderer>
			<ytd-backstage-post-thread-renderer id="card-post-exempt">
				<a href="/@PostCreator">Post Creator</a>
			</ytd-backstage-post-thread-renderer>
			<ytd-rich-item-renderer id="card-lockup-mix-exempt">
				<div class="yt-lockup-metadata-view-model__avatar"><a href="/@MixCreator"></a></div>
				<a href="/watch?v=abc12345678&list=RDabc12345678">Mix</a>
			</ytd-rich-item-renderer>
		</body></html>`;
		const dom = new JSDOM(html, {
			url: "https://www.youtube.com/feed/subscriptions",
			runScripts: "outside-only",
		});
		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_content.js");

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["frame-removal-settings"]["frame-removal"] = true;
			settings["frame-removal-settings"]["shorts-removal"] = true;
			settings["frame-removal-settings"]["watched-removal"] = true;
			settings["frame-removal-settings"]["members-removal"] = true;
			settings["frame-removal-settings"]["posts-removal"] = true;
			settings["frame-removal-settings"]["mixes-removal"] = true;
			settings["frame-removal-settings"]["blocked-keywords"] = "spoiler";

			const rules = {
				"@safecreator": {
					key: "@safecreator",
					handle: "@safecreator",
					name: "Safe Creator",
					exemptFilters: ["watched", "shorts"],
				},
				"name:plain display name": {
					key: "name:plain display name",
					name: "Plain Display Name",
					exemptFilters: ["keyword"],
				},
				"@postcreator": {
					key: "@postcreator",
					handle: "@postcreator",
					name: "Post Creator",
					exemptFilters: ["posts"],
				},
				"@mixcreator": {
					key: "@mixcreator",
					handle: "@mixcreator",
					name: "Mix Creator",
					exemptFilters: ["mixes"],
				},
			};

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__channelFilterRules", data: rules },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			assert.strictEqual(
				dom.window.document.getElementById("shorts-shelf").getAttribute("data-shinku-hidden"),
				"shorts",
				"Shelf containers must never be exempted by individual channel rules"
			);
			assert.strictEqual(
				dom.window.document.getElementById("card-name-keyword").hasAttribute("data-shinku-hidden"),
				false,
				"Display-name channel rule must exempt keyword filter"
			);
			assert.strictEqual(
				dom.window.document.getElementById("card-watched-exempt").hasAttribute("data-shinku-hidden"),
				false,
				"Channel rule must exempt watched filter"
			);
			assert.strictEqual(
				dom.window.document.getElementById("card-members-not-exempt").getAttribute("data-shinku-hidden"),
				"members",
				"Non-exempt category on partially protected channel must still hide"
			);
			assert.strictEqual(
				dom.window.document.getElementById("card-post-exempt").hasAttribute("data-shinku-hidden"),
				false,
				"Channel rule must exempt community posts"
			);
			assert.strictEqual(
				dom.window.document.getElementById("card-lockup-mix-exempt").hasAttribute("data-shinku-hidden"),
				false,
				"Modern lockup avatar link must match channel rule and exempt mixes"
			);
		} finally {
			dom.window.close();
		}
	}

	// 2. Subscription scraping: InnerTube continuation pagination & DOM sidebar fallback
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<ytd-guide-section-renderer>
					<a href="/feed/subscriptions"><span id="guide-section-title">Subscriptions</span></a>
					<ytd-guide-entry-renderer>
						<a id="endpoint" href="/@SidebarSub"><yt-formatted-string class="title">Sidebar Sub</yt-formatted-string><img id="img" src="https://yt3.ggpht.com/side.jpg"></a>
					</ytd-guide-entry-renderer>
				</ytd-guide-section-renderer>
			</body></html>`,
			{ url: "https://www.youtube.com/", runScripts: "outside-only" }
		);
		try {
			const page1Data = {
				contents: {
					items: [
						{
							channelRenderer: {
								channelId: "UC111111111111111",
								title: { runs: [{ text: "Page One" }] },
								navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: "/@PageOne" } },
							},
						},
						{
							continuationItemRenderer: {
								continuationEndpoint: { continuationCommand: { token: "CONT_TOKEN_1" } },
							},
						},
					],
				},
			};
			const page2Data = {
				onResponseReceivedActions: [
					{
						appendContinuationItemsAction: {
							continuationItems: [
								{
									channelRenderer: {
										channelId: "UC222222222222222",
										title: { simpleText: "Page Two" },
										navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: "/@PageTwo" } },
									},
								},
							],
						},
					},
				],
			};

			dom.window.ytcfg = {
				get(k) {
					if (k === "INNERTUBE_API_KEY") return "TEST_KEY";
					if (k === "INNERTUBE_CONTEXT") return { client: { clientName: "WEB" } };
					return null;
				},
			};

			let failFetch = false;
			dom.window.fetch = async (url, opts) => {
				if (failFetch) throw new Error("network down");
				if (String(url).includes("/feed/channels")) {
					return {
						ok: true,
						status: 200,
						text: async () => `<script>var ytInitialData = ${JSON.stringify(page1Data)};</script>`,
					};
				}
				if (String(url).includes("/youtubei/v1/browse") && opts?.method === "POST") {
					const body = JSON.parse(opts.body);
					assert.strictEqual(body.continuation, "CONT_TOKEN_1");
					return { ok: true, status: 200, json: async () => page2Data };
				}
				return { ok: false, status: 404, text: async () => "" };
			};

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_content.js");

			// 2a. Continuation pagination
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__scrapeSubscriptions", data: { syncRequestId: "sync_cont" } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			await new Promise((r) => setTimeout(r, 30));
			const contReply = posted.find(
				(m) => m?.type === "SHINKU__subscriptionsScraped" && m.data?.syncRequestId === "sync_cont"
			);
			assert.ok(contReply, "Expected continuation scrape reply");
			assert.strictEqual(contReply.data.channels.length, 2, "Must merge page 1 + continuation page 2");
			assert.strictEqual(contReply.data.diagnostics.continuationPages, 1);

			// 2b. DOM sidebar fallback when fetch fails
			failFetch = true;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__scrapeSubscriptions", data: { syncRequestId: "sync_dom" } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			await new Promise((r) => setTimeout(r, 30));
			const domReply = posted.find(
				(m) => m?.type === "SHINKU__subscriptionsScraped" && m.data?.syncRequestId === "sync_dom"
			);
			assert.ok(domReply, "Expected DOM fallback scrape reply");
			assert.strictEqual(domReply.data.source, "dom");
			assert.strictEqual(domReply.data.channels.length, 1);
			assert.strictEqual(domReply.data.channels[0].handle, "@sidebarsub");
		} finally {
			dom.window.close();
		}
	}

	// 3. Service sanitization caps (500 rules / 2000 subs), avatar host/port/creds, and shadow resume security guards
	{
		const svc = await import("../../background/yt_tools_service.js");

		// Avatar allowlist edge cases
		const subs = svc.sanitizeSubscribedChannels([
			{ channelId: "UC000000000000001", name: "Good1", avatar: "https://yt3.googleusercontent.com/abc" },
			{ channelId: "UC000000000000002", name: "HttpBad", avatar: "http://yt3.ggpht.com/abc" },
			{ channelId: "UC000000000000003", name: "PortBad", avatar: "https://yt3.ggpht.com:8443/abc" },
			{ channelId: "UC000000000000004", name: "CredBad", avatar: "https://user:pass@yt3.ggpht.com/abc" },
			{ channelId: "UC000000000000005", name: "LongBad", avatar: `https://yt3.ggpht.com/${"a".repeat(260)}` },
		]);
		assert.strictEqual(subs[0].avatar, "https://yt3.googleusercontent.com/abc");
		assert.strictEqual(subs[1].avatar, "");
		assert.strictEqual(subs[2].avatar, "");
		assert.strictEqual(subs[3].avatar, "");
		assert.strictEqual(subs[4].avatar, "");

		// MAX_CHANNEL_RULES = 500 cap & forbidden keys
		const manyRules = { constructor: { exemptFilters: ["all"] }, prototype: { exemptFilters: ["all"] } };
		for (let i = 0; i < 520; i++) {
			manyRules[`@chan_${i}`] = { key: `@chan_${i}`, handle: `@chan_${i}`, exemptFilters: ["live"] };
		}
		const sanitizedMany = svc.sanitizeChannelFilterRules(manyRules);
		assert.strictEqual(Object.keys(sanitizedMany).length, 500, "sanitizeChannelFilterRules must cap at 500");
		assert.strictEqual(Object.prototype.hasOwnProperty.call(sanitizedMany, "constructor"), false);
		assert.strictEqual(Object.prototype.hasOwnProperty.call(sanitizedMany, "prototype"), false);

		// handleShadowResumeMutation security & validation guards
		const prevChrome = globalThis.chrome;
		try {
			const now = Date.now();
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuShadowResume: {
					delVid00001: { videoId: "delVid00001", time: 120, duration: 600, updatedAt: now },
				},
			});
			globalThis.chrome = mock.chrome;

			const evilOriginRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "abc12345678", time: 50, duration: 500 },
				{ tab: { id: 1, url: "https://evil.example/watch?v=abc12345678" } }
			);
			assert.strictEqual(evilOriginRes.success, false, "Non-YouTube tab origin must be rejected");

			const badIdRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "../bad", time: 50, duration: 500 },
				null
			);
			assert.strictEqual(badIdRes.success, false, "Invalid videoId must be rejected");

			const protoIdRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "__proto__", time: 50, duration: 500 },
				null
			);
			assert.strictEqual(protoIdRes.success, false, "Forbidden videoId must be rejected");

			const negTimeRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "abc12345678", time: -5, duration: 500 },
				null
			);
			assert.strictEqual(negTimeRes.success, false, "Negative time must be rejected");

			const zeroDurRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "abc12345678", time: 50, duration: 0 },
				null
			);
			assert.strictEqual(zeroDurRes.success, false, "Zero duration must be rejected");

			const badOpRes = await svc.handleShadowResumeMutation({ op: "nuke" }, null);
			assert.strictEqual(badOpRes.success, false, "Unsupported op must be rejected");

			const delRes = await svc.handleShadowResumeMutation({ op: "delete", videoId: "delVid00001" }, null);
			assert.strictEqual(delRes.success, true);
			assert.strictEqual(delRes.removed, true);
			assert.strictEqual(delRes.activeCount, 0);

			mock.localData.shinkuYtToolsEnabled = false;
			const disabledTabRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "abc12345678", time: 50, duration: 500 },
				{ tab: { id: 1, url: "https://www.youtube.com/watch?v=abc12345678" } }
			);
			assert.strictEqual(disabledTabRes.success, false, "Disabled tools must reject tab shadow resume writes");
		} finally {
			globalThis.chrome = prevChrome;
		}
	}

	// 4. Shadow resume yields to active shinkuLibrary bookmark, skips live streams & short videos, handles Dismiss & yt-navigate-start/pagehide
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=libYield001", runScripts: "outside-only" }
		);
		try {
			const playerEl = dom.window.document.getElementById("movie_player");
			const video = dom.window.document.querySelector("video");
			let currentTime = 0;
			let duration = 1200;
			let isLive = false;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => duration, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });
			playerEl.getVideoData = () => ({ video_id: "libYield001", isLive });

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["video-player-settings"]["force-seek-to-saved"] = true;
			settings["shadow-resume-settings"]["shadow-resume-mode"] = "auto";

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			// Library arrives first with 300s bookmark
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__Library",
						data: { libYield001: { id: "libYield001", currentTime: 300, done: false } },
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(currentTime, 300, "Library applyFastResume should seek to 300s");

			// Shadow resume arrives with 700s -> must yield to active library resume
			currentTime = 2;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							libYield001: { videoId: "libYield001", time: 700, duration: 1200, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(currentTime, 2, "Shadow resume must yield when applyFastResume already applied");

			// yt-navigate-start flushes shadow progress
			posted.length = 0;
			currentTime = 450;
			dom.window.dispatchEvent(new dom.window.Event("yt-navigate-start"));
			const navFlush = posted.find((m) => m?.type === "SHINKU__saveShadowResume");
			assert.ok(navFlush, "yt-navigate-start must flush shadow progress");
			assert.strictEqual(navFlush.data.time, 450);

			// Live stream must skip recording
			posted.length = 0;
			isLive = true;
			currentTime = 500;
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Live stream must not record shadow progress"
			);

			// Short video (< minDuration) must skip recording
			isLive = false;
			duration = 30;
			currentTime = 20;
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Videos shorter than shadow-resume-min-duration must not record shadow progress"
			);
		} finally {
			dom.window.close();
		}
	}

	// 5. Popup Channels UI: filter pills, search, manual URL parsing, unchecking last chip disables protection, remove button
	{
		const popupHtml = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
		const dom = new JSDOM(popupHtml, { url: "chrome-extension://test/popup.html" });
		const prevDoc = globalThis.document;
		const prevWin = globalThis.window;
		const prevChrome = globalThis.chrome;
		const prevDefaults = globalThis.SHINKU_YT_DEFAULTS;
		const prevSchema = globalThis.SHINKU_YT_UI_SCHEMA;
		const prevCats = globalThis.SHINKU_YT_CHANNEL_FILTER_CATEGORIES;
		try {
			globalThis.document = dom.window.document;
			globalThis.window = dom.window;
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuSubscribedChannels: {
					syncedAt: Date.now(),
					channels: [
						{ key: "UCsub00000000001", channelId: "UCsub00000000001", handle: "@subone", name: "Sub One", avatar: "" },
						{ key: "UCsub00000000002", channelId: "UCsub00000000002", handle: "@subtwo", name: "Sub Two", avatar: "" },
					],
				},
			});
			globalThis.chrome = mock.chrome;

			const defaultsSrc = fs.readFileSync(path.join(ROOT, "yt-tools/yt_defaults.js"), "utf8");
			new Function(defaultsSrc)();

			const { createYouTubeToolsManager } = await import("../../popup/popup_youtube.js");
			const manager = createYouTubeToolsManager({});
			await manager.initialize();
			manager.switchSubview("channels", { persist: false });

			// Add manual channel via full URL
			const manualInput = dom.window.document.getElementById("yt-channel-manual-input");
			const manualBtn = dom.window.document.getElementById("yt-channel-manual-add-btn");
			manualInput.value = "https://www.youtube.com/@UrlCreator";
			manualBtn.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.ok(mock.localData.shinkuChannelFilterRules["@urlcreator"], "URL manual input should extract @handle");

			// Filter pill: Protected shows only 1 card
			const protPill = dom.window.document.querySelector('.yt-channel-filter-pill[data-channel-filter="protected"]');
			protPill.click();
			assert.strictEqual(dom.window.document.querySelectorAll(".yt-channel-card").length, 1);

			// Filter pill: Subscribed shows 2 cards
			const subPill = dom.window.document.querySelector('.yt-channel-filter-pill[data-channel-filter="subscribed"]');
			subPill.click();
			assert.strictEqual(dom.window.document.querySelectorAll(".yt-channel-card").length, 2);

			// Search narrows to 1 card
			const searchInput = dom.window.document.getElementById("yt-channel-search-input");
			searchInput.value = "subtwo";
			searchInput.dispatchEvent(new dom.window.Event("input"));
			assert.strictEqual(dom.window.document.querySelectorAll(".yt-channel-card").length, 1);

			// Reset search & switch to Protected, click Live then click Live again -> disables protection
			searchInput.value = "";
			searchInput.dispatchEvent(new dom.window.Event("input"));
			protPill.click();
			const liveChip = Array.from(dom.window.document.querySelectorAll(".yt-channel-chip")).find(
				(c) => c.textContent === "Live"
			);
			liveChip.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.deepStrictEqual(mock.localData.shinkuChannelFilterRules["@urlcreator"].exemptFilters, ["live"]);

			const liveChip2 = Array.from(dom.window.document.querySelectorAll(".yt-channel-chip")).find(
				(c) => c.textContent === "Live"
			);
			liveChip2.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.strictEqual(
				mock.localData.shinkuChannelFilterRules["@urlcreator"],
				undefined,
				"Unchecking last active filter chip must remove channel protection"
			);
		} finally {
			globalThis.document = prevDoc;
			globalThis.window = prevWin;
			globalThis.chrome = prevChrome;
			globalThis.SHINKU_YT_DEFAULTS = prevDefaults;
			globalThis.SHINKU_YT_UI_SCHEMA = prevSchema;
			globalThis.SHINKU_YT_CHANNEL_FILTER_CATEGORIES = prevCats;
			dom.window.close();
		}
	}

	// 6. Standalone export parity check (export_standalone.py includes channels + shadow resume wiring)
	{
		const exportPy = fs.readFileSync(path.join(ROOT, "yt-tools/export_standalone.py"), "utf8");
		assert.ok(
			exportPy.includes("shinku_yt_shadow_resume_mutate") && exportPy.includes("handleShadowResumeMutation"),
			"export_standalone.py must wire shinku_yt_shadow_resume_mutate"
		);
		assert.ok(
			exportPy.includes("shinku_yt_sync_subscriptions") && exportPy.includes("handleSyncYouTubeSubscriptions"),
			"export_standalone.py must wire shinku_yt_sync_subscriptions"
		);
		assert.ok(
			exportPy.includes('id="yt-tools-channels-panel"') && exportPy.includes('id="yt-shadow-resume-settings"'),
			"export_standalone.py popup HTML must include Channels panel and Shadow Resume settings group"
		);
	}
}

async function testYtStage1FixRegressions() {
	// 1. Empty string "" in numeric Shadow Resume settings falls back to defaults (never coerces to 0)
	{
		const svc = await import("../../background/yt_tools_service.js");
		const now = Date.now();
		const map = {
			active1: { videoId: "active1", time: 200, duration: 1000, updatedAt: now - 2 * 86400 * 1000 },
			done1: {
				videoId: "done1",
				time: 980,
				duration: 1000,
				updatedAt: now - 1 * 86400 * 1000,
				completed: true,
				completedAt: now - 1 * 86400 * 1000,
			},
		};
		const pruned = svc.normalizeAndPruneShadowResumeMap(map, {
			retentionDays: "",
			completedRetentionDays: "",
			now,
		});
		assert.ok(pruned.active1, 'Empty string retentionDays must fall back to default 7d, not 0');
		assert.ok(pruned.done1, 'Empty string completedRetentionDays must fall back to default 3d, not 0');
	}

	// 2. Out-of-order SHINKU__Library arriving after SHINKU__shadowResume dismisses shadow toast and applies fast resume
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=raceLibVid1", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 1;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1800, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["shadow-resume-settings"]["shadow-resume-mode"] = "prompt";
			settings["video-player-settings"]["force-seek-to-saved"] = true;

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							raceLibVid1: { videoId: "raceLibVid1", time: 300, duration: 1800, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.ok(
				dom.window.document.getElementById("shinku-shadow-resume-toast"),
				"Shadow toast renders before library arrives"
			);

			// Library arrives with active bookmark -> dismisses shadow toast and seeks to library time
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__Library",
						data: {
							raceLibVid1: { id: "raceLibVid1", currentTime: 900, done: false },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(
				dom.window.document.getElementById("shinku-shadow-resume-toast"),
				null,
				"SHINKU__Library with active bookmark must dismiss shadow resume toast"
			);
			assert.strictEqual(currentTime, 900, "applyFastResume must seek to library timestamp");
		} finally {
			dom.window.close();
		}
	}

	// 3. Disabling tools clears cached shadow resume state so re-enabling does not auto-resume cleared entries
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=toggleOff01", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 0;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1800, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							toggleOff01: { videoId: "toggleOff01", time: 500, duration: 1800, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(currentTime, 500);

			// Toggle OFF -> reset playback to 0 -> toggle ON without re-delivering shadow entry
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__toolsDisabled", data: {} },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			currentTime = 0;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__toolsEnabled", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(currentTime, 0, "Re-enabling tools must not auto-resume stale pre-disable shadow entry");
		} finally {
			dom.window.close();
		}
	}

	// 4. Popup: changing shadow-resume-completed-retention-days updates footer counts immediately & combined onChanged does not drop settings
	{
		const popupHtml = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
		const dom = new JSDOM(popupHtml, { url: "chrome-extension://test/popup.html" });
		const prevDoc = globalThis.document;
		const prevWin = globalThis.window;
		const prevChrome = globalThis.chrome;
		const prevDefaults = globalThis.SHINKU_YT_DEFAULTS;
		const prevSchema = globalThis.SHINKU_YT_UI_SCHEMA;
		try {
			globalThis.document = dom.window.document;
			globalThis.window = dom.window;
			const now = Date.now();
			const onChangedListeners = [];
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuShadowResume: {
					act1: { videoId: "act1", time: 100, duration: 500, updatedAt: now },
					done1: {
						videoId: "done1",
						time: 490,
						duration: 500,
						updatedAt: now,
						completed: true,
						completedAt: now,
					},
				},
			});
			const origAddListener = mock.chrome.storage.onChanged.addListener;
			mock.chrome.storage.onChanged.addListener = (fn) => {
				onChangedListeners.push(fn);
				return origAddListener(fn);
			};
			globalThis.chrome = mock.chrome;

			const defaultsSrc = fs.readFileSync(path.join(ROOT, "yt-tools/yt_defaults.js"), "utf8");
			new Function(defaultsSrc)();

			const { createYouTubeToolsManager } = await import("../../popup/popup_youtube.js");
			const manager = createYouTubeToolsManager({});
			await manager.initialize();

			const countEl = dom.window.document.getElementById("yt-shadow-resume-count");
			const clearCompletedBtn = dom.window.document.getElementById("yt-shadow-resume-clear-completed-btn");
			assert.strictEqual(countEl.textContent, "In-progress: 1 · Completed: 1");
			assert.strictEqual(clearCompletedBtn.disabled, false);

			// Change completed-retention-days input from 3 -> 0
			const completedRetInput = dom.window.document.getElementById("yt-setting-shadow-resume-completed-retention-days");
			assert.ok(completedRetInput, "Completed retention input should exist");
			completedRetInput.value = "0";
			completedRetInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
			await new Promise((r) => setTimeout(r, 20));
			assert.strictEqual(
				countEl.textContent,
				"In-progress: 1 · Completed: 0",
				"Changing completed retention to 0 must immediately update footer count"
			);
			assert.strictEqual(clearCompletedBtn.disabled, true);

			// Combined onChanged with channel rules + settings must not skip settings sync
			const updatedSettings = JSON.parse(JSON.stringify(globalThis.SHINKU_YT_DEFAULTS));
			updatedSettings["shadow-resume-settings"]["shadow-resume-complete-percent"] = 85;
			for (const fn of onChangedListeners) {
				fn(
					{
						shinkuChannelFilterRules: { newValue: {} },
						shinkuExtensionSettings: { newValue: updatedSettings },
					},
					"local"
				);
			}
			const pctInput = dom.window.document.getElementById("yt-setting-shadow-resume-complete-percent");
			assert.strictEqual(pctInput.value, "85", "Combined storage.onChanged must still sync shinkuExtensionSettings");
		} finally {
			globalThis.document = prevDoc;
			globalThis.window = prevWin;
			globalThis.chrome = prevChrome;
			globalThis.SHINKU_YT_DEFAULTS = prevDefaults;
			globalThis.SHINKU_YT_UI_SCHEMA = prevSchema;
			dom.window.close();
		}
	}
}

async function testYtStage2AuditRegressions() {
	// 1. Outro anti-spam: crossing completion threshold emits only ONE complete (or remove when retention=0)
	//    across repeated pause, pagehide, yt-navigate-start, and SHINKU__NEW_YOUTUBE_URL flushes
	for (const completedDays of [3, 0]) {
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=outroSpam01", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 500;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1000, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["shadow-resume-settings"]["shadow-resume-completed-retention-days"] = completedDays;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							outroSpam01: { videoId: "outroSpam01", time: 500, duration: 1000, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			posted.length = 0;
			// Cross 95% threshold at 960s, then fire multiple outro events from 960s -> 995s
			currentTime = 960;
			video.dispatchEvent(new dom.window.Event("pause"));
			currentTime = 975;
			video.dispatchEvent(new dom.window.Event("pause"));
			currentTime = 985;
			dom.window.dispatchEvent(new dom.window.Event("pagehide"));
			currentTime = 995;
			dom.window.dispatchEvent(new dom.window.Event("yt-navigate-start"));
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__NEW_YOUTUBE_URL", videoId: "nextVideo02" },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			const shadowSaves = posted.filter((m) => m?.type === "SHINKU__saveShadowResume");
			assert.strictEqual(
				shadowSaves.length,
				1,
				`Expected exactly 1 completion write during outro (completedDays=${completedDays}), got ${shadowSaves.length}`
			);
			if (completedDays > 0) {
				assert.strictEqual(shadowSaves[0].data.completed, true);
			} else {
				assert.strictEqual(shadowSaves[0].data.remove, true);
			}
		} finally {
			dom.window.close();
		}
	}

	// 2. Same-session replay (no reload) + full storage round-trip strips completed & completedAt without double-counting
	{
		const svc = await import("../../background/yt_tools_service.js");
		const prevChrome = globalThis.chrome;
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=replayVid01", runScripts: "outside-only" }
		);
		try {
			const now = Date.now();
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuExtensionSettings: {
					"shadow-resume-settings": {
						"shadow-resume-retention-days": 7,
						"shadow-resume-completed-retention-days": 3,
					},
				},
				shinkuShadowResume: {
					replayVid01: { videoId: "replayVid01", time: 400, duration: 1000, updatedAt: now },
				},
			});
			globalThis.chrome = mock.chrome;
			const ytSender = { tab: { id: 3, url: "https://www.youtube.com/watch?v=replayVid01" } };

			const video = dom.window.document.querySelector("video");
			let currentTime = 400;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1000, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__shadowResume", data: { ...mock.localData.shinkuShadowResume } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			// Finish video -> mark completed in content & service
			posted.length = 0;
			currentTime = 980;
			video.dispatchEvent(new dom.window.Event("pause"));
			const compMsg = posted.find((m) => m?.type === "SHINKU__saveShadowResume" && m.data?.completed === true);
			assert.ok(compMsg, "Video should emit completed: true on finish");
			const compRes = await svc.handleShadowResumeMutation(
				{ op: "complete", videoId: compMsg.data.videoId, time: compMsg.data.time, duration: compMsg.data.duration },
				ytSender
			);
			assert.strictEqual(compRes.activeCount, 0);
			assert.strictEqual(compRes.completedCount, 1);

			// Same-session replay: seek back to 0:00, pause at 10s (stays completed), then advance to 25s (re-activates!)
			posted.length = 0;
			currentTime = 10;
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Same-session replay < 15s must keep video completed"
			);

			currentTime = 25;
			video.dispatchEvent(new dom.window.Event("pause"));
			const saveMsg = posted.find(
				(m) => m?.type === "SHINKU__saveShadowResume" && !m.data?.completed && !m.data?.remove
			);
			assert.ok(saveMsg, "Same-session replay past 15s must emit active save");
			const saveRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: saveMsg.data.videoId, time: saveMsg.data.time, duration: saveMsg.data.duration },
				ytSender
			);
			assert.strictEqual(saveRes.activeCount, 1);
			assert.strictEqual(saveRes.completedCount, 0);
			assert.strictEqual(Object.keys(mock.localData.shinkuShadowResume).length, 1);
			assert.strictEqual(mock.localData.shinkuShadowResume.replayVid01.completed, undefined);
			assert.strictEqual(mock.localData.shinkuShadowResume.replayVid01.completedAt, undefined);
		} finally {
			globalThis.chrome = prevChrome;
			dom.window.close();
		}
	}

	// 3. Edge case: complete-remaining-sec >= duration must NOT prematurely complete at 20s; falls back to percent
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=shortRem001", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 0;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 120, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["shadow-resume-settings"]["shadow-resume-complete-percent"] = 95;
			settings["shadow-resume-settings"]["shadow-resume-complete-remaining-sec"] = 180;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__shadowResume", data: {} },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			// At 20s on a 120s video (remaining=100 <= 180), must save active progress rather than completing immediately
			posted.length = 0;
			currentTime = 20;
			video.dispatchEvent(new dom.window.Event("pause"));
			const activeSave = posted.find(
				(m) => m?.type === "SHINKU__saveShadowResume" && !m.data?.completed && !m.data?.remove
			);
			assert.ok(activeSave, "remainingSec >= duration must not prematurely complete at 20s");

			// Reaching 95% (114s) still completes via completePercent
			posted.length = 0;
			currentTime = 115;
			video.dispatchEvent(new dom.window.Event("pause"));
			const pctComplete = posted.find(
				(m) => m?.type === "SHINKU__saveShadowResume" && m.data?.completed === true
			);
			assert.ok(pctComplete, "Video should still complete when crossing completePercent (95%)");
		} finally {
			dom.window.close();
		}
	}

	// 4. Settings backup/restore round-trip: preserves 3 new Shadow Resume settings, excludes shinkuShadowResume,
	//    and caps merged shinkuChannelFilterRules at 500
	{
		const prevChrome = globalThis.chrome;
		const { storage } = await import("../../background/storage_instance.js");
		const { nativeLink } = await import("../../utils/nativeLink.js");
		const { handleExportSettings, handleImportFromFile } = await import(
			"../../background/handlers/import_export.js"
		);
		const origGet = storage.get.bind(storage);
		const origSet = storage.set.bind(storage);
		const origWithLock = storage.withLock.bind(storage);
		const origCall = nativeLink.call.bind(nativeLink);
		try {
			const now = Date.now();
			const existingRules = {};
			for (let i = 0; i < 300; i++) {
				existingRules[`@exist${i}`] = {
					key: `@exist${i}`,
					handle: `@exist${i}`,
					name: `Exist ${i}`,
					exemptFilters: ["all"],
					source: "manual",
					updatedAt: now,
				};
			}
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuExtensionSettings: {
					"shadow-resume-settings": {
						"shadow-resume-master": true,
						"shadow-resume-complete-percent": 82,
						"shadow-resume-complete-remaining-sec": 45,
						"shadow-resume-completed-retention-days": 5,
					},
				},
				shinkuShadowResume: {
					activeVid: { videoId: "activeVid", time: 120, duration: 600, updatedAt: now },
					doneVid: {
						videoId: "doneVid",
						time: 590,
						duration: 600,
						updatedAt: now,
						completed: true,
						completedAt: now,
					},
				},
				shinkuChannelFilterRules: existingRules,
			});
			mock.chrome.runtime.getManifest = () => ({ version: "1.0.0" });
			mock.chrome.runtime.sendMessage = (msg, cb) => {
				const res = msg?.action === "show_popup_confirmation" ? { confirmed: true } : { success: true };
				if (typeof cb === "function") cb(res);
				return Promise.resolve(res);
			};
			mock.chrome.contextMenus = {
				removeAll: (cb) => {
					if (typeof cb === "function") cb();
				},
				create: () => {},
			};
			globalThis.chrome = mock.chrome;

			let mockAppData = {
				folders: {},
				folderOrder: [],
				settings: { uiPreferences: { global: {}, domains: {} } },
			};
			storage.get = async () => mockAppData;
			storage.set = async (next) => {
				mockAppData = next;
			};
			storage.withLock = async (fn) => fn();

			let exportedPayload = null;
			nativeLink.call = async (action, payload) => {
				if (action === "export_playlists") {
					exportedPayload = payload.data;
					return { success: true };
				}
				if (action === "import_from_file") {
					return { success: true, data: exportedPayload };
				}
				return { success: true };
			};

			await handleExportSettings({ filename: "test_settings.json" });
			assert.ok(exportedPayload?.youtubeTools, "Export should include youtubeTools");
			assert.strictEqual(
				exportedPayload.youtubeTools.settings["shadow-resume-settings"]["shadow-resume-complete-percent"],
				82
			);
			assert.strictEqual(
				exportedPayload.youtubeTools.settings["shadow-resume-settings"]["shadow-resume-complete-remaining-sec"],
				45
			);
			assert.strictEqual(
				exportedPayload.youtubeTools.settings["shadow-resume-settings"]["shadow-resume-completed-retention-days"],
				5
			);
			assert.strictEqual(
				exportedPayload.youtubeTools.shadowResume,
				undefined,
				"Ephemeral shinkuShadowResume must be excluded from settings backup"
			);

			// Prepare 300 imported rules + clear local shadow-resume settings, then import
			const importedRules = {};
			for (let i = 0; i < 300; i++) {
				importedRules[`@import${i}`] = {
					key: `@import${i}`,
					handle: `@import${i}`,
					name: `Import ${i}`,
					exemptFilters: ["shorts"],
					source: "manual",
					updatedAt: now,
				};
			}
			exportedPayload.youtubeTools.channelFilterRules = importedRules;
			mock.localData.shinkuExtensionSettings = {};

			await handleImportFromFile({ filename: "test_settings.json" });
			const restoredShadowCfg = mock.localData.shinkuExtensionSettings["shadow-resume-settings"];
			assert.strictEqual(restoredShadowCfg["shadow-resume-complete-percent"], 82);
			assert.strictEqual(restoredShadowCfg["shadow-resume-complete-remaining-sec"], 45);
			assert.strictEqual(restoredShadowCfg["shadow-resume-completed-retention-days"], 5);

			const mergedRulesCount = Object.keys(mock.localData.shinkuChannelFilterRules).length;
			assert.strictEqual(mergedRulesCount, 500, "Merged channel filter rules must be capped at MAX_CHANNEL_RULES=500");
			assert.ok(
				mock.localData.shinkuChannelFilterRules["@import0"],
				"Imported channel rules should be prioritized within the 500-entry cap"
			);
		} finally {
			storage.get = origGet;
			storage.set = origSet;
			storage.withLock = origWithLock;
			nativeLink.call = origCall;
			globalThis.chrome = prevChrome;
		}
	}

	// 5. SHINKU__toolsDisabled -> SHINKU__toolsEnabled requests SHINKU__requestShadowResume when cache was cleared
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=reEnable001", runScripts: "outside-only" }
		);
		try {
			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__toolsDisabled", data: {} },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			posted.length = 0;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__toolsEnabled", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.ok(
				posted.some((m) => m?.type === "SHINKU__requestShadowResume"),
				"Re-enabling tools when shadowResumeLoaded is false must request fresh shadow resume data"
			);
		} finally {
			dom.window.close();
		}
	}
}

async function testYtSixEnhancements() {
	// 1. Shadow Progress Bar & "Done" Badge on Thumbnails (classic + modern + toggle/cleanup)
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<ytd-rich-item-renderer>
					<ytd-thumbnail><a href="/watch?v=progVid0001"></a></ytd-thumbnail>
				</ytd-rich-item-renderer>
				<yt-lockup-view-model>
					<a href="/watch?v=doneVid0002">
						<yt-thumbnail-view-model></yt-thumbnail-view-model>
					</a>
				</yt-lockup-view-model>
			</body></html>`,
			{ url: "https://www.youtube.com/", runScripts: "outside-only" }
		);
		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			assert.strictEqual(
				settings["shadow-resume-settings"]["shadow-resume-thumbnail-overlays"],
				true,
				"shadow-resume-thumbnail-overlays should default to true"
			);

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			const now = Date.now();
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							progVid0001: { videoId: "progVid0001", time: 250, duration: 1000, updatedAt: now },
							doneVid0002: {
								videoId: "doneVid0002",
								time: 990,
								duration: 1000,
								updatedAt: now,
								completed: true,
								completedAt: now,
							},
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			const bar = dom.window.document.querySelector("ytd-thumbnail > .shinku-shadow-thumb-bar");
			const fill = bar?.querySelector(".shinku-shadow-thumb-fill");
			assert.ok(bar && fill, "In-progress classic card should render shadow progress bar");
			assert.strictEqual(parseFloat(fill.style.width), 25);

			const doneBadge = dom.window.document.querySelector(
				"yt-thumbnail-view-model > .shinku-shadow-done-badge"
			);
			assert.ok(doneBadge, "Completed modern card should render Done badge");
			assert.strictEqual(doneBadge.textContent, "Done");

			// Toggle OFF -> overlays cleaned up immediately
			const disabledOverlaySettings = JSON.parse(JSON.stringify(settings));
			disabledOverlaySettings["shadow-resume-settings"]["shadow-resume-thumbnail-overlays"] = false;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__updateUserSetting", data: disabledOverlaySettings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(
				dom.window.document.querySelectorAll(".shinku-shadow-thumb-bar, .shinku-shadow-done-badge").length,
				0,
				"Disabling shadow-resume-thumbnail-overlays must immediately remove overlays"
			);

			// Toggle ON -> overlays restored
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__updateUserSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(
				dom.window.document.querySelectorAll(".shinku-shadow-thumb-bar").length,
				1,
				"Re-enabling overlay toggle must restore progress bar"
			);
			assert.strictEqual(
				dom.window.document.querySelectorAll(".shinku-shadow-done-badge").length,
				1,
				"Re-enabling overlay toggle must restore Done badge"
			);

			// Clearing shadow resume cleans up overlays
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__updatingShadowResume", data: {} },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(
				dom.window.document.querySelectorAll(".shinku-shadow-thumb-bar, .shinku-shadow-done-badge").length,
				0,
				"Clearing shadow resume must clean up overlays"
			);
		} finally {
			dom.window.close();
		}
	}

	// 2 & 6. Duration Filter + Peek Hidden with Reason Tags + Channel Exemption for duration
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<ytd-video-renderer id="card-short-clip">
					<ytd-thumbnail-overlay-time-status-renderer><span id="text">0:45</span></ytd-thumbnail-overlay-time-status-renderer>
					<a id="video-title">Clickbait Clip</a>
					<ytd-channel-name><a href="/@normalchan">NormalChan</a></ytd-channel-name>
				</ytd-video-renderer>
				<yt-lockup-view-model id="card-long-vod">
					<yt-thumbnail-badge-view-model><badge-shape class="yt-badge-shape__text">2:30:00</badge-shape></yt-thumbnail-badge-view-model>
					<h3 class="yt-lockup-metadata-view-model__title">Long VOD</h3>
					<a href="/@exemptchan">ExemptChan</a>
				</yt-lockup-view-model>
				<ytd-video-renderer id="card-live">
					<ytd-thumbnail-overlay-time-status-renderer overlay-style="LIVE"><span id="text">LIVE</span></ytd-thumbnail-overlay-time-status-renderer>
					<a id="video-title">Live Stream</a>
				</ytd-video-renderer>
				<ytd-video-renderer id="card-normal">
					<ytd-thumbnail-overlay-time-status-renderer><span id="text">12:30</span></ytd-thumbnail-overlay-time-status-renderer>
					<a id="video-title">Regular Video</a>
				</ytd-video-renderer>
			</body></html>`,
			{ url: "https://www.youtube.com/", runScripts: "outside-only" }
		);
		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			assert.ok(
				dom.window.SHINKU_YT_CHANNEL_FILTER_CATEGORIES.some((c) => c.id === "duration"),
				"duration category must exist in SHINKU_YT_CHANNEL_FILTER_CATEGORIES"
			);
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["frame-removal-settings"]["live-removal"] = false;
			settings["frame-removal-settings"]["duration-filter-enable"] = true;
			settings["frame-removal-settings"]["min-duration-sec"] = 120;
			settings["frame-removal-settings"]["max-duration-sec"] = 3600;
			settings["frame-removal-settings"]["blocked-keywords"] = "clickbait";

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			const shortCard = dom.window.document.getElementById("card-short-clip");
			const longCard = dom.window.document.getElementById("card-long-vod");
			const liveCard = dom.window.document.getElementById("card-live");
			const normalCard = dom.window.document.getElementById("card-normal");

			assert.strictEqual(shortCard.style.display, "none", "Short non-Short clip (<120s) should be hidden");
			assert.strictEqual(longCard.style.display, "none", "Long VOD (>3600s) should be hidden");
			assert.notStrictEqual(liveCard.style.display, "none", "LIVE badge must be ignored by duration filter");
			assert.notStrictEqual(normalCard.style.display, "none", "Normal 12:30 video must stay visible");

			// Peek Hidden ON -> unhides cards with dashed outline class and reason pill
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__peekHidden", data: { enabled: true } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.notStrictEqual(shortCard.style.display, "none", "Peek Hidden ON must unhide filtered card");
			assert.ok(shortCard.classList.contains("shinku-peek-hidden"));
			const shortBadge = shortCard.querySelector(".shinku-peek-reason-badge");
			assert.ok(shortBadge, "Peek Hidden must render reason pill");
			assert.ok(
				shortBadge.textContent.includes("duration") && shortBadge.textContent.includes("keyword"),
				`Reason pill should show all matched reasons, got: ${shortBadge.textContent}`
			);

			// Peek Hidden OFF -> immediately restores hiding without reload
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__peekHidden", data: { enabled: false } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(shortCard.style.display, "none", "Peek Hidden OFF must immediately re-hide card");
			assert.strictEqual(shortCard.querySelector(".shinku-peek-reason-badge"), null);

			// Exempt @exemptchan from "duration" -> longCard is restored
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__updateChannelFilterRules",
						data: {
							"@exemptchan": {
								key: "@exemptchan",
								handle: "@exemptchan",
								name: "ExemptChan",
								exemptFilters: ["duration"],
							},
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.notStrictEqual(
				longCard.style.display,
				"none",
				"Channel exempted from duration filter must not be hidden"
			);
			assert.strictEqual(shortCard.style.display, "none", "Non-exempt card must remain hidden");
		} finally {
			dom.window.close();
		}
	}

	// 3. One-Click "Filter-Proof Channel" on YouTube + handleChannelRuleMutation
	{
		const mock = createChromeMock({
			shinkuYtToolsEnabled: true,
			shinkuChannelFilterRules: {
				"@granchan": {
					key: "@granchan",
					handle: "@granchan",
					name: "Granular Channel",
					exemptFilters: ["live"],
					source: "manual",
					updatedAt: 1000,
				},
			},
		});
		const prevChrome = globalThis.chrome;
		try {
			globalThis.chrome = mock.chrome;
			const { handleChannelRuleMutation } = await import("../../background/yt_tools_service.js");
			const ytSender = { tab: { id: 1, url: "https://www.youtube.com/watch?v=abc12345678" } };

			// Toggle ON on channel with existing granular rule -> adds "all" while preserving "live"
			const onRes = await handleChannelRuleMutation(
				{ op: "toggle_all", handle: "@granchan", name: "Granular Channel" },
				ytSender
			);
			assert.strictEqual(onRes.success, true);
			assert.strictEqual(onRes.isFilterProof, true);
			assert.deepStrictEqual(
				mock.localData.shinkuChannelFilterRules["@granchan"].exemptFilters,
				["all", "live"],
				"Toggling all ON must preserve existing granular filters"
			);

			// Toggle OFF -> removes "all" and preserves "live"
			const offRes = await handleChannelRuleMutation(
				{ op: "toggle_all", handle: "@granchan", name: "Granular Channel" },
				ytSender
			);
			assert.strictEqual(offRes.success, true);
			assert.strictEqual(offRes.isFilterProof, false);
			assert.deepStrictEqual(
				mock.localData.shinkuChannelFilterRules["@granchan"].exemptFilters,
				["live"],
				"Toggling all OFF must preserve previously configured granular filters"
			);

			// Toggle ON then OFF on a brand-new channel -> adds then removes completely
			const newOn = await handleChannelRuleMutation(
				{ op: "toggle_all", channelId: "UC1234567890abcdef", handle: "@newchan", name: "New Chan" },
				ytSender
			);
			assert.strictEqual(newOn.isFilterProof, true);
			assert.ok(mock.localData.shinkuChannelFilterRules.UC1234567890abcdef);
			const newOff = await handleChannelRuleMutation(
				{ op: "toggle_all", channelId: "UC1234567890abcdef", handle: "@newchan", name: "New Chan" },
				ytSender
			);
			assert.strictEqual(newOff.isFilterProof, false);
			assert.strictEqual(mock.localData.shinkuChannelFilterRules.UC1234567890abcdef, undefined);
		} finally {
			globalThis.chrome = prevChrome;
		}

		// DOM injection on /watch page + click + cleanup on disable
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<ytd-watch-metadata>
					<div id="owner">
						<ytd-channel-name><a href="/@watchchan">WatchChan</a></ytd-channel-name>
					</div>
				</ytd-watch-metadata>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=chanBtn0001", runScripts: "outside-only" }
		);
		try {
			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});
			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			const btn = dom.window.document.getElementById("shinku-channel-filter-proof-btn");
			assert.ok(btn, "Filter-Proof button should be injected on /watch page");
			assert.strictEqual(btn.getAttribute("aria-pressed"), "false");
			btn.click();
			const toggleMsg = posted.find((m) => m?.type === "SHINKU__toggleChannelFilterProof");
			assert.ok(toggleMsg, "Clicking Filter-Proof button must post SHINKU__toggleChannelFilterProof");
			assert.strictEqual(toggleMsg.data.handle, "@watchchan");

			// Live update when channel rules arrive
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__updateChannelFilterRules",
						data: {
							"@watchchan": { key: "@watchchan", handle: "@watchchan", name: "WatchChan", exemptFilters: ["all"] },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(btn.getAttribute("aria-pressed"), "true");
			assert.strictEqual(btn.textContent, "✓ Filter-Proof");

			// Clean up on toolsDisabled
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__toolsDisabled", data: {} },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(
				dom.window.document.getElementById("shinku-channel-filter-proof-btn"),
				null,
				"Filter-Proof button must be removed when tools are disabled"
			);
		} finally {
			dom.window.close();
		}
	}

	// 4. Shadow Resume -> MPV Handoff (Main Extension Only)
	{
		const {
			resolveShadowResumeTimestamp,
			applyShadowResumeHandoffToItem,
		} = await import("../../background/shadow_resume_handoff.js");
		const now = Date.now();
		const baseSnapshot = {
			shinkuYtToolsEnabled: true,
			shinkuExtensionSettings: {
				"shadow-resume-settings": {
					"shadow-resume-master": true,
					"shadow-resume-retention-days": 7,
					"shadow-resume-complete-percent": 95,
					"shadow-resume-complete-remaining-sec": 20,
				},
				"video-player-settings": {
					"video-settings": true,
					"force-seek-to-saved": true,
				},
			},
			shinkuShadowResume: {
				activeVid01: { videoId: "activeVid01", time: 345, duration: 1200, updatedAt: now },
				doneVid0002: {
					videoId: "doneVid0002",
					time: 1190,
					duration: 1200,
					updatedAt: now,
					completed: true,
					completedAt: now,
				},
				expiredVid3: {
					videoId: "expiredVid3",
					time: 200,
					duration: 1200,
					updatedAt: now - 10 * 86400 * 1000,
				},
				libOwned004: { videoId: "libOwned004", time: 400, duration: 1200, updatedAt: now },
			},
			shinkuLibrary: {
				libOwned004: { id: "libOwned004", currentTime: 600, duration: 1200, done: false },
			},
		};

		// Falls back to shadow resume when resumeTime < 10 and no ?t=/#t=
		const resActive = await applyShadowResumeHandoffToItem(
			{ url: "https://www.youtube.com/watch?v=activeVid01", resumeTime: 4 },
			baseSnapshot
		);
		assert.strictEqual(resActive.resumeTime, 345, "Should hand off active shadow resume timestamp to MPV");

		// Explicit ?t= or #t= must not be overridden
		assert.strictEqual(
			resolveShadowResumeTimestamp(
				{ url: "https://www.youtube.com/watch?v=activeVid01&t=90s", resumeTime: 0 },
				baseSnapshot,
				now
			),
			null,
			"Explicit ?t= must prevent shadow handoff"
		);
		assert.strictEqual(
			resolveShadowResumeTimestamp(
				{ url: "https://www.youtube.com/watch?v=activeVid01#t=90", resumeTime: 0 },
				baseSnapshot,
				now
			),
			null,
			"Explicit #t= must prevent shadow handoff"
		);

		// Existing resumeTime >= 10s must not be overridden
		assert.strictEqual(
			resolveShadowResumeTimestamp(
				{ url: "https://www.youtube.com/watch?v=activeVid01", resumeTime: 25 },
				baseSnapshot,
				now
			),
			null,
			"Existing resumeTime >= 10s must not be overridden"
		);

		// Yields to active shinkuLibrary bookmark
		assert.strictEqual(
			resolveShadowResumeTimestamp(
				{ url: "https://www.youtube.com/watch?v=libOwned004", resumeTime: 0 },
				baseSnapshot,
				now
			),
			null,
			"Shadow handoff must yield to active shinkuLibrary bookmark"
		);

		// Completed or expired shadow entries must not be used
		assert.strictEqual(
			resolveShadowResumeTimestamp(
				{ url: "https://www.youtube.com/watch?v=doneVid0002", resumeTime: 0 },
				baseSnapshot,
				now
			),
			null,
			"Completed shadow entry must not be handed off"
		);
		assert.strictEqual(
			resolveShadowResumeTimestamp(
				{ url: "https://www.youtube.com/watch?v=expiredVid3", resumeTime: 0 },
				baseSnapshot,
				now
			),
			null,
			"Expired shadow entry must not be handed off"
		);
	}

	// 5. Collapsible "Recent Shadow" Drawer + Peek Hidden Toggle in Popup
	{
		const popupHtml = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
		const dom = new JSDOM(popupHtml, { url: "chrome-extension://test/popup.html" });
		const prevDoc = globalThis.document;
		const prevWin = globalThis.window;
		const prevChrome = globalThis.chrome;
		const prevDefaults = globalThis.SHINKU_YT_DEFAULTS;
		const prevSchema = globalThis.SHINKU_YT_UI_SCHEMA;
		try {
			globalThis.document = dom.window.document;
			globalThis.window = dom.window;
			const now = Date.now();
			const openedUrls = [];
			const promotedPayloads = [];
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuShadowResume: {
					recentVid01: {
						videoId: "recentVid01",
						title: "<img src=x onerror=alert(1)> My Video",
						time: 125,
						duration: 600,
						updatedAt: now,
					},
					recentVid02: {
						videoId: "recentVid02",
						time: 45,
						duration: 300,
						updatedAt: now - 5000,
					},
				},
			});
			mock.chrome.tabs = {
				create: async (opts) => {
					openedUrls.push(opts.url);
				},
			};
			mock.chrome.runtime.sendMessage = async (msg) => {
				if (msg?.action === "shinku_yt_library_mutate" && msg.op === "save") {
					promotedPayloads.push(msg);
					return { success: true };
				}
				return { success: true };
			};
			globalThis.chrome = mock.chrome;

			const defaultsSrc = fs.readFileSync(path.join(ROOT, "yt-tools/yt_defaults.js"), "utf8");
			new Function(defaultsSrc)();

			const { createYouTubeToolsManager } = await import("../../popup/popup_youtube.js");
			const manager = createYouTubeToolsManager({});
			await manager.initialize();

			// Peek Hidden button starts OFF and toggles shinkuPeekHidden
			const peekBtn = dom.window.document.getElementById("yt-peek-hidden-btn");
			assert.ok(peekBtn, "Peek Hidden button should exist in popup header");
			assert.strictEqual(peekBtn.getAttribute("aria-pressed"), "false");
			peekBtn.click();
			await new Promise((r) => setTimeout(r, 15));
			assert.strictEqual(mock.localData.shinkuPeekHidden, true);
			assert.strictEqual(peekBtn.getAttribute("aria-pressed"), "true");

			// Recent Shadow drawer is collapsed by default
			const drawer = dom.window.document.getElementById("yt-recent-shadow-drawer");
			const summary = dom.window.document.getElementById("yt-recent-shadow-summary");
			assert.ok(drawer && summary, "Recent Shadow drawer should render in Shadow Resume settings");
			assert.strictEqual(drawer.open, false, "Recent Shadow drawer must be collapsed by default");
			assert.strictEqual(summary.textContent, "Recent Shadow (2)");

			const rows = dom.window.document.querySelectorAll(".yt-recent-shadow-row");
			assert.strictEqual(rows.length, 2);
			const firstTitle = rows[0].querySelector(".yt-recent-shadow-title");
			assert.strictEqual(
				firstTitle.textContent,
				"<img src=x onerror=alert(1)> My Video",
				"Title must be rendered via textContent (XSS-safe)"
			);
			assert.strictEqual(rows[0].querySelector("img"), null, "Must never inject HTML tags from title");
			assert.strictEqual(
				rows[1].querySelector(".yt-recent-shadow-title").textContent,
				"recentVid02",
				"Entries without title must fall back to videoId"
			);

			// Open at MM:SS + Promote to Library
			rows[0].querySelector(".yt-recent-shadow-open-btn").click();
			assert.strictEqual(openedUrls[0], "https://www.youtube.com/watch?v=recentVid01&t=125s");

			rows[0].querySelector(".yt-recent-shadow-promote-btn").click();
			await new Promise((r) => setTimeout(r, 15));
			assert.strictEqual(promotedPayloads.length, 1);
			assert.strictEqual(promotedPayloads[0].videoId, "recentVid01");
			assert.strictEqual(promotedPayloads[0].promote, true);
			assert.strictEqual(promotedPayloads[0].entry.currentTime, 125);
		} finally {
			globalThis.document = prevDoc;
			globalThis.window = prevWin;
			globalThis.chrome = prevChrome;
			globalThis.SHINKU_YT_DEFAULTS = prevDefaults;
			globalThis.SHINKU_YT_UI_SCHEMA = prevSchema;
			dom.window.close();
		}
	}

	// 6b. Audit regression fixes: non-clobbering promote + serialized channel rule import
	{
		const mock = createChromeMock({
			shinkuYtToolsEnabled: true,
			shinkuLibrary: {
				existingDone: {
					id: "existingDone",
					videoId: "existingDone",
					title: "Real Saved Title",
					currentTime: 500,
					duration: 600,
					done: true,
					doneAt: 123456,
					updatedAt: 1000,
				},
			},
			shinkuChannelFilterRules: {},
		});
		const prevChrome = globalThis.chrome;
		try {
			globalThis.chrome = mock.chrome;
			const { handleYtLibraryMutation, handleChannelRuleMutation } = await import(
				"../../background/yt_tools_service.js"
			);

			const promoRes = await handleYtLibraryMutation({
				op: "save",
				promote: true,
				videoId: "existingDone",
				entry: {
					id: "existingDone",
					videoId: "existingDone",
					title: "YouTube Video (existingDone)",
					currentTime: 120,
					duration: 600,
					done: false,
					doneAt: null,
				},
			});
			assert.strictEqual(promoRes.success, true);
			const saved = mock.localData.shinkuLibrary.existingDone;
			assert.strictEqual(saved.title, "Real Saved Title", "Promote must not overwrite real saved title");
			assert.strictEqual(saved.currentTime, 500, "Promote must not regress existing higher currentTime");
			assert.strictEqual(saved.done, true, "Promote must preserve existing done state");
			assert.strictEqual(saved.doneAt, 123456, "Promote must preserve existing doneAt timestamp");

			// Tab sender cannot call op: "import"
			const blockedImport = await handleChannelRuleMutation(
				{ op: "import", rules: { "@evil": { key: "@evil", handle: "@evil", exemptFilters: ["all"] } } },
				{ tab: { id: 1, url: "https://www.youtube.com/" } }
			);
			assert.strictEqual(blockedImport.success, false);

			// Background/popup import succeeds and sanitizes
			const okImport = await handleChannelRuleMutation({
				op: "import",
				rules: {
					"@imported": { key: "@imported", handle: "@imported", name: "Imported", exemptFilters: ["duration"] },
				},
			});
			assert.strictEqual(okImport.success, true);
			assert.strictEqual(okImport.imported, 1);
			assert.deepStrictEqual(
				mock.localData.shinkuChannelFilterRules["@imported"].exemptFilters,
				["duration"]
			);
		} finally {
			globalThis.chrome = prevChrome;
		}
	}
}

async function main() {
	await testYtDefaults();
	await testYtBridge();
	await testYtContentGuardsAndSchema();
	await testYtFeedFilterAndHoverGuard();
	await testYtExtendedSettingsFeatures();
	await testYtAuditBugFixes();
	await testYtToolsService();
	await testPopupYoutube();
	await testYtIntegrationAndRegressionFixes();
	await testYtDisableBeforeDomContentLoaded();
	await testYtBridgeAliveAndContentConnectedRegressions();
	await testPhase6AuditRegressions();
	await testYtLiveChatFullContainerRemoval();
	await testYtSettingsComprehensiveAuditRegressions();
	await testYtAuditRegressionGuards();
	await testYtRound3AuditRegressions();
	await testYtChannelFilterProofingAndSubscriptionSync();
	await testYtShadowResumeLibrary();
	await testYtStage1AuditExpansion();
	await testYtStage1FixRegressions();
	await testYtStage2AuditRegressions();
	await testYtSixEnhancements();
	console.log("All YouTube Tools unit tests passed!");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
