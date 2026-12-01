const assert = require("node:assert").strict;
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");

const ROOT_DIR = path.resolve(__dirname, "../..");

function createSandboxEnv(url = "https://example.com/", html = "<!DOCTYPE html><html><head></head><body></body></html>") {
	const dom = new JSDOM(html, { url, contentType: "text/html" });
	const { window } = dom;
	const { document } = window;
	window.MPV_INTERNAL = window.MPV_INTERNAL || {};
	return { dom, window, document };
}

function loadScriptIntoGlobals(relPath, windowObj) {
	const fullPath = path.join(ROOT_DIR, relPath);
	const code = fs.readFileSync(fullPath, "utf8");
	const prevWindow = global.window;
	const prevDocument = global.document;
	const prevMutationObserver = global.MutationObserver;
	const prevNode = global.Node;
	const prevElement = global.Element;

	global.window = windowObj;
	global.document = windowObj.document;
	global.MutationObserver = windowObj.MutationObserver;
	global.Node = windowObj.Node;
	global.Element = windowObj.Element;
	try {
		vm.runInThisContext(code, { filename: fullPath });
	} finally {
		global.window = prevWindow;
		global.document = prevDocument;
		global.MutationObserver = prevMutationObserver;
		global.Node = prevNode;
		global.Element = prevElement;
	}
}

async function testNavigationObserver() {
	console.log("1. Testing NavigationObserver (SPA nav, debouncedMutation guard, destroy)...");
	const { window, document } = createSandboxEnv("https://example.com/page1");
	const prevWin = global.window;
	const prevDoc = global.document;
	const prevMO = global.MutationObserver;
	global.window = window;
	global.document = document;
	global.MutationObserver = window.MutationObserver;

	try {
		let cancelCount = 0;
		window.MPV_INTERNAL.debounce = (fn, wait) => {
			let t = null;
			const wrapped = (...args) => {
				if (t) clearTimeout(t);
				t = setTimeout(() => {
					t = null;
					fn(...args);
				}, wait);
			};
			wrapped.cancel = () => {
				cancelCount++;
				if (t) {
					clearTimeout(t);
					t = null;
				}
			};
			return wrapped;
		};

		loadScriptIntoGlobals("utils/NavigationObserver.js", window);

		let mutationCalls = 0;
		let navCalls = 0;
		const nav = new window.MPV_INTERNAL.NavigationObserver({
			onNavigation: () => { navCalls++; },
			onMutation: () => { mutationCalls++; },
			onValidate: () => {},
		});

		nav.init();
		assert.ok(nav.observer, "MutationObserver should be active after init()");
		assert.ok(nav.pollInterval, "pollInterval should be active after init()");

		// Trigger DOM mutation and SPA history navigation
		window.history.pushState({}, "", "/page2");
		nav._checkUrl();
		assert.strictEqual(navCalls, 1, "NavigationObserver should detect URL change");

		// Trigger debouncedMutation and immediately destroy() before debounce fires
		const child = document.createElement("div");
		document.body.appendChild(child);
		nav.debouncedMutation();
		nav.destroy();

		assert.strictEqual(nav.isDestroyed, true);
		assert.strictEqual(nav.observer, null, "observer must be nulled on destroy()");
		assert.strictEqual(nav.pollInterval, null, "pollInterval must be cleared on destroy()");
		assert.strictEqual(cancelCount, 2, "destroy() must cancel both debouncedNav and debouncedMutation");

		// Even if a non-cancellable debounced callback fired later, isDestroyed guard blocks it
		await new Promise((r) => setTimeout(r, 50));
		assert.strictEqual(mutationCalls, 0, "onMutation must never fire after destroy()");
	} finally {
		global.window = prevWin;
		global.document = prevDoc;
		global.MutationObserver = prevMO;
	}
	console.log("  ✅ NavigationObserver verified.");
}

async function testResizable() {
	console.log("2. Testing Resizable (mouse resize, min clamping, destroy)...");
	const { window, document } = createSandboxEnv(
		"https://example.com/",
		'<!DOCTYPE html><html><body><div id="panel" style="width: 300px; height: 400px;"></div><div id="handle"></div></body></html>',
	);
	const prevWin = global.window;
	const prevDoc = global.document;
	global.window = window;
	global.document = document;

	try {
		loadScriptIntoGlobals("utils/Resizable.js", window);
		const panel = document.getElementById("panel");
		const handle = document.getElementById("handle");
		let endSize = null;
		let startCount = 0;

		const resizable = new window.MPV_INTERNAL.Resizable(panel, handle, {
			minWidth: 250,
			minHeight: 200,
			onResizeStart: () => { startCount++; },
			onResizeEnd: (size) => { endSize = size; },
		});

		// Right-click must be ignored
		handle.dispatchEvent(new window.MouseEvent("mousedown", { button: 2, clientX: 100, clientY: 100, bubbles: true }));
		assert.strictEqual(resizable.isResizing, false);
		assert.strictEqual(startCount, 0);

		// Left-click drag larger
		handle.dispatchEvent(new window.MouseEvent("mousedown", { button: 0, clientX: 100, clientY: 100, bubbles: true }));
		assert.strictEqual(resizable.isResizing, true);
		assert.strictEqual(document.body.classList.contains("mpv-anilist-resizing"), true);

		document.dispatchEvent(new window.MouseEvent("mousemove", { clientX: 180, clientY: 150, bubbles: true }));
		assert.strictEqual(panel.style.width, "380px");
		assert.strictEqual(panel.style.height, "450px");

		// Drag below minimums clamps to minWidth/minHeight
		document.dispatchEvent(new window.MouseEvent("mousemove", { clientX: -500, clientY: -500, bubbles: true }));
		assert.strictEqual(panel.style.width, "250px");
		assert.strictEqual(panel.style.height, "200px");

		document.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
		assert.strictEqual(resizable.isResizing, false);
		assert.strictEqual(document.body.classList.contains("mpv-anilist-resizing"), false);
		assert.deepStrictEqual(endSize, { width: "250px", height: "200px" });

		// destroy() mid-resize cleans up body class and ignores subsequent mousemoves
		handle.dispatchEvent(new window.MouseEvent("mousedown", { button: 0, clientX: 100, clientY: 100, bubbles: true }));
		assert.strictEqual(document.body.classList.contains("mpv-anilist-resizing"), true);
		resizable.destroy();
		assert.strictEqual(resizable.isResizing, false);
		assert.strictEqual(document.body.classList.contains("mpv-anilist-resizing"), false);
		document.dispatchEvent(new window.MouseEvent("mousemove", { clientX: 400, clientY: 400, bubbles: true }));
		assert.strictEqual(panel.style.width, "250px", "destroyed Resizable must not respond to mousemove");
	} finally {
		global.window = prevWin;
		global.document = prevDoc;
	}
	console.log("  ✅ Resizable verified.");
}

async function testJanitor() {
	console.log("3. Testing Janitor (strict subdomain boundaries & destroy())...");
	const origSetInterval = global.setInterval;
	const origClearInterval = global.clearInterval;
	const prevWin = global.window;
	const prevDoc = global.document;

	try {
		// Lookalike domains must NOT start polling
		for (const badUrl of [
			"https://evilkwik.cx/e/123",
			"https://kwik.cx.evil.com/e/123",
			"https://notanimepahe.ru/play/123",
			"https://animepahe.evil.com/play/123",
		]) {
			const { window, document } = createSandboxEnv(badUrl);
			global.window = window;
			global.document = document;
			let started = 0;
			global.setInterval = (fn, ms) => { started++; return origSetInterval(fn, ms); };
			loadScriptIntoGlobals("utils/janitor.js", window);
			const j = new window.MPV_INTERNAL.Janitor();
			assert.strictEqual(started, 0, `Janitor must not poll on lookalike domain ${badUrl}`);
			j.destroy();
		}

		// Legitimate domains & subdomains start polling, auto-click, and clean up on destroy()
		for (const goodUrl of [
			"https://kwik.cx/e/abc",
			"https://cdn.kwik.cx/e/abc",
			"https://animepahe.ru/play/abc",
			"https://www.animepahe.org/play/abc",
		]) {
			const { window, document } = createSandboxEnv(
				goodUrl,
				'<!DOCTYPE html><html><body><div class="click-to-load">Click</div></body></html>',
			);
			global.window = window;
			global.document = document;
			let intervalCb = null;
			let cleared = 0;
			global.setInterval = (fn) => { intervalCb = fn; return 42; };
			global.clearInterval = () => { cleared++; };

			let clicked = 0;
			document.querySelector(".click-to-load").addEventListener("click", () => { clicked++; });

			loadScriptIntoGlobals("utils/janitor.js", window);
			const j = new window.MPV_INTERNAL.Janitor();
			assert.ok(intervalCb, `Janitor should poll on ${goodUrl}`);
			intervalCb();
			assert.strictEqual(clicked, 1, `Janitor should click .click-to-load on ${goodUrl}`);
			j.destroy();
			assert.strictEqual(cleared, 1, "Janitor.destroy() must clear its polling interval");
			assert.strictEqual(j._pollInterval, null);
		}
	} finally {
		global.setInterval = origSetInterval;
		global.clearInterval = origClearInterval;
		global.window = prevWin;
		global.document = prevDoc;
	}
	console.log("  ✅ Janitor verified.");
}

async function testPageScraper() {
	console.log("4. Testing PageScraper (no 'YouTube - ' prefix, Shorts selectors, stale og:title, AnimeHeaven boundary)...");
	const prevWin = global.window;
	const prevDoc = global.document;

	try {
		// 4.1 Watch page with ONLY og:site_name="YouTube" and stale og:title must not produce "YouTube - ..." or use stale og:title
		{
			const { window, document } = createSandboxEnv(
				"https://www.youtube.com/watch?v=dQw4w9WgXcQ",
				`<!DOCTYPE html><html><head>
					<title>(2) Fresh SPA Title - YouTube</title>
					<meta property="og:site_name" content="YouTube">
					<meta property="og:title" content="Stale Previous Video Title">
				</head><body></body></html>`,
			);
			global.window = window;
			global.document = document;
			window.MPV_INTERNAL.sanitizeString = (s) => s;
			loadScriptIntoGlobals("utils/PageScraper.js", window);

			const scraper = new window.MPV_INTERNAL.PageScraper();
			const res = scraper.scrapePageDetails("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
			assert.strictEqual(res.title, "Fresh SPA Title", "Must not prefix 'YouTube - ' from og:site_name and must not use stale og:title");
		}

		// 4.2 Modern YouTube watch metadata selector
		{
			const { window, document } = createSandboxEnv(
				"https://www.youtube.com/watch?v=abc12345678",
				`<!DOCTYPE html><html><head><title>YouTube</title></head><body>
					<ytd-watch-metadata>
						<h1><yt-formatted-string>Modern Watch Title</yt-formatted-string></h1>
						<ytd-channel-name><a href="/@chan">CreatorName</a></ytd-channel-name>
					</ytd-watch-metadata>
				</body></html>`,
			);
			global.window = window;
			global.document = document;
			window.MPV_INTERNAL.sanitizeString = (s) => s;
			loadScriptIntoGlobals("utils/PageScraper.js", window);

			const scraper = new window.MPV_INTERNAL.PageScraper();
			const res = scraper.scrapePageDetails("https://www.youtube.com/watch?v=abc12345678");
			assert.strictEqual(res.title, "CreatorName - Modern Watch Title");
		}

		// 4.3 YouTube Shorts selectors (ytd-reel-player-header-renderer h2 & ytd-channel-name a)
		{
			const { window, document } = createSandboxEnv(
				"https://www.youtube.com/shorts/short123456",
				`<!DOCTYPE html><html><head>
					<title>YouTube</title>
					<meta property="og:site_name" content="YouTube">
				</head><body>
					<ytd-reel-player-header-renderer>
						<h2>Cool Short Clip</h2>
						<ytd-channel-name><a href="/@shortchan">ShortCreator</a></ytd-channel-name>
					</ytd-reel-player-header-renderer>
				</body></html>`,
			);
			global.window = window;
			global.document = document;
			window.MPV_INTERNAL.sanitizeString = (s) => s;
			loadScriptIntoGlobals("utils/PageScraper.js", window);

			const scraper = new window.MPV_INTERNAL.PageScraper();
			const res = scraper.scrapePageDetails("https://www.youtube.com/shorts/short123456");
			assert.strictEqual(res.title, "ShortCreator - Cool Short Clip");
		}

		// 4.4 AnimeHeaven fingerprint strict subdomain check
		{
			const { window, document } = createSandboxEnv(
				"https://evil-animeheaven.me/episode/1",
				'<!DOCTYPE html><html><head><title>Fake</title></head><body><div class="ep active">99</div><h1>Other</h1></body></html>',
			);
			global.window = window;
			global.document = document;
			loadScriptIntoGlobals("utils/PageScraper.js", window);

			const scraper = new window.MPV_INTERNAL.PageScraper();
			assert.strictEqual(scraper.getEpisodeFingerprint(), "h1-Other", "Lookalike evil-animeheaven.me must not match animeheaven.me fingerprint");
		}
	} finally {
		global.window = prevWin;
		global.document = prevDoc;
	}
	console.log("  ✅ PageScraper verified.");
}

async function testControllerViewModalLogAndUrlNorm() {
	console.log("5. Testing ControllerView (modal hotkey guard, 200-node log cap, $& replacer, YouTube URL normalization)...");
	const { window, document } = createSandboxEnv(
		"https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s&si=track123",
		`<!DOCTYPE html><html><body>
			<div id="status-banner"><span id="stream-status"></span></div>
			<select id="folder-select"><option value="Default" selected>Default</option></select>
			<button id="btn-add"></button>
			<button id="btn-compact-add"></button>
			<div id="log-container"></div>
		</body></html>`,
	);
	const prevWin = global.window;
	const prevDoc = global.document;
	global.window = window;
	global.document = document;

	try {
		loadScriptIntoGlobals("utils/commUtils.js", window);
		loadScriptIntoGlobals("utils/ControllerView.js", window);

		let toggled = 0;
		const ctrl = {
			ui: { shadowRoot: document, controllerHost: document.createElement("div") },
			state: {
				state: {
					detectedUrl: null,
					minimized: false,
					kbToggleController: "Alt+T",
					logFilters: { info: true, error: true },
					settings: {},
				},
			},
			playlistUI: {
				currentPlaylist: [
					{
						id: "12345678-1234-1234-1234-123456789abc",
						url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
						title: "$100 vs $& Video",
					},
				],
			},
			setMinimizedState: () => { toggled++; },
		};
		const view = new window.MPV_INTERNAL.ControllerView(ctrl);

		// 5.1 getEffectiveAddUrl strips ?t= and ?si= so .url-in-playlist matches
		const effUrl = view.getEffectiveAddUrl();
		assert.strictEqual(effUrl, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
		view.updateAddButtonState();
		assert.strictEqual(
			document.getElementById("btn-add").classList.contains("url-in-playlist"),
			true,
			"Normalized YouTube watch URL must match playlist item",
		);

		// 5.2 handleGlobalKeydown ignores hotkeys while #mpv-page-level-modal-host is open
		const modalHost = document.createElement("div");
		modalHost.id = "mpv-page-level-modal-host";
		document.body.appendChild(modalHost);

		const keyEvt = {
			altKey: true,
			key: "t",
			target: document.body,
			preventDefault() {},
			stopPropagation() {},
		};
		view.handleGlobalKeydown(keyEvt);
		assert.strictEqual(toggled, 0, "Global hotkeys must be ignored while page modal is open");

		modalHost.remove();
		view.handleGlobalKeydown(keyEvt);
		assert.strictEqual(toggled, 1, "Global hotkeys must resume after page modal closes");

		// 5.3 addLogEntry preserves $& literally via function replacer and caps #log-container at 200 nodes
		view.addLogEntry({
			text: "Playing 12345678-1234-1234-1234-123456789abc now",
			type: "info",
		});
		const logContainer = document.getElementById("log-container");
		assert.ok(
			logContainer.lastElementChild.textContent.includes("'[$100 vs $& Video]'"),
			"UUID replacement must preserve $& literally",
		);

		for (let i = 0; i < 250; i++) {
			view.addLogEntry({ text: `Entry #${i}`, type: "info" });
		}
		assert.strictEqual(logContainer.querySelectorAll(".log-item").length, 200, "#log-container must be capped at 200 .log-item nodes");
		assert.ok(logContainer.lastElementChild.textContent.includes("Entry #249"));
	} finally {
		global.window = prevWin;
		global.document = prevDoc;
	}
	console.log("  ✅ ControllerView modal guard, log cap, replacer, and URL normalization verified.");
}

async function testUIManagerAndScannerIsolation() {
	console.log("6. Testing UIManager (_closeModal teardown, fullscreen host styles) & content.js scanner isolation...");
	const prevWin = global.window;
	const prevDoc = global.document;
	const prevChrome = global.chrome;

	try {
		// 6.1 UIManager.teardown() calls modalHost._closeModal() & host styles have :root:has(:fullscreen)
		{
			const { window, document } = createSandboxEnv("https://example.com/");
			let styleReqCount = 0;
			const mockChrome = {
				runtime: {
					id: "ext-123",
					sendMessage: (msg, cb) => {
						if (msg.action === "get_extension_styles") styleReqCount++;
						if (cb) cb({ success: true, css: "" });
					},
				},
			};
			global.window = window;
			global.document = document;
			global.chrome = mockChrome;
			window.chrome = mockChrome;

			loadScriptIntoGlobals("utils/UIManager.js", window);
			const ui = new window.MPV_INTERNAL.UIManager();
			assert.strictEqual(styleReqCount, 1, "Normal page UIManager loads styles");
			ui.createAndInjectUi();

			const hostStyle = document.getElementById("mpv-organizer-host-styles");
			assert.ok(hostStyle, "Light-DOM #mpv-organizer-host-styles should be injected");
			assert.ok(
				hostStyle.textContent.includes(":root:has(:fullscreen) #m3u8-controller-host"),
				"Light-DOM host styles must include :root:has(:fullscreen) guard",
			);

			let modalClosed = 0;
			const modalHost = document.createElement("div");
			modalHost.id = "mpv-page-level-modal-host";
			modalHost._closeModal = () => { modalClosed++; };
			document.body.appendChild(modalHost);

			ui.teardown();
			assert.strictEqual(modalClosed, 1, "UIManager.teardown() must invoke _closeModal()");
			assert.strictEqual(document.getElementById("mpv-page-level-modal-host"), null, "Modal host must be removed on teardown");
		}

		// 6.2 Scanner isolation in UIManager + content.js + error handler deduplication
		{
			const { window, document } = createSandboxEnv("https://example.com/watch?mpv_playlist_scanner=true");
			let styleReqCount = 0;
			const listeners = [];
			const mockChrome = {
				runtime: {
					id: "ext-123",
					sendMessage: (msg, cb) => {
						if (msg.action === "get_extension_styles") styleReqCount++;
						if (cb) cb({ success: true, css: "" });
					},
					onMessage: {
						addListener: (fn) => listeners.push(fn),
						removeListener: (fn) => {
							const idx = listeners.indexOf(fn);
							if (idx >= 0) listeners.splice(idx, 1);
						},
					},
				},
			};
			global.window = window;
			global.document = document;
			global.chrome = mockChrome;
			window.chrome = mockChrome;

			let pbDestroyed = 0;
			let initCalled = 0;
			const handledActions = [];
			window.MPV_INTERNAL.playbackStateManager = { destroy: () => { pbDestroyed++; } };
			loadScriptIntoGlobals("utils/UIManager.js", window);
			window.MPV_INTERNAL.MpvController = class MockController {
				constructor() {
					this.ui = new window.MPV_INTERNAL.UIManager();
					this.messageListener = null;
				}
				init() { initCalled++; }
				handleMessage(req, sender, send) {
					handledActions.push(req.action);
					if (send) send({ success: true, action: req.action });
				}
			};

			let errListenerCount = 0;
			const origAddEvt = window.addEventListener.bind(window);
			window.addEventListener = (type, fn, opts) => {
				if (type === "error" || type === "unhandledrejection") errListenerCount++;
				return origAddEvt(type, fn, opts);
			};

			loadScriptIntoGlobals("content.js", window);
			assert.strictEqual(errListenerCount, 2, "First load registers error + unhandledrejection once");
			assert.strictEqual(window.__mpvErrorHandlersAttached, true);
			assert.strictEqual(styleReqCount, 0, "Scanner window must skip UIManager._loadStyles()");
			assert.strictEqual(pbDestroyed, 1, "Scanner window must destroy PlaybackStateManager");
			assert.strictEqual(initCalled, 0, "Scanner window must skip controller.init()");
			assert.strictEqual(listeners.length, 1);
			assert.strictEqual(window.mpvControllerInstance.messageListener, listeners[0], "Scanner listener must be stored on controller.messageListener");

			// Verify scanner listener responds ONLY to ping and scrape_and_get_details
			listeners[0]({ action: "show_confirmation" }, {}, () => {});
			listeners[0]({ action: "render_playlist" }, {}, () => {});
			listeners[0]({ action: "ping" }, {}, () => {});
			listeners[0]({ action: "scrape_and_get_details" }, {}, () => {});
			assert.deepStrictEqual(handledActions, ["ping", "scrape_and_get_details"]);

			// Re-running content.js after resetting mpvControllerInitialized must NOT stack error listeners
			window.mpvControllerInitialized = false;
			loadScriptIntoGlobals("content.js", window);
			assert.strictEqual(errListenerCount, 2, "Re-injection must not stack duplicate window error listeners");
		}
	} finally {
		global.window = prevWin;
		global.document = prevDoc;
		global.chrome = prevChrome;
	}
	console.log("  ✅ UIManager & scanner isolation verified.");
}

(async () => {
	try {
		await testNavigationObserver();
		await testResizable();
		await testJanitor();
		await testPageScraper();
		await testControllerViewModalLogAndUrlNorm();
		await testUIManagerAndScannerIsolation();
		console.log("\n✨ ALL CONTENT CONTROLLER TESTS PASSED! ✨");
	} catch (err) {
		console.error("\n❌ CONTENT CONTROLLER TEST FAILED!");
		console.error(err);
		process.exit(1);
	}
})();
