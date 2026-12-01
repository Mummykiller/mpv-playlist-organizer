/**
 * Unit tests for resilience and coverage fixes:
 * 1. SystemLogger._persist rejection safety
 * 2. PlaylistRenderer clipboard writeText rejection safety
 * 3. AniListUI.fetchReleases generation guard against stale out-of-order renders
 * 4. core_services.debouncedSyncToNativeHostFile retry alarm on immediate sync failure
 * 5. playback.js canonical folder ID & earlyClearsInProgress case normalization
 */
const assert = require("node:assert").strict;
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "../..");

async function testSystemLoggerPersistRejectionSafety() {
	global.navigator = { userAgent: "NodeJS-Test", platform: "Linux" };
	global.window = global.window || { MPV_INTERNAL: {} };
	global.window.MPV_INTERNAL = global.window.MPV_INTERNAL || {};

	// Silence console during test
	const origErr = console.error;
	console.error = () => {};
	try {
		require(path.join(ROOT, "utils/SystemLogger.js"));
		const { logger } = global.window.MPV_INTERNAL;

		let unhandled = false;
		const onUnhandled = () => { unhandled = true; };
		process.on("unhandledRejection", onUnhandled);

		const prevSender = logger.nativeSender;
		logger.isPersisting = false;
		logger.setNativeSender(() => Promise.reject(new Error("native bridge down")));
		logger._persist("ERROR", "Boom", "TestCtx", "");

		await new Promise((r) => setTimeout(r, 30));
		process.off("unhandledRejection", onUnhandled);
		logger.setNativeSender(prevSender);

		assert.strictEqual(unhandled, false, "SystemLogger._persist must not cause unhandledRejection");
		assert.strictEqual(logger.isPersisting, false, "SystemLogger.isPersisting must reset after rejection");
	} finally {
		console.error = origErr;
	}
}

async function testPlaylistRendererClipboardFailureSafety() {
	const dom = new JSDOM('<!DOCTYPE html><html><body><div id="list"></div></body></html>');
	global.window = dom.window;
	global.document = dom.window.document;
	global.Node = dom.window.Node;
	global.Element = dom.window.Element;
	let writeTextCalled = false;
	const mockClipboard = {
		writeText: () => {
			writeTextCalled = true;
			return Promise.reject(new Error("Clipboard permission denied"));
		},
	};
	Object.defineProperty(global, "navigator", {
		configurable: true,
		writable: true,
		value: { clipboard: mockClipboard },
	});
	dom.window.navigator.clipboard = mockClipboard;

	window.MPV_INTERNAL = window.MPV_INTERNAL || {};
	window.MPV_INTERNAL.logger = { debug: () => {} };
	require(path.join(ROOT, "utils/domUtils.js"));
	const { PlaylistRenderer } = await import(pathToFileURL(path.join(ROOT, "utils/PlaylistRenderer.js")).href);

	const container = document.getElementById("list");
	const renderer = new PlaylistRenderer(container, {
		prefs: { enableDblclickCopy: true },
		callbacks: {},
	});

	let unhandled = false;
	const onUnhandled = () => { unhandled = true; };
	process.on("unhandledRejection", onUnhandled);

	renderer.render({
		playlist: [{ id: "ep1", title: "Episode 1", url: "https://example.com/1" }],
		isActive: false,
	});

	const titleSpan = container.querySelector(".list-item-title") || container.querySelector(".list-item");
	assert.ok(titleSpan, "Rendered item element should exist");
	titleSpan.dispatchEvent(new dom.window.MouseEvent("dblclick", { bubbles: true }));

	await new Promise((r) => setTimeout(r, 30));
	process.off("unhandledRejection", onUnhandled);

	assert.strictEqual(writeTextCalled, true, "navigator.clipboard.writeText must be called on dblclick");
	assert.strictEqual(unhandled, false, "Clipboard rejection in PlaylistRenderer must be caught");
}

async function testAniListUIFetchReleasesGenerationGuard() {
	const dom = new JSDOM(`<!DOCTYPE html><html><body>
		<div id="panel">
			<button id="btn-anilist-prev"></button>
			<button id="btn-anilist-next"></button>
			<button id="btn-anilist-today">Today</button>
			<div id="anilist-releases-container"></div>
		</div>
	</body></html>`);
	global.window = dom.window;
	global.document = dom.window.document;
	window.MPV_INTERNAL = window.MPV_INTERNAL || {};

	const renderedCalls = [];
	let resolveFirst;
	let resolveSecond;
	let callCount = 0;

	window.MPV_INTERNAL.AniListRenderer = {
		fetchReleases: () => {
			callCount++;
			if (callCount === 1) {
				return new Promise((r) => { resolveFirst = r; });
			}
			return new Promise((r) => { resolveSecond = r; });
		},
		render: (_container, releases, daysOffset) => {
			renderedCalls.push({ releases, daysOffset });
		},
	};

	require(path.join(ROOT, "utils/AniListUI.js"));
	const ui = new window.MPV_INTERNAL.AniListUI(
		{ checkContext: () => true },
		{
			anilistPanelHost: document.getElementById("panel"),
			anilistShadowRoot: document,
			shadowRoot: document,
		}
	);

	const p1 = ui.fetchReleases(false, -1);
	const p2 = ui.fetchReleases(false, 1);

	// Resolve newer request first, then stale older request
	resolveSecond([{ title: "Newer" }]);
	await p2;
	resolveFirst([{ title: "Stale" }]);
	await p1;

	assert.strictEqual(renderedCalls.length, 1, "Only the latest fetchReleases generation should render");
	assert.deepStrictEqual(renderedCalls[0], { releases: [{ title: "Newer" }], daysOffset: 1 });
}

async function testCoreServicesRetryAlarmOnImmediateSyncFailure() {
	const alarmsCreated = [];
	const alarmsCleared = [];
	const storageMap = {};

	global.chrome = {
		runtime: {
			id: "test-ext-id",
			sendMessage: async () => ({}),
			onMessage: { addListener: () => {} },
			onConnect: { addListener: () => {} },
		},
		tabs: {
			query: async () => [],
		},
		storage: {
			local: {
				get: async (keys) => {
					if (typeof keys === "string") return { [keys]: storageMap[keys] };
					return { ...storageMap };
				},
				set: async (obj) => { Object.assign(storageMap, obj); },
				remove: async (k) => { delete storageMap[k]; },
			},
			session: {
				get: async () => ({}),
				set: async () => {},
				remove: async () => {},
			},
			onChanged: { addListener: () => {} },
		},
		alarms: {
			create: (name, opts) => { alarmsCreated.push({ name, opts }); },
			clear: (name) => { alarmsCleared.push(name); },
		},
	};

	const origErr = console.error;
	console.error = () => {};
	try {
		const { nativeLink } = await import(pathToFileURL(path.join(ROOT, "utils/nativeLink.js")).href);
		const origSyncToFile = nativeLink.syncToFile.bind(nativeLink);
		nativeLink.syncToFile = async () => {
			throw new Error("Simulated native host disconnect");
		};

		const coreServices = await import(pathToFileURL(path.join(ROOT, "background/core_services.js")).href);
		coreServices.debouncedSyncToNativeHostFile("Anime", true);

		// Wait for async sync queue & catch block
		await new Promise((r) => setTimeout(r, 40));
		nativeLink.syncToFile = origSyncToFile;

		assert.strictEqual(
			alarmsCreated.some((a) => a.name === "sync-to-native-host"),
			true,
			"Failed immediate sync must schedule sync-to-native-host retry alarm"
		);
	} finally {
		console.error = origErr;
	}
}

async function testPlaybackCanonicalFolderAndEarlyClearCasing() {
	const storageData = {
		folders: {
			Anime: {
				name: "Anime",
				playlist: [{ id: "item1", title: "Ep 1", url: "https://example.com/ep1" }],
			},
		},
		settings: {
			uiPreferences: {
				global: {
					clearOnItemFinish: true,
					clearOnCompletion: "confirm",
				},
			},
		},
	};

	global.chrome = {
		...global.chrome,
		runtime: {
			id: "test-ext-id",
			sendMessage: async () => ({}),
			onMessage: { addListener: () => {} },
		},
		tabs: {
			query: async () => [],
		},
		storage: {
			local: {
				get: async (key) => (key === "mpv_playback_cache" ? { mpv_playback_cache: null } : {}),
				set: async () => {},
				remove: async () => {},
			},
			session: {
				get: async () => ({}),
				set: async () => {},
				remove: async () => {},
			},
			onChanged: { addListener: () => {} },
		},
	};

	const { storage } = await import(pathToFileURL(path.join(ROOT, "background/storage_instance.js")).href);
	storage.get = async () => storageData;
	storage.set = async () => {};

	const { playbackManager } = await import(pathToFileURL(path.join(ROOT, "background/playback_manager.js")).href);
	const playbackHandlers = await import(pathToFileURL(path.join(ROOT, "background/handlers/playback.js")).href);

	// 1. Trigger item_natural_completion with lowercase "anime" when folder is "Anime"
	await playbackHandlers.handleItemNaturalCompletion({
		folderId: "anime",
		itemId: "item1",
	});

	assert.strictEqual(
		playbackManager.earlyClearsInProgress.has("anime"),
		true,
		"earlyClearsInProgress should store normalized lowercase folderId"
	);

	// 2. Trigger mpv_exited with "Anime" (different casing) -> should find and clear it
	await playbackHandlers.handleMpvExited({
		folderId: "Anime",
		returnCode: 0,
	});

	assert.strictEqual(
		playbackManager.earlyClearsInProgress.has("anime"),
		false,
		"handleMpvExited should match and clear earlyClearsInProgress case-insensitively"
	);
}

async function testCrossSideMpvYouTubeRegressionFixes() {
	// 1. commUtils strict YouTube URL checks + /live/ + &si=/&pp= normalization
	const comm = await import(pathToFileURL(path.join(ROOT, "utils/commUtils.module.js")).href);
	assert.strictEqual(comm.isYouTubeUrl("https://notyoutube.com/watch?v=dQw4w9WgXcQ"), false);
	assert.strictEqual(comm.isYouTubeUrl("https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ"), false);
	assert.strictEqual(comm.isYouTubeUrl("https://www.youtube.com/live/dQw4w9WgXcQ"), true);
	assert.strictEqual(comm.getYoutubeId("https://www.youtube.com/live/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
	assert.strictEqual(comm.getYoutubeId("https://www.youtube.com/watch?prev=badbad12345&v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
	assert.strictEqual(
		comm.normalizeYouTubeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=track1&pp=abc&feature=share"),
		"https://www.youtube.com/watch?v=dQw4w9WgXcQ"
	);
	assert.strictEqual(
		comm.normalizeYouTubeUrl("https://www.youtube.com/live/dQw4w9WgXcQ?t=60&si=track9"),
		"https://www.youtube.com/live/dQw4w9WgXcQ"
	);

	// 2. ControllerView Shadow DOM editable guard & shinkuWheelKey guard
	const dom = new JSDOM('<!DOCTYPE html><html><body><div id="movie_player"></div><div id="host"></div></body></html>', {
		url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
	});
	global.window = dom.window;
	global.document = dom.window.document;
	window.MPV_INTERNAL = window.MPV_INTERNAL || {};
	require(path.join(ROOT, "utils/commUtils.js"));
	require(path.join(ROOT, "utils/ControllerView.js"));

	const sentCommands = [];
	const view = new window.MPV_INTERNAL.ControllerView({
		state: {
			state: {
				detectedUrl: null,
				kbAddPlaylist: "Shift+A",
				kbSwitchPlaylist: "Shift+Tab",
				kbToggleController: "ArrowUp",
			},
		},
		ui: { shadowRoot: null },
		pageScraper: { scrapePageDetails: (u) => ({ url: u, title: "Scraped" }) },
		sendCommandToBackground: (action, fid, payload) => sentCommands.push({ action, fid, payload }),
		bridge: { send: (action) => sentCommands.push({ action }) },
	});

	const shadow = document.getElementById("host").attachShadow({ mode: "open" });
	const select = document.createElement("select");
	shadow.appendChild(select);
	select.focus();
	view.handleGlobalKeydown(new dom.window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true, composed: true }));
	assert.strictEqual(sentCommands.length, 0, "handleGlobalKeydown must not fire inside Shadow DOM select");

	const player = document.getElementById("movie_player");
	player.dataset.shinkuWheelKey = "1";
	view.handleGlobalKeydown(new dom.window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
	delete player.dataset.shinkuWheelKey;
	assert.strictEqual(sentCommands.length, 0, "handleGlobalKeydown must ignore shinkuWheelKey synthetic events");
	assert.strictEqual(view.getEffectiveAddUrl(), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");

	// 3. core_services cold-start pendingFullSync preservation (persisted in chrome.storage.local)
	let resolveGet;
	const localPendingState = {
		mpv_pending_sync_state: { pendingFullSync: true, pendingSyncFolders: ["OldFolder"] },
	};
	global.chrome = {
		runtime: { id: "test-ext-id", sendMessage: async () => ({}), onMessage: { addListener: () => {} } },
		tabs: { query: async () => [] },
		storage: {
			local: {
				get: () => new Promise((r) => { resolveGet = () => r(structuredClone(localPendingState)); }),
				set: async (obj) => { Object.assign(localPendingState, structuredClone(obj)); },
				remove: async (k) => { delete localPendingState[k]; },
			},
			session: {
				get: async () => ({}),
				set: async () => {},
				remove: async () => {},
			},
			onChanged: { addListener: () => {} },
		},
		alarms: { create: () => {}, clear: () => {} },
	};
	const coreServices = await import(`${pathToFileURL(path.join(ROOT, "background/core_services.js")).href}?coldstart=${Date.now()}`);
	coreServices.debouncedSyncToNativeHostFile("NewFolder", false);
	resolveGet();
	await new Promise((r) => setTimeout(r, 30));
	assert.strictEqual(localPendingState.mpv_pending_sync_state.pendingFullSync, true, "Cold-start pendingFullSync preserved");
	assert.ok(localPendingState.mpv_pending_sync_state.pendingSyncFolders.includes("OldFolder"));
	assert.ok(localPendingState.mpv_pending_sync_state.pendingSyncFolders.includes("NewFolder"));
}

async function testSleepWakeStalePlaybackReconciliation() {
	const localStore = {
		mpv_playback_cache: {
			folderId: "Anime",
			isRunning: true,
			isLaunching: false,
			timestamp: Date.now() - 60000,
		},
		active_playback_state: {
			folderId: "Anime",
			isRunning: true,
			isLaunching: false,
			sessionIds: ["item1"],
		},
	};
	const sessionStore = {};
	const storageData = {
		folders: {
			Anime: {
				name: "Anime",
				playlist: [{ id: "item1", url: "https://example.com/1", title: "Ep 1" }],
			},
		},
		settings: { uiPreferences: { global: {} } },
	};

	global.chrome = {
		...global.chrome,
		runtime: {
			id: "test-ext-id",
			sendMessage: async () => ({}),
			onMessage: { addListener: () => {} },
		},
		tabs: {
			query: async () => [],
		},
		storage: {
			local: {
				get: async (keys) => {
					if (typeof keys === "string") return { [keys]: localStore[keys] };
					if (Array.isArray(keys)) {
						const out = {};
						for (const k of keys) out[k] = localStore[k];
						return out;
					}
					return { ...localStore };
				},
				set: async (obj) => {
					Object.assign(localStore, obj);
				},
				remove: async (key) => {
					delete localStore[key];
				},
			},
			session: {
				get: async () => ({ ...sessionStore }),
				set: async (obj) => {
					Object.assign(sessionStore, obj);
				},
				remove: async (key) => {
					delete sessionStore[key];
				},
			},
			onChanged: { addListener: () => {} },
		},
	};

	const { storage } = await import(pathToFileURL(path.join(ROOT, "background/storage_instance.js")).href);
	storage.get = async () => storageData;
	storage.set = async () => {};

	const { playbackManager } = await import(pathToFileURL(path.join(ROOT, "background/playback_manager.js")).href);
	const { nativeLink } = await import(pathToFileURL(path.join(ROOT, "utils/nativeLink.js")).href);
	const { getVisualPlaybackState } = await import(pathToFileURL(path.join(ROOT, "background/ui_broadcaster.js")).href);
	const playbackHandlers = await import(pathToFileURL(path.join(ROOT, "background/handlers/playback.js")).href);

	const origIsMpvRunning = nativeLink.isMpvRunning;
	const origGetPlaybackStatus = nativeLink.getPlaybackStatus;

	const seedStaleState = () => {
		localStore.mpv_playback_cache = {
			folderId: "Anime",
			isRunning: true,
			isLaunching: false,
			timestamp: Date.now() - 60000,
		};
		localStore.active_playback_state = {
			folderId: "Anime",
			isRunning: true,
			isLaunching: false,
			sessionIds: ["item1"],
		};
		playbackManager.syncCache = localStore.mpv_playback_cache;
		const session = playbackManager.getSession("Anime");
		session.isPlaying = true;
		return session;
	};

	try {
		// 1. handleSessionRestored with no active session must clear stale sleep/wake state
		const s1 = seedStaleState();
		await playbackHandlers.handleSessionRestored({ action: "session_restored", result: null });
		assert.strictEqual(s1.isPlaying, false, "handleSessionRestored(null) must clear session.isPlaying");
		assert.strictEqual(localStore.mpv_playback_cache, undefined, "handleSessionRestored(null) must remove stale mpv_playback_cache");
		assert.strictEqual(localStore.active_playback_state.isRunning, false, "handleSessionRestored(null) must clear active_playback_state.isRunning");

		// 2. getVisualPlaybackState must honor authoritative native isRunning:false over stale session.isPlaying
		const s2 = seedStaleState();
		nativeLink.getPlaybackStatus = async () => ({ success: true, isRunning: false, isPaused: false });
		const visual = await getVisualPlaybackState("Anime", storageData.folders.Anime.playlist);
		assert.strictEqual(visual.isActive, false, "getVisualPlaybackState must not override native isRunning:false with stale session");
		assert.strictEqual(s2.isPlaying, false, "getVisualPlaybackState must clear stale session.isPlaying");
		assert.strictEqual(localStore.mpv_playback_cache, undefined, "getVisualPlaybackState must clear stale mpv_playback_cache");

		// 3. handleIsMpvRunning must query native host instead of blindly returning stale cache
		const s3 = seedStaleState();
		let nativeQueried = false;
		nativeLink.isMpvRunning = async () => {
			nativeQueried = true;
			return { success: true, isRunning: false, folderId: null };
		};
		const runningRes = await playbackHandlers.handleIsMpvRunning({}, {});
		assert.strictEqual(nativeQueried, true, "handleIsMpvRunning must query nativeLink.isMpvRunning");
		assert.strictEqual(runningRes.isRunning, false, "handleIsMpvRunning must return false when native host says not running");
		assert.strictEqual(s3.isPlaying, false, "handleIsMpvRunning must clear stale session.isPlaying");
		assert.strictEqual(localStore.mpv_playback_cache, undefined, "handleIsMpvRunning must remove stale mpv_playback_cache");

		// 4. handlePlaybackHealthChanged("dead") must clear mpv_playback_cache and session.isPlaying
		const s4 = seedStaleState();
		await playbackHandlers.handlePlaybackHealthChanged({ folderId: "Anime", health: "dead" });
		assert.strictEqual(s4.isPlaying, false, "health=dead must clear session.isPlaying");
		assert.strictEqual(localStore.mpv_playback_cache, undefined, "health=dead must remove mpv_playback_cache");
		assert.strictEqual(localStore.active_playback_state.isRunning, false, "health=dead must set active_playback_state.isRunning=false");
	} finally {
		nativeLink.isMpvRunning = origIsMpvRunning;
		nativeLink.getPlaybackStatus = origGetPlaybackStatus;
	}
}

async function testBackgroundBridgeAuditFixes() {
	// 1. broadcastPlaylistState must not clobber active_playback_state for another running folder
	const localStore = {
		mpv_playback_cache: {
			folderId: "PlayingFolder",
			isRunning: true,
			isLaunching: false,
			sessionIds: ["p1"],
			lastPlayedId: "p1",
		},
		active_playback_state: {
			folderId: "PlayingFolder",
			isRunning: true,
			isLaunching: false,
			sessionIds: ["p1"],
		},
	};
	const tabMessages = [];
	const storageData = {
		folders: {
			PlayingFolder: { playlist: [{ id: "p1", url: "https://example.com/p1", title: "P1" }], lastPlayedId: "p1" },
			IdleFolder: { playlist: [{ id: "i1", url: "https://example.com/i1", title: "I1" }], lastPlayedId: null },
		},
		folderOrder: ["PlayingFolder", "IdleFolder"],
		settings: { lastUsedFolderId: "PlayingFolder", uiPreferences: { global: {} } },
	};

	global.chrome = {
		...global.chrome,
		runtime: {
			id: "test-ext-id",
			sendMessage: async () => ({}),
			onMessage: { addListener: () => {} },
		},
		tabs: {
			query: async () => [{ id: 10 }],
			sendMessage: async (_id, msg) => { tabMessages.push(msg); },
		},
		contextMenus: { removeAll: async () => {}, create: () => {} },
		storage: {
			local: {
				get: async (keys) => {
					if (typeof keys === "string") return { [keys]: localStore[keys] };
					if (Array.isArray(keys)) {
						const out = {};
						for (const k of keys) out[k] = localStore[k];
						return out;
					}
					return { ...localStore };
				},
				set: async (obj) => { Object.assign(localStore, obj); },
				remove: async (k) => { delete localStore[k]; },
			},
			session: {
				get: async () => ({}),
				set: async () => {},
				remove: async () => {},
			},
			onChanged: { addListener: () => {} },
		},
	};

	const { storage } = await import(pathToFileURL(path.join(ROOT, "background/storage_instance.js")).href);
	const origGet = storage.get.bind(storage);
	const origSet = storage.set.bind(storage);
	const { nativeLink } = await import(pathToFileURL(path.join(ROOT, "utils/nativeLink.js")).href);
	const origGetPlaybackStatus = nativeLink.getPlaybackStatus;

	try {
		storage.get = async () => structuredClone(storageData);
		storage.set = async () => {};
		nativeLink.getPlaybackStatus = async () => ({
			success: true,
			isRunning: true,
			folderId: "PlayingFolder",
			isPaused: false,
			sessionIds: ["p1"],
			lastPlayedId: "p1",
		});

		const { playbackManager } = await import(pathToFileURL(path.join(ROOT, "background/playback_manager.js")).href);
		const { broadcastPlaylistState } = await import(pathToFileURL(path.join(ROOT, "background/ui_broadcaster.js")).href);
		await playbackManager.setPlaybackCache(localStore.mpv_playback_cache);

		await broadcastPlaylistState("IdleFolder", storageData.folders.IdleFolder.playlist);
		assert.strictEqual(
			localStore.active_playback_state.folderId,
			"PlayingFolder",
			"broadcastPlaylistState for inactive folder must preserve active folder's active_playback_state",
		);
		assert.strictEqual(localStore.active_playback_state.isRunning, true);
		assert.ok(
			tabMessages.some((m) => m.action === "playlist_dirty" && m.folderId === "IdleFolder"),
			"broadcastPlaylistState must still broadcast playlist_dirty to tabs",
		);

		// 2. PlaybackManager case-insensitive getSession/cleanupSession + setPlaybackCache/clearPlaybackCache
		const sA = playbackManager.getSession("CaseFolder");
		const sB = playbackManager.getSession("casefolder");
		assert.strictEqual(sA, sB, "getSession must resolve existing sessions case-insensitively");
		playbackManager.cleanupSession("CASEFOLDER");
		assert.strictEqual(
			playbackManager.findSessionByFolderId("CaseFolder"),
			null,
			"cleanupSession must delete matched canonical key case-insensitively",
		);

		await playbackManager.clearPlaybackCache();
		assert.strictEqual(playbackManager.syncCache, null, "clearPlaybackCache must clear syncCache");
		assert.strictEqual(localStore.mpv_playback_cache, undefined, "clearPlaybackCache must remove storage cache");

		// 3. handleSwitchPlaylist with <=1 folder must not write storage or broadcast undefined folderId
		let setCalls = 0;
		storage.get = async () => ({
			folders: { OnlyOne: { playlist: [] } },
			folderOrder: ["OnlyOne"],
			settings: { lastUsedFolderId: "OnlyOne", uiPreferences: { global: {} } },
		});
		storage.set = async () => { setCalls++; };
		tabMessages.length = 0;
		const { handleSwitchPlaylist } = await import(pathToFileURL(path.join(ROOT, "background/handlers/ui_state.js")).href);
		const switchRes = await handleSwitchPlaylist({}, {});
		assert.strictEqual(switchRes.success, true);
		assert.strictEqual(switchRes.folderId, undefined);
		assert.strictEqual(setCalls, 0, "handleSwitchPlaylist with <=1 folder must not write storage");
		assert.strictEqual(
			tabMessages.some((m) => m.action === "last_folder_changed"),
			false,
			"handleSwitchPlaylist must not broadcast last_folder_changed when folderId is undefined",
		);
	} finally {
		storage.get = origGet;
		storage.set = origSet;
		nativeLink.getPlaybackStatus = origGetPlaybackStatus;
	}

	// 4. m3u8_scanner cold-wake persistScannerState must wait for scannerInitPromise
	let resolveScannerGet;
	const scannerSession = {
		m3u8_scanner_state: {
			detectedUrlsState: { 1: "https://example.com/old.m3u8" },
			lastDetectedUrls: { 1: { url: "https://example.com/old.m3u8", timestamp: Date.now() } },
		},
	};
	global.chrome = {
		...global.chrome,
		storage: {
			...global.chrome.storage,
			session: {
				get: () => new Promise((r) => { resolveScannerGet = () => r(structuredClone(scannerSession)); }),
				set: async (obj) => { Object.assign(scannerSession, structuredClone(obj)); },
				remove: async (k) => { delete scannerSession[k]; },
			},
		},
	};
	const scannerMod = await import(`${pathToFileURL(path.join(ROOT, "background/handlers/m3u8_scanner.js")).href}?coldwake=${Date.now()}`);
	scannerMod.handleUpdateDetectedUrlForTab(2, "https://example.com/new.m3u8");
	// Before scannerInitPromise resolves, persisted state must still have tab 1
	assert.strictEqual(scannerSession.m3u8_scanner_state.detectedUrlsState["1"], "https://example.com/old.m3u8");
	resolveScannerGet();
	await scannerMod.scannerInitPromise;
	await new Promise((r) => setTimeout(r, 20));
	assert.strictEqual(scannerSession.m3u8_scanner_state.detectedUrlsState["1"], "https://example.com/old.m3u8");
	assert.strictEqual(scannerSession.m3u8_scanner_state.detectedUrlsState["2"], "https://example.com/new.m3u8");
}

async function testStoragePartialSaveCacheIsolation() {
	const localStore = {
		mpv_storage_version: 2,
		mpv_camel_migrated: true,
		mpv_settings: { lastUsedFolderId: "FolderA", uiPreferences: { global: {}, domains: {} } },
		mpv_folder_index: ["FolderA", "FolderB"],
		mpv_folder_data_FolderA: {
			playlist: [{ id: "a1", url: "https://example.com/a1", title: "A1" }],
			lastPlayedId: null,
		},
		mpv_folder_data_FolderB: {
			playlist: [{ id: "b1", url: "https://example.com/b1", title: "B1" }],
			lastPlayedId: null,
		},
	};

	global.chrome = {
		...global.chrome,
		storage: {
			...global.chrome.storage,
			local: {
				get: async (keys) => {
					if (typeof keys === "string") return { [keys]: localStore[keys] };
					if (Array.isArray(keys)) {
						const out = {};
						for (const k of keys) out[k] = localStore[k];
						return out;
					}
					return { ...localStore };
				},
				set: async (obj) => {
					Object.assign(localStore, structuredClone(obj));
				},
				remove: async (keys) => {
					const arr = Array.isArray(keys) ? keys : [keys];
					for (const k of arr) delete localStore[k];
				},
			},
		},
	};

	const { StorageManager } = await import(pathToFileURL(path.join(ROOT, "utils/storageManager.js")).href);
	const sm = new StorageManager("mpv_playlist_data", null);

	// Populate _cache and capture a stale snapshot before FolderB mutates
	const staleSnapshot = await sm.get();
	const freshForB = await sm.get();
	freshForB.folders.FolderB.playlist.push({ id: "b2", url: "https://example.com/b2", title: "B2" });
	await sm.set(freshForB, "FolderB");

	// Save FolderA using the stale snapshot (which still only has b1 in FolderB)
	staleSnapshot.folders.FolderA.playlist.push({ id: "a2", url: "https://example.com/a2", title: "A2" });
	await sm.set(staleSnapshot, "FolderA");

	const cached = await sm.get();
	assert.strictEqual(
		cached.folders.FolderA.playlist.length,
		2,
		"Partial save of FolderA must update FolderA in _cache",
	);
	assert.strictEqual(
		cached.folders.FolderB.playlist.length,
		2,
		"Partial save of FolderA must not clobber FolderB in _cache with stale snapshot",
	);
	assert.strictEqual(cached.folders.FolderB.playlist[1].id, "b2");
}

async function testSecurityTrailingDotFqdnSsrf() {
	const { isSafeUrl } = await import(pathToFileURL(path.join(ROOT, "utils/security.module.js")).href);
	assert.strictEqual(isSafeUrl("http://localhost."), false, "localhost. must be blocked");
	assert.strictEqual(isSafeUrl("http://localhost..."), false, "localhost... must be blocked");
	assert.strictEqual(isSafeUrl("http://metadata.google.internal."), false, "metadata.google.internal. must be blocked");
	assert.strictEqual(isSafeUrl("http://foo.localhost."), false, "foo.localhost. must be blocked");
	assert.strictEqual(isSafeUrl("http://printer.local."), false, "printer.local. must be blocked");
	assert.strictEqual(isSafeUrl("https://example.com."), true, "Public trailing-dot FQDN should remain allowed");
}

async function testAnilistInFlightDeduplication() {
	const { storage } = await import(pathToFileURL(path.join(ROOT, "background/storage_instance.js")).href);
	const { nativeLink } = await import(pathToFileURL(path.join(ROOT, "utils/nativeLink.js")).href);
	const { handleGetAnilistReleases } = await import(
		pathToFileURL(path.join(ROOT, "background/handlers/dependency_anilist.js")).href
	);

	const origGet = storage.get.bind(storage);
	const origGetReleases = nativeLink.getAnilistReleases;
	let nativeCalls = 0;
	let resolveNative;

	try {
		storage.get = async () => ({
			folders: {},
			settings: { uiPreferences: { global: { disableAnilistCache: false } } },
		});
		nativeLink.getAnilistReleases = () => {
			nativeCalls++;
			return new Promise((resolve) => {
				resolveNative = resolve;
			});
		};

		const p1 = handleGetAnilistReleases({ days: 0, force: false }, {});
		const p2 = handleGetAnilistReleases({ days: 0, force: false }, {});
		// Yield a tick so both callers enter the handler
		await new Promise((r) => setTimeout(r, 10));

		const payload = { success: true, output: [{ title: "Test Anime" }] };
		resolveNative(payload);

		const [r1, r2] = await Promise.all([p1, p2]);
		assert.strictEqual(nativeCalls, 1, "Concurrent identical AniList requests must share one native call");
		assert.deepStrictEqual(r1.output, [{ title: "Test Anime" }], "First caller must receive real output");
		assert.deepStrictEqual(r2.output, [{ title: "Test Anime" }], "Second caller must receive real output");
	} finally {
		storage.get = origGet;
		nativeLink.getAnilistReleases = origGetReleases;
	}
}

async function testSystemLoggerConcurrentAsyncPersist() {
	const { logger } = await import(
		`${pathToFileURL(path.join(ROOT, "utils/SystemLogger.module.js")).href}?concurrent=${Date.now()}`
	);
	const prevSender = logger.nativeSender;
	const sent = [];
	const resolvers = [];

	try {
		logger.isPersisting = false;
		logger.logCounts.clear();
		logger.globalLogCount = 0;
		logger.globalWindowStart = 0;

		logger.setNativeSender((payload) => {
			sent.push(payload);
			return new Promise((resolve) => {
				resolvers.push(resolve);
			});
		});

		// Fire two distinct ERROR logs concurrently before the first promise resolves
		logger._persist("ERROR", "Concurrent Error 1", "Ctx1", "");
		logger._persist("ERROR", "Concurrent Error 2", "Ctx2", "");

		assert.strictEqual(
			sent.length,
			2,
			"SystemLogger._persist must not drop concurrent logs while an async nativeSender call is in flight",
		);
		assert.strictEqual(sent[0].message, "Concurrent Error 1");
		assert.strictEqual(sent[1].message, "Concurrent Error 2");
		assert.strictEqual(logger.isPersisting, false);

		resolvers.forEach((r) => r());

		// Verify synchronous re-entrancy is still guarded
		const syncSent = [];
		logger.setNativeSender((payload) => {
			syncSent.push(payload);
			logger._persist("ERROR", "Recursive Sync Error", "CtxRec", "");
			return Promise.resolve();
		});
		logger._persist("ERROR", "Outer Sync Error", "CtxOuter", "");
		assert.strictEqual(syncSent.length, 1, "Synchronous re-entrant _persist call must still be guarded");
	} finally {
		logger.setNativeSender(prevSender);
	}
}

async function testSsrfIngestionAndScannerBlocks() {
	const { isSafeUrl } = await import(pathToFileURL(path.join(ROOT, "utils/security.module.js")).href);
	const { processPlaylistItem } = await import(pathToFileURL(path.join(ROOT, "utils/item_processor.js")).href);
	const { findM3u8InUrl } = await import(pathToFileURL(path.join(ROOT, "background/handlers/m3u8_scanner.js")).href);

	// Section 1.3 IPv4 & IPv6 SSRF parity
	assert.strictEqual(isSafeUrl("udp://255.255.255.255:1234"), false, "Broadcast UDP must be blocked");
	assert.strictEqual(isSafeUrl("udp://240.0.0.1:1234"), false, "Class E UDP must be blocked");
	assert.strictEqual(isSafeUrl("udp://224.0.0.1:1234"), true, "Multicast UDP should remain allowed");
	assert.strictEqual(isSafeUrl("http://192.0.0.1/"), false, "192.0.0.0/24 must be blocked");
	assert.strictEqual(isSafeUrl("http://198.18.0.1/"), false, "198.18.0.0/15 must be blocked");
	assert.strictEqual(isSafeUrl("http://[::127.0.0.1]/"), false, "IPv4-compatible IPv6 must be blocked");
	assert.strictEqual(isSafeUrl("http://[64:ff9b::127.0.0.1]/"), false, "NAT64 IPv6 must be blocked");
	assert.strictEqual(isSafeUrl("http://[2002:7f00:1::]/"), false, "6to4 IPv6 must be blocked");
	assert.strictEqual(isSafeUrl("http://[2001:db8::1]/"), false, "Documentation IPv6 must be blocked");
	assert.strictEqual(isSafeUrl("http://[2001:0::1]/"), false, "Teredo IPv6 must be blocked");

	// processPlaylistItem must reject SSRF private/loopback URLs
	assert.strictEqual(processPlaylistItem("http://127.0.0.1:8080/video.mp4"), null);
	assert.strictEqual(processPlaylistItem({ url: "http://169.254.169.254/latest/meta-data", title: "Meta" }), null);
	assert.strictEqual(processPlaylistItem("http://[64:ff9b::127.0.0.1]/a.mp4"), null);
	assert.strictEqual(processPlaylistItem("file:///home/user/movie.mkv", { webOnly: true }), null);
	assert.ok(processPlaylistItem("file:///home/user/movie.mkv"), "Local file:// remains valid when webOnly is false");
	assert.ok(processPlaylistItem("https://example.com/video.mp4"), "Public HTTPS URL remains valid");

	// findM3u8InUrl must reject unsafe targets BEFORE creating a scanner window
	let windowCreated = false;
	global.chrome = {
		...global.chrome,
		windows: {
			create: async () => {
				windowCreated = true;
				return { tabs: [{ id: 1, windowId: 1 }] };
			},
			remove: async () => {},
		},
	};
	await assert.rejects(() => findM3u8InUrl("http://127.0.0.1:8080/admin", null), /Security Block/);
	await assert.rejects(() => findM3u8InUrl("file:///etc/passwd", null), /Security Block/);
	assert.strictEqual(windowCreated, false, "Scanner must not open popup window for SSRF target");
}

async function testPlaybackStorageLockingAndResumeFlush() {
	const localStore = {
		mpv_storage_version: 2,
		mpv_camel_migrated: true,
		mpv_settings: {
			lastUsedFolderId: "Anime",
			uiPreferences: { global: { autoAppendOnAdd: false, duplicateUrlBehavior: "always" }, domains: {} },
		},
		mpv_folder_index: ["Anime"],
		mpv_folder_data_Anime: {
			playlist: [
				{
					id: "ep1",
					url: "https://example.com/ep1.mp4",
					title: "Ep 1",
					resumeTime: 0,
					lastModified: 1000,
					currentlyPlaying: false,
					watched: false,
					markedAsWatched: false,
				},
			],
			lastPlayedId: null,
		},
	};

	global.chrome = {
		...global.chrome,
		runtime: { id: "test-ext-id", sendMessage: async () => ({}), onMessage: { addListener: () => {} } },
		tabs: { query: async () => [], sendMessage: async () => ({}) },
		alarms: { create: () => {}, clear: async () => true },
		storage: {
			local: {
				get: async (keys) => {
					if (keys === null) return structuredClone(localStore);
					if (typeof keys === "string") return { [keys]: structuredClone(localStore[keys]) };
					if (Array.isArray(keys)) {
						const out = {};
						for (const k of keys) if (Object.hasOwn(localStore, k)) out[k] = structuredClone(localStore[k]);
						return out;
					}
					return structuredClone(localStore);
				},
				set: async (obj) => {
					for (const [k, v] of Object.entries(obj)) localStore[k] = structuredClone(v);
				},
				remove: async (keys) => {
					const arr = Array.isArray(keys) ? keys : [keys];
					for (const k of arr) delete localStore[k];
				},
			},
			session: {
				get: async () => ({}),
				set: async () => {},
				remove: async () => {},
			},
			onChanged: { addListener: () => {} },
		},
	};

	const { storage } = await import(pathToFileURL(path.join(ROOT, "background/storage_instance.js")).href);
	const origGet = storage.get.bind(storage);
	const origSet = storage.set.bind(storage);
	const { nativeLink } = await import(pathToFileURL(path.join(ROOT, "utils/nativeLink.js")).href);
	const origGetPlaybackStatus = nativeLink.getPlaybackStatus;
	const origSyncToFile = nativeLink.syncToFile;

	try {
		storage._cache = null;
		storage._initComplete = true;
		storage.get = origGet;
		storage.set = origSet;
		nativeLink.getPlaybackStatus = async () => ({ success: true, isRunning: true, folderId: "Anime", sessionIds: ["ep1"] });
		nativeLink.syncToFile = async () => ({ success: true });

		const playback = await import(pathToFileURL(path.join(ROOT, "background/handlers/playback.js")).href);
		playback.clearResumeTimeThrottle();

		// 1. Simulate simultaneous playlist item add + handlePlaybackStatusChanged + handleUpdateItemResumeTime
		const concurrentAdd = storage.withLock(async () => {
			const data = await storage.get(true);
			await new Promise((r) => setTimeout(r, 15));
			data.folders.Anime.playlist.push({
				id: "ep2",
				url: "https://example.com/ep2.mp4",
				title: "Ep 2",
				resumeTime: 0,
				lastModified: Date.now(),
			});
			await storage.set(data, "Anime");
		});

		const statusUpdate = playback.handlePlaybackStatusChanged({
			folderId: "Anime",
			isPaused: false,
			isIdle: false,
			lastPlayedId: "ep1",
			sessionIds: ["ep1"],
		});

		const firstResumeTs = Date.now() + 10;
		const resumeWrite1 = playback.handleUpdateItemResumeTime({
			folderId: "Anime",
			itemId: "ep1",
			resumeTime: 45.5,
			lastModified: firstResumeTs,
		});

		await Promise.all([concurrentAdd, statusUpdate, resumeWrite1]);

		const afterFirst = await storage.get(true);
		assert.strictEqual(afterFirst.folders.Anime.playlist.length, 2, "Concurrent add must not be clobbered by playback status/resume updates");
		assert.strictEqual(afterFirst.folders.Anime.playlist[0].resumeTime, 45.5);

		// 2. Within 10s throttle window, send a new resumeTime then pause -> must immediately flush trailing resumeTime
		const trailingTs = firstResumeTs + 2000;
		await playback.handleUpdateItemResumeTime({
			folderId: "Anime",
			itemId: "ep1",
			resumeTime: 92.25,
			lastModified: trailingTs,
		});
		// Before pause, throttled value is pending (not yet written)
		const beforePause = await storage.get(true);
		assert.strictEqual(beforePause.folders.Anime.playlist[0].resumeTime, 45.5);

		await playback.handlePlaybackStatusChanged({
			folderId: "Anime",
			isPaused: true,
			isIdle: false,
			lastPlayedId: "ep1",
			sessionIds: ["ep1"],
		});
		const afterPause = await storage.get(true);
		assert.strictEqual(
			afterPause.folders.Anime.playlist[0].resumeTime,
			92.25,
			"Pause within 10s throttle window must immediately flush pending resume timestamp",
		);

		// 3. handleSessionRestored LWW guard: stale diskItem.lastModified must NOT overwrite fresher browser resumeTime
		await playback.handleSessionRestored({
			wasStale: false,
			folderId: "Anime",
			lastPlayedId: "ep1",
			playlist: [{ id: "ep1", resumeTime: 10.0, lastModified: 500 }],
		});
		const afterStaleRestore = await storage.get(true);
		assert.strictEqual(
			afterStaleRestore.folders.Anime.playlist[0].resumeTime,
			92.25,
			"Stale disk resumeTime must not overwrite fresher browser resumeTime",
		);
		playback.clearResumeTimeThrottle();
	} finally {
		storage.get = origGet;
		storage.set = origSet;
		nativeLink.getPlaybackStatus = origGetPlaybackStatus;
		nativeLink.syncToFile = origSyncToFile;
	}
}

async function testUiStatePrototypeGuardsAndPrivilegeBoundaries() {
	const mockData = {
		folders: { Default: { playlist: [] } },
		folderOrder: ["Default"],
		settings: {
			lastUsedFolderId: "Default",
			uiPreferences: {
				global: { mode: "full", logVisible: true, mpvPath: "/usr/bin/mpv", restrictedDomains: [] },
				domains: {},
			},
		},
	};
	const tabsBroadcasts = [];
	global.chrome = {
		...global.chrome,
		runtime: { id: "test-ext-id", sendMessage: async () => ({}), onMessage: { addListener: () => {} } },
		tabs: {
			get: async (tabId) => {
				if (tabId === 501) return { id: 501, url: "http://__proto__/evil" };
				return { id: tabId, url: "https://example.com/watch" };
			},
			query: async () => [],
			sendMessage: async (_id, msg) => { tabsBroadcasts.push(msg); },
		},
		contextMenus: { removeAll: async () => {}, create: () => {} },
		storage: {
			local: {
				get: async () => ({ mpv_native_prefs_hydrated: true }),
				set: async () => {},
				remove: async () => {},
			},
			session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
			onChanged: { addListener: () => {} },
		},
	};

	const { storage } = await import(pathToFileURL(path.join(ROOT, "background/storage_instance.js")).href);
	const origGet = storage.get.bind(storage);
	const origSet = storage.set.bind(storage);
	const { nativeLink } = await import(pathToFileURL(path.join(ROOT, "utils/nativeLink.js")).href);
	const origSetPrefs = nativeLink.setUiPreferences;

	try {
		storage.get = async () => mockData;
		storage.set = async () => {};
		nativeLink.setUiPreferences = async () => ({ success: true });

		const uiState = await import(pathToFileURL(path.join(ROOT, "background/handlers/ui_state.js")).href);

		// 1. http://__proto__/ must not pollute Object.prototype.minimized
		await uiState.handleSetMinimizedState({ minimized: true, tabId: 501 }, {});
		assert.strictEqual(({}).minimized, undefined, "domains['__proto__'] must not pollute Object.prototype");
		assert.strictEqual(Object.hasOwn(mockData.settings.uiPreferences.domains, "__proto__"), false);

		// 2. Content script caller (sender.tab present) cannot mutate mpvPath or restrictedDomains
		await uiState.handleSetUiPreferences(
			{
				preferences: {
					mpvPath: "/tmp/evil",
					restrictedDomains: ["evil.com"],
					ytdlpUpdateBehavior: "auto",
					logVisible: false,
					minimized: true,
				},
			},
			{ tab: { id: 10, url: "https://example.com/page" }, origin: "https://example.com" },
		);
		assert.strictEqual(mockData.settings.uiPreferences.global.mpvPath, "/usr/bin/mpv", "Content script must not mutate mpvPath");
		assert.deepStrictEqual(mockData.settings.uiPreferences.global.restrictedDomains, [], "Content script must not mutate restrictedDomains");
		assert.strictEqual(mockData.settings.uiPreferences.global.logVisible, false, "Content script may still update allowed UI keys");
		assert.strictEqual(mockData.settings.uiPreferences.domains["example.com"].minimized, true, "Content script may still update own domain prefs");

		// 3. Section 5.3: handleReportPageUrl normalizes YouTube /shorts/ and /live/ URLs
		const scanner = await import(pathToFileURL(path.join(ROOT, "background/handlers/m3u8_scanner.js")).href);
		await uiState.handleReportPageUrl(
			{ url: "https://www.youtube.com/shorts/dQw4w9WgXcQ?si=track123&t=5" },
			{ tab: { id: 777 } },
		);
		assert.strictEqual(
			await scanner.handleGetDetectedUrlForTab(777),
			"https://www.youtube.com/shorts/dQw4w9WgXcQ",
			"handleReportPageUrl must normalize YouTube /shorts/ URLs",
		);
		await uiState.handleReportPageUrl(
			{ url: "https://www.youtube.com/live/dQw4w9WgXcQ?pp=abc&t=12" },
			{ tab: { id: 778 } },
		);
		assert.strictEqual(
			await scanner.handleGetDetectedUrlForTab(778),
			"https://www.youtube.com/live/dQw4w9WgXcQ",
			"handleReportPageUrl must normalize YouTube /live/ URLs",
		);
	} finally {
		storage.get = origGet;
		storage.set = origSet;
		nativeLink.setUiPreferences = origSetPrefs;
	}
}

async function testModuleAuditFixes() {
	// 1. debounce.cancel()
	const comm = await import(pathToFileURL(path.join(ROOT, "utils/commUtils.module.js")).href);
	let fired = false;
	const deb = comm.debounce(() => { fired = true; }, 20);
	deb();
	assert.strictEqual(typeof deb.cancel, "function", "debounce must return a function with .cancel()");
	deb.cancel();
	await new Promise((r) => setTimeout(r, 40));
	assert.strictEqual(fired, false, "debounce.cancel() must prevent execution");

	// 2. SystemLogger unprefixed throttling & bounded 200-entry Map
	const { logger } = await import(`${pathToFileURL(path.join(ROOT, "utils/SystemLogger.module.js")).href}?bounded=${Date.now()}`);
	const prevSender = logger.nativeSender;
	const sent = [];
	try {
		logger.logCounts.clear();
		logger.globalLogCount = 0;
		logger.globalWindowStart = 0;
		logger.setNativeSender((p) => { sent.push(p); return Promise.resolve(); });
		// Send 15 errors with identical unprefixed message but distinct requestIds -> must throttle at 10
		for (let i = 0; i < 15; i++) {
			logger.error("Same underlying failure", { requestId: `req_${i}` });
		}
		assert.strictEqual(sent.length, 9, "SystemLogger must throttle identical unprefixed messages across distinct requestIds");

		// Insert >250 unique keys -> bounded Map must stay <= 200
		logger.logCounts.clear();
		for (let i = 0; i < 250; i++) {
			logger.globalLogCount = 0;
			logger._shouldThrottle(`unique_msg_${i}`);
		}
		assert.ok(logger.logCounts.size <= 200, `logCounts Map must stay bounded at <= 200 (got ${logger.logCounts.size})`);
	} finally {
		logger.setNativeSender(prevSender);
	}

	// 3. domUtils.module.js FIFO popup confirm queue, _closeModal hook, confirmStacked null return
	const dom = new JSDOM(`<!DOCTYPE html><html><body>
		<div id="popup-confirmation-modal" style="display:none">
			<p id="popup-msg"></p>
			<button id="popup-ok">OK</button>
			<button id="popup-cancel">Cancel</button>
		</div>
	</body></html>`);
	const prevWin = global.window;
	const prevDoc = global.document;
	global.window = dom.window;
	global.document = dom.window.document;
	try {
		const { domUtils } = await import(`${pathToFileURL(path.join(ROOT, "utils/domUtils.module.js")).href}?fifo=${Date.now()}`);
		const opts = { modalId: "popup-confirmation-modal", messageId: "popup-msg", confirmId: "popup-ok", cancelId: "popup-cancel" };
		const pFirst = domUtils.confirm("First?", opts);
		const pSecond = domUtils.confirm("Second?", opts);
		assert.strictEqual(document.getElementById("popup-msg").textContent, "First?", "FIFO queue must display first modal first");
		document.getElementById("popup-ok").click();
		assert.strictEqual(await pFirst, true);
		assert.strictEqual(document.getElementById("popup-msg").textContent, "Second?", "FIFO queue must advance to second modal");
		document.getElementById("popup-cancel").click();
		assert.strictEqual(await pSecond, false);

		// confirmStacked returns null for non-matching folderId & attaches _closeModal
		const pStack = domUtils.confirmStacked("FolderA", "Clear A?", { id: 1 });
		const host = document.getElementById("mpv-page-level-modal-host");
		assert.strictEqual(typeof host._closeModal, "function", "_closeModal cleanup hook must be attached");
		const nonMatch = await domUtils.confirmStacked("FolderB", "Clear B?", { id: 2 });
		assert.strictEqual(nonMatch, null, "confirmStacked must return null when another folder modal is open");
		host._closeModal(false);
		assert.strictEqual(await pStack, false);
		assert.strictEqual(document.getElementById("mpv-page-level-modal-host"), null);
	} finally {
		global.window = prevWin;
		global.document = prevDoc;
	}

	// 4. import_export shinkuLibrary thumbnail/url validation & 1000-entry cap
	const ytLocalStore = { shinkuExtensionSettings: {}, shinkuLibrary: {} };
	global.chrome = {
		...global.chrome,
		runtime: { id: "test-ext-id", sendMessage: async () => ({}), getManifest: () => ({ version: "1.0.0" }) },
		storage: {
			local: {
				get: async (keys) => {
					const out = {};
					const arr = Array.isArray(keys) ? keys : [keys];
					for (const k of arr) out[k] = structuredClone(ytLocalStore[k]);
					return out;
				},
				set: async (obj) => { Object.assign(ytLocalStore, structuredClone(obj)); },
				remove: async () => {},
			},
			session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
			onChanged: { addListener: () => {} },
		},
		tabs: { query: async () => [] },
		contextMenus: { removeAll: async () => {}, create: () => {} },
	};
	const { handleImportFromFile } = await import(pathToFileURL(path.join(ROOT, "background/handlers/import_export.js")).href);
	const { nativeLink } = await import(pathToFileURL(path.join(ROOT, "utils/nativeLink.js")).href);
	const { storage } = await import(pathToFileURL(path.join(ROOT, "background/storage_instance.js")).href);
	const origCall = nativeLink.call.bind(nativeLink);
	const origGet = storage.get.bind(storage);
	const origSet = storage.set.bind(storage);
	const origRuntimeSend = global.chrome.runtime.sendMessage;
	try {
		const bigLibrary = {
			goodVid0001: {
				title: "Good",
				url: "https://www.youtube.com/watch?v=goodVid0001",
				thumbnail: "https://i.ytimg.com/vi/goodVid0001/hqdefault.jpg",
				updatedAt: 9999999,
			},
			badFields01: {
				title: "Evil Fields",
				url: "https://evil.example.com/phish",
				thumbnail: "https://evil.example.com/tracker.png",
				updatedAt: 9999998,
			},
		};
		for (let i = 0; i < 1010; i++) {
			bigLibrary[`vid_${i}`] = {
				title: `V${i}`,
				url: `https://youtu.be/vid_${i}`,
				thumbnail: `https://i9.ytimg.com/vi/vid_${i}/hq.jpg`,
				done: i < 50,
				updatedAt: i,
			};
		}
		storage.get = async () => storage._getDefaultData();
		storage.set = async () => {};
		global.chrome.runtime.sendMessage = (_msg, cb) => {
			if (typeof cb === "function") cb({ confirmed: true });
		};
		nativeLink.call = async (action) => {
			if (action === "import_from_file") {
				return {
					success: true,
					data: {
						type: "mpv_playlist_organizer_settings",
						settings: {},
						youtubeTools: { library: bigLibrary },
					},
				};
			}
			return { success: true };
		};
		const res = await handleImportFromFile({ filename: "settings.json" }, {});
		assert.strictEqual(res.success, true);
		const importedLib = ytLocalStore.shinkuLibrary;
		assert.ok(Object.keys(importedLib).length <= 1000, "shinkuLibrary must be capped at 1000 entries");
		assert.strictEqual(importedLib.goodVid0001.thumbnail, "https://i.ytimg.com/vi/goodVid0001/hqdefault.jpg");
		assert.strictEqual(importedLib.goodVid0001.url, "https://www.youtube.com/watch?v=goodVid0001");
		assert.strictEqual(importedLib.badFields01.thumbnail, undefined, "Non-ytimg thumbnail must be stripped");
		assert.strictEqual(importedLib.badFields01.url, undefined, "Non-YouTube URL must be stripped");
	} finally {
		nativeLink.call = origCall;
		storage.get = origGet;
		storage.set = origSet;
		global.chrome.runtime.sendMessage = origRuntimeSend;
	}
}

async function main() {
	await testSystemLoggerPersistRejectionSafety();
	await testPlaylistRendererClipboardFailureSafety();
	await testAniListUIFetchReleasesGenerationGuard();
	await testCoreServicesRetryAlarmOnImmediateSyncFailure();
	await testPlaybackCanonicalFolderAndEarlyClearCasing();
	await testCrossSideMpvYouTubeRegressionFixes();
	await testSleepWakeStalePlaybackReconciliation();
	await testBackgroundBridgeAuditFixes();
	await testStoragePartialSaveCacheIsolation();
	await testSecurityTrailingDotFqdnSsrf();
	await testAnilistInFlightDeduplication();
	await testSystemLoggerConcurrentAsyncPersist();
	await testSsrfIngestionAndScannerBlocks();
	await testPlaybackStorageLockingAndResumeFlush();
	await testUiStatePrototypeGuardsAndPrivilegeBoundaries();
	await testModuleAuditFixes();
	console.log("All resilience fix tests passed!");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
