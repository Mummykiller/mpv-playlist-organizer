/**
 * Shared test harness for YouTube Tools unit tests.
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "../..");

const YT_DEFAULTS_SCRIPTS = ["yt-tools/yt_defaults.js"];

const YT_BRIDGE_SCRIPTS = [
	"yt-tools/yt_bridge_data.js",
	"yt-tools/yt_bridge_transport.js",
	"yt-tools/yt_bridge.js",
];

const YT_CONTENT_SCRIPTS = [
	"yt-tools/yt_core.js",
	"yt-tools/yt_shadow_resume.js",
	"yt-tools/yt_player.js",
	"yt-tools/yt_feed_filter.js",
	"yt-tools/yt_hover_guard.js",
	"yt-tools/yt_thumbnails.js",
	"yt-tools/yt_subscriptions.js",
	"yt-tools/yt_content.js",
];

const POPUP_YT_FILES = [
	"popup/popup_youtube.js",
	"popup/youtube_helpers.js",
	"popup/youtube_library.js",
	"popup/youtube_channels.js",
	"popup/youtube_shadow_resume.js",
	"popup/youtube_settings.js",
];

const YT_SERVICE_SUBMODULES = [
	"background/yt_tools/common.js",
	"background/yt_tools/action_icon.js",
	"background/yt_tools/registration.js",
	"background/yt_tools/library.js",
	"background/yt_tools/channels.js",
	"background/yt_tools/shadow_resume.js",
];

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

function runSingleScriptInDom(dom, relPath, extraGlobals = {}, baseDir = ROOT) {
	const code = fs.readFileSync(path.join(baseDir, relPath), "utf8");
	const ctx = dom.getInternalVMContext();
	Object.assign(ctx, extraGlobals);
	vm.runInContext(code, ctx, { filename: relPath });
}

function runScriptInDom(dom, relPath, extraGlobals = {}, baseDir = ROOT) {
	if (relPath === "yt-tools/yt_bridge.js") {
		loadYtBridge(dom, extraGlobals, baseDir);
		return;
	}
	if (relPath === "yt-tools/yt_content.js") {
		loadYtContent(dom, extraGlobals, baseDir);
		return;
	}
	runSingleScriptInDom(dom, relPath, extraGlobals, baseDir);
}

function loadYtDefaults(dom, extraGlobals = {}, baseDir = ROOT) {
	for (const relPath of YT_DEFAULTS_SCRIPTS) {
		runSingleScriptInDom(dom, relPath, extraGlobals, baseDir);
	}
}

function loadYtBridge(dom, extraGlobals = {}, baseDir = ROOT) {
	for (const relPath of YT_BRIDGE_SCRIPTS) {
		runSingleScriptInDom(dom, relPath, extraGlobals, baseDir);
	}
}

function loadYtContent(dom, extraGlobals = {}, baseDir = ROOT) {
	for (const relPath of YT_CONTENT_SCRIPTS) {
		runSingleScriptInDom(dom, relPath, extraGlobals, baseDir);
	}
}

function loadYtContentInContext(ctx, baseDir = ROOT) {
	for (const relPath of YT_CONTENT_SCRIPTS) {
		const code = fs.readFileSync(path.join(baseDir, relPath), "utf8");
		vm.runInContext(code, ctx, { filename: relPath });
	}
}

function dispatchWindowMessage(win, data, origin = win.location.origin) {
	win.dispatchEvent(
		new win.MessageEvent("message", {
			data,
			source: win,
			origin,
		})
	);
}

function stubRaf(win) {
	let rafId = 0;
	win.requestAnimationFrame = (cb) => {
		rafId += 1;
		if (typeof cb === "function") cb(0);
		return rafId;
	};
	win.cancelAnimationFrame = () => {};
}

function cloneDefaults(win) {
	return JSON.parse(JSON.stringify(win.SHINKU_YT_DEFAULTS));
}

function capturePostedMessages(win) {
	const posted = [];
	const origPostMessage = win.postMessage.bind(win);
	win.postMessage = (msg, targetOrigin, transfer) => {
		posted.push({ msg, targetOrigin, transfer });
		return origPostMessage(msg, targetOrigin, transfer);
	};
	return {
		posted,
		restore() {
			win.postMessage = origPostMessage;
		},
	};
}

async function withGlobalChrome(chromeObj, fn) {
	const prevChrome = globalThis.chrome;
	globalThis.chrome = chromeObj;
	try {
		return await fn();
	} finally {
		globalThis.chrome = prevChrome;
	}
}

module.exports = {
	ROOT,
	YT_DEFAULTS_SCRIPTS,
	YT_BRIDGE_SCRIPTS,
	YT_CONTENT_SCRIPTS,
	POPUP_YT_FILES,
	YT_SERVICE_SUBMODULES,
	createChromeMock,
	runScriptInDom,
	loadYtDefaults,
	loadYtBridge,
	loadYtContent,
	loadYtContentInContext,
	dispatchWindowMessage,
	stubRaf,
	cloneDefaults,
	capturePostedMessages,
	withGlobalChrome,
};
