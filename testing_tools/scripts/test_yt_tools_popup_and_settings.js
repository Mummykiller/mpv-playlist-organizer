/**
 * YouTube Tools unit tests: popup UI, settings persistence, and integration regressions.
 */
const assert = require("node:assert").strict;
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const { JSDOM } = require("jsdom");
const { ROOT, createChromeMock, runScriptInDom, loadYtContentInContext } = require("./yt_tools_test_harness.js");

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
		loadYtContentInContext(ctx);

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

async function main() {
	await testPopupYoutube();
	await testYtIntegrationAndRegressionFixes();
	await testPhase6AuditRegressions();
	await testYtSettingsComprehensiveAuditRegressions();
	console.log("test_yt_tools_popup_and_settings passed!");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
