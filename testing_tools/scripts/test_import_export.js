/**
 * Regression tests for background/handlers/import_export.js:
 * - handleImportFromFile: preserveLastPlayed true (keeps valid, drops orphan) vs false (omits lastPlayedId, strips resumeTime)
 *   for both single-folder and multi-folder formats
 * - handleExportFolderPlaylist & handleExportAllPlaylistsSeparately:
 *   preserveLastPlayed true (keeps lastPlayedId + resumeTime) vs false (deletes lastPlayedId + strips resumeTime)
 */
const assert = require("node:assert").strict;
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.join(__dirname, "../..");

function installChromeMock() {
	const localStore = {};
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
	const {
		handleImportFromFile,
		handleExportFolderPlaylist,
		handleExportAllPlaylistsSeparately,
	} = await import(pathToFileURL(path.join(ROOT, "background/handlers/import_export.js")).href);

	let mockData = null;
	let mockImportPayload = null;
	const nativeCalls = [];

	const origGet = storage.get.bind(storage);
	const origSet = storage.set.bind(storage);
	const origWithLock = storage.withLock.bind(storage);
	const origCall = nativeLink.call.bind(nativeLink);

	storage.get = async () => mockData;
	storage.set = async (updated) => {
		mockData = updated;
	};
	storage.withLock = async (fn) => fn();
	nativeLink.call = async (action, payload) => {
		nativeCalls.push({ action, payload });
		if (action === "import_from_file") {
			return { success: true, data: mockImportPayload };
		}
		return { success: true };
	};

	const resetStorage = () => {
		mockData = {
			folders: {},
			folderOrder: [],
			settings: { uiPreferences: { global: {}, domains: {} } },
		};
	};

	try {
		// 1. Single-folder import with preserveLastPlayed: true (valid lastPlayedId kept + resumeTime preserved)
		resetStorage();
		mockImportPayload = {
			last_played_id: "ep1",
			playlist: [
				{ id: "ep1", title: "Episode 1", url: "https://example.com/1", resume_time: 125 },
				{ id: "ep2", title: "Episode 2", url: "https://example.com/2", resume_time: 40 },
			],
		};
		let res = await handleImportFromFile({
			filename: "SingleValid.json",
			options: { preserveTitle: true, preserveLastPlayed: true },
		});
		assert.strictEqual(res.success, true);
		assert.strictEqual(mockData.folders.SingleValid.lastPlayedId, "ep1");
		assert.strictEqual(mockData.folders.SingleValid.playlist[0].resumeTime, 125);
		assert.strictEqual(mockData.folders.SingleValid.playlist[1].resumeTime, 40);

		// 2. Single-folder import with preserveLastPlayed: true (orphan lastPlayedId dropped)
		resetStorage();
		mockImportPayload = {
			last_played_id: "ghost-id",
			playlist: [
				{ id: "ep1", title: "Episode 1", url: "https://example.com/1", resume_time: 90 },
			],
		};
		res = await handleImportFromFile({
			filename: "SingleOrphan.json",
			options: { preserveTitle: true, preserveLastPlayed: true },
		});
		assert.strictEqual(res.success, true);
		assert.strictEqual(
			mockData.folders.SingleOrphan.lastPlayedId,
			undefined,
			"Orphan lastPlayedId must be dropped in single-folder import",
		);
		assert.strictEqual(mockData.folders.SingleOrphan.playlist[0].resumeTime, 90);

		// 3. Multi-folder import with preserveLastPlayed: true (valid kept, orphan dropped)
		resetStorage();
		mockImportPayload = {
			folders: {
				KeepMe: {
					last_played_id: "k2",
					playlist: [
						{ id: "k1", title: "K1", url: "https://example.com/k1", resume_time: 15 },
						{ id: "k2", title: "K2", url: "https://example.com/k2", resume_time: 210 },
					],
				},
				DropOrphan: {
					last_played_id: "missing-id",
					playlist: [
						{ id: "d1", title: "D1", url: "https://example.com/d1", resume_time: 55 },
					],
				},
			},
		};
		res = await handleImportFromFile({
			filename: "MultiBackup.json",
			options: { preserveTitle: true, preserveLastPlayed: true },
		});
		assert.strictEqual(res.success, true);
		assert.strictEqual(mockData.folders.KeepMe.lastPlayedId, "k2");
		assert.strictEqual(mockData.folders.KeepMe.playlist[1].resumeTime, 210);
		assert.strictEqual(
			mockData.folders.DropOrphan.lastPlayedId,
			undefined,
			"Orphan lastPlayedId must be dropped in multi-folder import",
		);
		assert.strictEqual(mockData.folders.DropOrphan.playlist[0].resumeTime, 55);

		// 4. Single-folder & multi-folder import with preserveLastPlayed: false
		resetStorage();
		mockImportPayload = {
			last_played_id: "ep1",
			playlist: [
				{ id: "ep1", title: "Episode 1", url: "https://example.com/1", resume_time: 125 },
			],
		};
		res = await handleImportFromFile({
			filename: "SingleStrip.json",
			options: { preserveTitle: true, preserveLastPlayed: false },
		});
		assert.strictEqual(res.success, true);
		assert.strictEqual(mockData.folders.SingleStrip.lastPlayedId, undefined);
		assert.strictEqual(mockData.folders.SingleStrip.playlist[0].resumeTime, 0);

		resetStorage();
		mockImportPayload = {
			folders: {
				StripMulti: {
					last_played_id: "m1",
					playlist: [
						{ id: "m1", title: "M1", url: "https://example.com/m1", resume_time: 300 },
					],
				},
			},
		};
		res = await handleImportFromFile({
			filename: "MultiStrip.json",
			options: { preserveTitle: true, preserveLastPlayed: false },
		});
		assert.strictEqual(res.success, true);
		assert.strictEqual(mockData.folders.StripMulti.lastPlayedId, undefined);
		assert.strictEqual(mockData.folders.StripMulti.playlist[0].resumeTime, 0);
		console.log("  [OK] handleImportFromFile preserveLastPlayed & orphan filtering");

		// 5. handleExportFolderPlaylist: preserveLastPlayed true vs false
		mockData = {
			folders: {
				Anime: {
					lastPlayedId: "a1",
					playlist: [
						{ id: "a1", title: "Anime 1", url: "https://example.com/a1", resumeTime: 180 },
					],
				},
				Movies: {
					lastPlayedId: "m1",
					playlist: [
						{ id: "m1", title: "Movie 1", url: "https://example.com/m1", resumeTime: 600 },
					],
				},
			},
			folderOrder: ["Anime", "Movies"],
			settings: { uiPreferences: { global: {}, domains: {} } },
		};

		nativeCalls.length = 0;
		res = await handleExportFolderPlaylist({
			folderId: "Anime",
			filename: "anime_keep",
			options: { preserveTitle: true, preserveLastPlayed: true },
		});
		assert.strictEqual(res.success, true);
		const expKeep = nativeCalls.find((c) => c.action === "export_playlists");
		assert.ok(expKeep);
		assert.strictEqual(expKeep.payload.data.lastPlayedId, "a1");
		assert.strictEqual(expKeep.payload.data.playlist[0].resumeTime, 180);

		nativeCalls.length = 0;
		res = await handleExportFolderPlaylist({
			folderId: "Anime",
			filename: "anime_strip",
			options: { preserveTitle: true, preserveLastPlayed: false },
		});
		assert.strictEqual(res.success, true);
		const expStrip = nativeCalls.find((c) => c.action === "export_playlists");
		assert.ok(expStrip);
		assert.strictEqual(Object.hasOwn(expStrip.payload.data, "lastPlayedId"), false);
		assert.strictEqual(expStrip.payload.data.playlist[0].resumeTime, 0);
		console.log("  [OK] handleExportFolderPlaylist preserveLastPlayed true vs false");

		// 6. handleExportAllPlaylistsSeparately: preserveLastPlayed true vs false
		nativeCalls.length = 0;
		res = await handleExportAllPlaylistsSeparately({
			options: { preserveTitle: true, preserveLastPlayed: true },
		});
		assert.strictEqual(res.success, true);
		const expAllKeep = nativeCalls.find((c) => c.action === "export_all_playlists_separately");
		assert.ok(expAllKeep);
		assert.strictEqual(expAllKeep.payload.data.Anime.lastPlayedId, "a1");
		assert.strictEqual(expAllKeep.payload.data.Anime.playlist[0].resumeTime, 180);
		assert.strictEqual(expAllKeep.payload.data.Movies.lastPlayedId, "m1");
		assert.strictEqual(expAllKeep.payload.data.Movies.playlist[0].resumeTime, 600);

		nativeCalls.length = 0;
		res = await handleExportAllPlaylistsSeparately({
			options: { preserveTitle: true, preserveLastPlayed: false },
		});
		assert.strictEqual(res.success, true);
		const expAllStrip = nativeCalls.find((c) => c.action === "export_all_playlists_separately");
		assert.ok(expAllStrip);
		assert.strictEqual(Object.hasOwn(expAllStrip.payload.data.Anime, "lastPlayedId"), false);
		assert.strictEqual(expAllStrip.payload.data.Anime.playlist[0].resumeTime, 0);
		assert.strictEqual(Object.hasOwn(expAllStrip.payload.data.Movies, "lastPlayedId"), false);
		assert.strictEqual(expAllStrip.payload.data.Movies.playlist[0].resumeTime, 0);
		console.log("  [OK] handleExportAllPlaylistsSeparately preserveLastPlayed true vs false");
	} finally {
		storage.get = origGet;
		storage.set = origSet;
		storage.withLock = origWithLock;
		nativeLink.call = origCall;
	}

	console.log("\nALL IMPORT/EXPORT TESTS PASSED! ✨");
}

runTests().catch((err) => {
	console.error("TEST FAILED:", err);
	process.exit(1);
});
