/**
 * Regression tests for background/handlers/playback.js:
 * - handleItemNaturalCompletion directional clear + ignoreItemId preservation
 * - handleClearPlaylistConfirmation({ confirmed: true }) active-item protection via filterActiveItem
 * - handleClearPlaylistConfirmation({ confirmed: false }) session cleanup & playlist re-broadcast
 */
const assert = require("node:assert").strict;
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.join(__dirname, "../..");

function installChromeMock() {
	const localStore = {};
	const sessionStore = {};
	const sentTabMessages = [];

	const makeStorageArea = (backing) => ({
		get: async (keys) => {
			if (typeof keys === "string") {
				return { [keys]: backing[keys] };
			}
			if (Array.isArray(keys)) {
				const out = {};
				for (const k of keys) out[k] = backing[k];
				return out;
			}
			return { ...backing };
		},
		set: async (obj) => {
			Object.assign(backing, obj);
		},
		remove: async (keys) => {
			for (const k of Array.isArray(keys) ? keys : [keys]) {
				delete backing[k];
			}
		},
	});

	global.chrome = {
		runtime: {
			id: "test-ext-id",
			sendMessage: async () => ({ success: true }),
			onMessage: { addListener: () => {}, removeListener: () => {} },
			connectNative: () => ({
				onMessage: { addListener: () => {} },
				onDisconnect: { addListener: () => {} },
				postMessage: () => {},
				disconnect: () => {},
			}),
			getManifest: () => ({ version: "1.0.0" }),
		},
		storage: {
			local: makeStorageArea(localStore),
			session: makeStorageArea(sessionStore),
			onChanged: { addListener: () => {}, removeListener: () => {} },
		},
		tabs: {
			query: async () => [{ id: 42, active: true }],
			sendMessage: async (tabId, msg) => {
				sentTabMessages.push({ tabId, msg });
				return { success: true };
			},
		},
		alarms: {
			create: () => {},
			clear: async () => true,
		},
		contextMenus: {
			removeAll: (cb) => {
				if (typeof cb === "function") cb();
			},
			create: () => {},
			onClicked: { addListener: () => {} },
		},
	};

	return { localStore, sessionStore, sentTabMessages };
}

async function runTests() {
	const { localStore, sentTabMessages } = installChromeMock();

	const { storage } = await import(pathToFileURL(path.join(ROOT, "background/storage_instance.js")).href);
	const { playbackManager } = await import(pathToFileURL(path.join(ROOT, "background/playback_manager.js")).href);
	const { nativeLink } = await import(pathToFileURL(path.join(ROOT, "utils/nativeLink.js")).href);
	const {
		handleItemNaturalCompletion,
		handleClearPlaylistConfirmation,
		handleMpvQuitting,
		handleMpvExited,
	} = await import(pathToFileURL(path.join(ROOT, "background/handlers/playback.js")).href);

	await playbackManager.initPromise;

	let mockData = null;
	const origGet = storage.get.bind(storage);
	const origSet = storage.set.bind(storage);
	const origWithLock = storage.withLock.bind(storage);
	const origGetPlaybackStatus = nativeLink.getPlaybackStatus.bind(nativeLink);
	const origCall = nativeLink.call.bind(nativeLink);

	let mockPlaybackStatus = {
		success: true,
		isRunning: true,
		folderId: "Anime",
		lastPlayedId: "ep3",
		sessionIds: ["ep1", "ep2", "ep3", "ep4"],
	};
	const nativeCalls = [];

	storage.get = async () => mockData;
	storage.set = async (updated) => {
		mockData = updated;
	};
	storage.withLock = async (fn) => fn();
	nativeLink.getPlaybackStatus = async () => ({ ...mockPlaybackStatus });
	nativeLink.call = async (action, payload) => {
		nativeCalls.push({ action, payload });
		return { success: true };
	};

	try {
		// 1. handleItemNaturalCompletion (clearMode: "yes", clearOnItemFinish: true):
		//    Clears finished item (ignoreItemId) AND preceding manually-marked items (markedAsWatched),
		//    leaving items merely flagged `watched` (30s threshold) and later items untouched.
		mockData = {
			folders: {
				Anime: {
					lastPlayedId: "ep3",
					playlist: [
						{ id: "ep1", title: "Ep 1", url: "https://example.com/1", watched: true },
						{ id: "ep2", title: "Ep 2", url: "https://example.com/2", markedAsWatched: true },
						{ id: "ep3", title: "Ep 3", url: "https://example.com/3", watched: false },
						{ id: "ep4", title: "Ep 4", url: "https://example.com/4", watched: true },
					],
				},
			},
			folderOrder: ["Anime"],
			settings: {
				uiPreferences: {
					global: {
						clearOnCompletion: "yes",
						clearOnItemFinish: true,
						liveRemoval: true,
					},
					domains: {},
				},
			},
		};
		mockPlaybackStatus = {
			success: true,
			isRunning: true,
			folderId: "Anime",
			lastPlayedId: "ep3",
			sessionIds: ["ep1", "ep2", "ep3", "ep4"],
		};
		localStore.mpv_playback_cache = {
			folderId: "Anime",
			isRunning: true,
			isIdle: false,
			lastPlayedId: "ep3",
			sessionIds: ["ep1", "ep2", "ep3", "ep4"],
		};

		await handleItemNaturalCompletion({ folderId: "Anime", itemId: "ep3" });

		assert.deepStrictEqual(
			mockData.folders.Anime.playlist.map((i) => i.id),
			["ep1", "ep4"],
			"Directional clear must remove finished item (ep3) and preceding markedAsWatched item (ep2), keeping skipped 30s-watched item (ep1) and later item (ep4)",
		);
		assert.strictEqual(
			playbackManager.hasEarlyClear("Anime"),
			false,
			"clearMode 'yes' must clear earlyClearsInProgress after completing",
		);
		console.log("  [OK] handleItemNaturalCompletion directional clear + ignoreItemId");

		// 2. handleClearPlaylistConfirmation({ confirmed: true }):
		//    filterActiveItem strips the currently active item from playedIds and sessionIds.
		mockData = {
			folders: {
				Anime: {
					lastPlayedId: "ep2",
					playlist: [
						{ id: "ep1", title: "Ep 1", url: "https://example.com/1" },
						{ id: "ep2", title: "Ep 2", url: "https://example.com/2" },
						{ id: "ep3", title: "Ep 3", url: "https://example.com/3" },
					],
				},
			},
			folderOrder: ["Anime"],
			settings: {
				uiPreferences: {
					global: { clearOnCompletion: "confirm", liveRemoval: false },
					domains: {},
				},
			},
		};
		mockPlaybackStatus = {
			success: true,
			isRunning: true,
			folderId: "Anime",
			lastPlayedId: "ep2",
			sessionIds: ["ep1", "ep2", "ep3"],
		};

		const confirmPlayedRes = await handleClearPlaylistConfirmation({
			folderId: "Anime",
			confirmed: true,
			playedIds: ["ep1", "ep2"],
			sessionIds: ["ep1", "ep2"],
			scope: "played",
		});
		assert.strictEqual(confirmPlayedRes.success, true);
		assert.deepStrictEqual(
			mockData.folders.Anime.playlist.map((i) => i.id),
			["ep2", "ep3"],
			"Confirmed played clear must never delete the currently active item (ep2)",
		);

		// Also verify scope: "session" strips active item from sessionIds
		mockData.folders.Anime.playlist = [
			{ id: "ep1", title: "Ep 1", url: "https://example.com/1" },
			{ id: "ep2", title: "Ep 2", url: "https://example.com/2" },
			{ id: "ep3", title: "Ep 3", url: "https://example.com/3" },
		];
		const confirmSessionRes = await handleClearPlaylistConfirmation({
			folderId: "Anime",
			confirmed: true,
			playedIds: ["ep1", "ep2"],
			sessionIds: ["ep1", "ep2"],
			scope: "session",
		});
		assert.strictEqual(confirmSessionRes.success, true);
		assert.deepStrictEqual(
			mockData.folders.Anime.playlist.map((i) => i.id),
			["ep2", "ep3"],
			"Confirmed session clear must never delete the currently active item (ep2)",
		);
		console.log("  [OK] handleClearPlaylistConfirmation(confirmed: true) protects active item");

		// 3. handleClearPlaylistConfirmation({ confirmed: false }):
		//    Clears session.completedItemIds, nulls session.pendingClear, clears earlyClearsInProgress,
		//    and re-broadcasts playlist state without deleting storage items.
		mockData = {
			folders: {
				Anime: {
					lastPlayedId: "ep2",
					playlist: [
						{ id: "ep1", title: "Ep 1", url: "https://example.com/1" },
						{ id: "ep2", title: "Ep 2", url: "https://example.com/2" },
					],
				},
			},
			folderOrder: ["Anime"],
			settings: {
				uiPreferences: {
					global: { clearOnCompletion: "confirm" },
					domains: {},
				},
			},
		};
		const session = playbackManager.getSession("Anime");
		session.completedItemIds.add("ep1");
		session.pendingClear = {
			folderId: "Anime",
			playedIds: ["ep1"],
			sessionIds: ["ep1"],
			scope: "played",
		};
		playbackManager.markEarlyClear("Anime");
		sentTabMessages.length = 0;

		const declineRes = await handleClearPlaylistConfirmation({
			folderId: "Anime",
			confirmed: false,
			playedIds: ["ep1"],
			sessionIds: ["ep1"],
			scope: "played",
		});
		assert.strictEqual(declineRes.success, true);
		assert.strictEqual(session.completedItemIds.size, 0, "Declining must clear session.completedItemIds");
		assert.strictEqual(session.pendingClear, null, "Declining must null session.pendingClear");
		assert.strictEqual(
			playbackManager.hasEarlyClear("Anime"),
			false,
			"Declining must clear earlyClearsInProgress for the folder",
		);
		assert.deepStrictEqual(
			mockData.folders.Anime.playlist.map((i) => i.id),
			["ep1", "ep2"],
			"Declining must not delete any storage items",
		);
		const rebroadcast = sentTabMessages.find(
			(m) => m.msg?.action === "playlist_dirty" && m.msg?.folderId === "Anime",
		);
		assert.ok(rebroadcast, "Declining must re-broadcast playlist state to tabs");
		assert.deepStrictEqual(rebroadcast.msg.completedIds, [], "Re-broadcast must have empty completedIds");
		console.log("  [OK] handleClearPlaylistConfirmation(confirmed: false) restores state");

		// 4. handleMpvQuitting: ep1 skipped after 35s (watched: true, resumeTime: 35) + ep2 hits EOF.
		//    ep1 must NOT be cleared and clearScope must NOT be promoted to "all".
		mockData = {
			folders: {
				Anime: {
					lastPlayedId: "ep2",
					playlist: [
						{ id: "ep1", title: "Ep 1", url: "https://example.com/1", watched: true, resumeTime: 35 },
						{ id: "ep2", title: "Ep 2", url: "https://example.com/2", watched: true },
					],
				},
			},
			folderOrder: ["Anime"],
			settings: {
				uiPreferences: {
					global: {
						clearOnCompletion: "confirm",
						clearScope: "played",
						liveRemoval: false,
					},
					domains: {},
				},
			},
		};
		mockPlaybackStatus = {
			success: true,
			isRunning: false,
			folderId: "Anime",
			lastPlayedId: "ep2",
			sessionIds: ["ep1", "ep2"],
		};
		playbackManager.clearEarlyClear("Anime");
		sentTabMessages.length = 0;

		await handleMpvQuitting({
			folderId: "Anime",
			isNaturalCompletion: true,
			playedIds: ["ep2"],
			watchedIds: ["ep1", "ep2"],
			sessionIds: ["ep1", "ep2"],
		});

		const quitConfirmMsg = sentTabMessages.find((m) => m.msg?.action === "show_clear_confirmation");
		assert.ok(quitConfirmMsg, "handleMpvQuitting(confirm) must send show_clear_confirmation");
		assert.strictEqual(
			quitConfirmMsg.msg.scope,
			"played",
			"handleMpvQuitting must NOT promote clearScope to 'all' when ep1 is only 30s-watched",
		);
		assert.deepStrictEqual(
			quitConfirmMsg.msg.playedIds,
			["ep2"],
			"handleMpvQuitting must only target EOF-completed ep2, preserving skipped 30s-watched ep1",
		);

		// Also verify handleMpvQuitting with clearOnCompletion: "yes" preserves ep1 in storage
		mockData.settings.uiPreferences.global.clearOnCompletion = "yes";
		playbackManager.clearEarlyClear("Anime");
		await handleMpvQuitting({
			folderId: "Anime",
			isNaturalCompletion: true,
			playedIds: ["ep2"],
			watchedIds: ["ep1", "ep2"],
			sessionIds: ["ep1", "ep2"],
		});
		assert.deepStrictEqual(
			mockData.folders.Anime.playlist.map((i) => i.id),
			["ep1"],
			"handleMpvQuitting(yes) must preserve skipped 30s-watched ep1 and clear only ep2",
		);
		console.log("  [OK] handleMpvQuitting preserves 30s-watched skipped item and does not promote scope to 'all'");

		// 5. handleMpvExited: same scenario without early clear -> ep1 preserved, scope not promoted to "all"
		mockData = {
			folders: {
				Anime: {
					lastPlayedId: "ep2",
					playlist: [
						{ id: "ep1", title: "Ep 1", url: "https://example.com/1", watched: true, resumeTime: 35 },
						{ id: "ep2", title: "Ep 2", url: "https://example.com/2", watched: true },
					],
				},
			},
			folderOrder: ["Anime"],
			settings: {
				uiPreferences: {
					global: {
						clearOnCompletion: "confirm",
						clearScope: "played",
						liveRemoval: false,
					},
					domains: {},
				},
			},
		};
		playbackManager.clearEarlyClear("Anime");
		sentTabMessages.length = 0;

		await handleMpvExited({
			folderId: "Anime",
			returnCode: 99,
			playedIds: ["ep2"],
			watchedIds: ["ep1", "ep2"],
			sessionIds: ["ep1", "ep2"],
		});

		const exitConfirmMsg = sentTabMessages.find((m) => m.msg?.action === "show_clear_confirmation");
		assert.ok(exitConfirmMsg, "handleMpvExited(confirm) must send show_clear_confirmation");
		assert.strictEqual(
			exitConfirmMsg.msg.scope,
			"played",
			"handleMpvExited must NOT promote clearScope to 'all' when ep1 is only 30s-watched",
		);
		assert.deepStrictEqual(
			exitConfirmMsg.msg.playedIds,
			["ep2"],
			"handleMpvExited must only target EOF-completed ep2, preserving skipped 30s-watched ep1",
		);

		// Also verify handleMpvExited with clearOnCompletion: "yes" preserves ep1 in storage
		mockData.settings.uiPreferences.global.clearOnCompletion = "yes";
		playbackManager.clearEarlyClear("Anime");
		await handleMpvExited({
			folderId: "Anime",
			returnCode: 99,
			playedIds: ["ep2"],
			watchedIds: ["ep1", "ep2"],
			sessionIds: ["ep1", "ep2"],
		});
		assert.deepStrictEqual(
			mockData.folders.Anime.playlist.map((i) => i.id),
			["ep1"],
			"handleMpvExited(yes) must preserve skipped 30s-watched ep1 and clear only ep2",
		);
		console.log("  [OK] handleMpvExited preserves 30s-watched skipped item and does not promote scope to 'all'");
	} finally {
		storage.get = origGet;
		storage.set = origSet;
		storage.withLock = origWithLock;
		nativeLink.getPlaybackStatus = origGetPlaybackStatus;
		nativeLink.call = origCall;
	}

	console.log("\nALL PLAYBACK COMPLETION TESTS PASSED! ✨");
}

runTests().catch((err) => {
	console.error("TEST FAILED:", err);
	process.exit(1);
});
