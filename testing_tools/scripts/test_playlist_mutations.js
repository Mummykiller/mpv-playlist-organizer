/**
 * Regression tests for utils/playlistManager.js:
 * - handleRemoveItem clearing folder.lastPlayedId only when removing the matching item
 * - handleRemoveItem removing a non-lastPlayedId item by id or index
 * - handleClear emptying playlist, nulling lastPlayedId, and invoking nativeLink.clearLive
 */
const assert = require("node:assert").strict;
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.join(__dirname, "../..");

function installChromeMock() {
	const localStore = {};
	const sessionStore = {};

	const makeStorageArea = (backing) => ({
		get: async (keys) => {
			if (typeof keys === "string") return { [keys]: backing[keys] };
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
			query: async () => [],
			sendMessage: async () => ({ success: true }),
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
}

async function runTests() {
	installChromeMock();

	const { storage } = await import(pathToFileURL(path.join(ROOT, "background/storage_instance.js")).href);
	const { nativeLink } = await import(pathToFileURL(path.join(ROOT, "utils/nativeLink.js")).href);
	const { handleRemoveItem, handleClear } = await import(
		pathToFileURL(path.join(ROOT, "utils/playlistManager.js")).href
	);

	let mockData = null;
	const origGet = storage.get.bind(storage);
	const origSet = storage.set.bind(storage);
	const origWithLock = storage.withLock.bind(storage);
	const origCall = nativeLink.call.bind(nativeLink);
	const origClearLive = nativeLink.clearLive.bind(nativeLink);
	const origGetPlaybackStatus = nativeLink.getPlaybackStatus.bind(nativeLink);

	const nativeCalls = [];
	const clearLiveCalls = [];

	storage.get = async () => mockData;
	storage.set = async (updated) => {
		mockData = updated;
	};
	storage.withLock = async (fn) => fn();
	nativeLink.call = async (action, payload) => {
		nativeCalls.push({ action, payload });
		return { success: true };
	};
	nativeLink.clearLive = async (folderId) => {
		clearLiveCalls.push(folderId);
		return { success: true };
	};
	nativeLink.getPlaybackStatus = async () => ({ success: true, isRunning: false });

	const makeBaseData = (liveRemoval = true) => ({
		folders: {
			Watchlist: {
				lastPlayedId: "ep2",
				playlist: [
					{ id: "ep1", title: "Ep 1", url: "https://example.com/1" },
					{ id: "ep2", title: "Ep 2", url: "https://example.com/2" },
					{ id: "ep3", title: "Ep 3", url: "https://example.com/3" },
				],
			},
		},
		folderOrder: ["Watchlist"],
		settings: {
			uiPreferences: {
				global: { liveRemoval },
				domains: {},
			},
		},
	});

	try {
		// 1. handleRemoveItem removing the item matching folder.lastPlayedId
		mockData = makeBaseData(true);
		nativeCalls.length = 0;
		const res1 = await handleRemoveItem({ folderId: "Watchlist", data: { id: "ep2" } });
		assert.strictEqual(res1.success, true);
		assert.deepStrictEqual(
			mockData.folders.Watchlist.playlist.map((i) => i.id),
			["ep1", "ep3"],
		);
		assert.strictEqual(
			mockData.folders.Watchlist.lastPlayedId,
			null,
			"Removing the item matching lastPlayedId must null folder.lastPlayedId",
		);
		console.log("  [OK] handleRemoveItem clears lastPlayedId when removing matching item");

		// 2. handleRemoveItem removing a non-lastPlayedId item by id leaves lastPlayedId unchanged
		mockData = makeBaseData(true);
		const res2 = await handleRemoveItem({ folderId: "Watchlist", data: { id: "ep1" } });
		assert.strictEqual(res2.success, true);
		assert.deepStrictEqual(
			mockData.folders.Watchlist.playlist.map((i) => i.id),
			["ep2", "ep3"],
		);
		assert.strictEqual(
			mockData.folders.Watchlist.lastPlayedId,
			"ep2",
			"Removing a different item by id must preserve folder.lastPlayedId",
		);

		// 2b. handleRemoveItem removing a non-lastPlayedId item by index leaves lastPlayedId unchanged
		const res2b = await handleRemoveItem({ folderId: "Watchlist", data: { index: 1 } });
		assert.strictEqual(res2b.success, true);
		assert.deepStrictEqual(
			mockData.folders.Watchlist.playlist.map((i) => i.id),
			["ep2"],
		);
		assert.strictEqual(
			mockData.folders.Watchlist.lastPlayedId,
			"ep2",
			"Removing a different item by index must preserve folder.lastPlayedId",
		);
		console.log("  [OK] handleRemoveItem preserves lastPlayedId when removing other items (by id & index)");

		// 3. handleClear empties playlist, sets lastPlayedId = null, and calls nativeLink.clearLive when liveRemoval !== false
		mockData = makeBaseData(true);
		clearLiveCalls.length = 0;
		const res3 = await handleClear({ folderId: "watchlist" });
		assert.strictEqual(res3.success, true);
		assert.deepStrictEqual(mockData.folders.Watchlist.playlist, []);
		assert.strictEqual(mockData.folders.Watchlist.lastPlayedId, null);
		assert.deepStrictEqual(
			clearLiveCalls,
			["Watchlist"],
			"handleClear must invoke nativeLink.clearLive with canonical folderId when liveRemoval !== false",
		);

		// 3b. handleClear skips nativeLink.clearLive when liveRemoval === false
		mockData = makeBaseData(false);
		clearLiveCalls.length = 0;
		const res3b = await handleClear({ folderId: "Watchlist" });
		assert.strictEqual(res3b.success, true);
		assert.deepStrictEqual(mockData.folders.Watchlist.playlist, []);
		assert.strictEqual(mockData.folders.Watchlist.lastPlayedId, null);
		assert.deepStrictEqual(
			clearLiveCalls,
			[],
			"handleClear must not invoke nativeLink.clearLive when liveRemoval === false",
		);
		console.log("  [OK] handleClear empties playlist, nulls lastPlayedId, and respects liveRemoval");
	} finally {
		storage.get = origGet;
		storage.set = origSet;
		storage.withLock = origWithLock;
		nativeLink.call = origCall;
		nativeLink.clearLive = origClearLive;
		nativeLink.getPlaybackStatus = origGetPlaybackStatus;
	}

	console.log("\nALL PLAYLIST MUTATION TESTS PASSED! ✨");
}

runTests().catch((err) => {
	console.error("TEST FAILED:", err);
	process.exit(1);
});
