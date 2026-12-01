const assert = require("node:assert").strict;
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { validateContract, ACTION_SCHEMAS } = require("./bridge_contract");

// Load the real utils/commUtils.js in a minimal browser-like window shim
const savedWindow = global.window;
global.window = global.window || {};
require(path.join(__dirname, "../../utils/commUtils.js"));
const { normalizeKeys } = global.window.MPV_INTERNAL;

const TRANSLATOR_WHITELIST = new Set(["request_id", "url", "m3u8"]);
const SUBTREE_PRESERVE_KEYS = new Set([
	"youtube_tools",
	"youtubeTools",
	"shinku_library",
	"shinkuLibrary",
	"shinku_extension_settings",
	"shinkuExtensionSettings",
]);
const DATA_MAP_ACTIONS = new Set(["export_data", "export_all_playlists_separately"]);
const MAP_CONTAINER_KEYS = new Set([
	"folders",
	"domains",
	"headers",
	"http_headers",
	"httpHeaders",
	"custom_names",
	"customNames",
]);
const FORBIDDEN_KEYS = new Set(["__proto__"]);

/**
 * Mirrors Python utils/native_link/translator.py:_camel_to_snake exactly.
 */
function camelToSnake(camelStr) {
	if (TRANSLATOR_WHITELIST.has(camelStr) || camelStr.includes("://")) {
		return camelStr;
	}
	const s1 = camelStr.replace(/([a-zA-Z0-9])([A-Z][a-z]+)/g, "$1_$2");
	return s1.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

/**
 * JS-to-Python Case Normalizer Mock
 * Mirrors Python translator.py:_normalize_message outbound key normalization
 * including preserved map containers, subtree preservation, and action-scoped `data`.
 */
function toSnakeCase(
	obj,
	{
		preserveImmediate = false,
		preserveSubtree = false,
		rootAction = null,
	} = {},
) {
	if (Array.isArray(obj)) {
		return obj.map((item) =>
			toSnakeCase(item, { preserveImmediate: false, preserveSubtree, rootAction }),
		);
	}
	if (obj !== null && typeof obj === "object") {
		const effectiveAction = rootAction ?? (typeof obj.action === "string" ? obj.action : null);
		const out = {};
		for (const key of Object.keys(obj)) {
			if (FORBIDDEN_KEYS.has(key)) continue;
			const snakeKey =
				preserveSubtree || preserveImmediate ? key : camelToSnake(key);
			if (FORBIDDEN_KEYS.has(snakeKey)) continue;

			const nextPreserveSubtree =
				preserveSubtree ||
				SUBTREE_PRESERVE_KEYS.has(key) ||
				SUBTREE_PRESERVE_KEYS.has(snakeKey);

			const isScopedDataMap =
				!preserveImmediate &&
				snakeKey === "data" &&
				DATA_MAP_ACTIONS.has(effectiveAction);
			const nextPreserveImmediate =
				!nextPreserveSubtree &&
				!preserveImmediate &&
				(isScopedDataMap || MAP_CONTAINER_KEYS.has(key) || MAP_CONTAINER_KEYS.has(snakeKey));

			out[snakeKey] = toSnakeCase(obj[key], {
				preserveImmediate: nextPreserveImmediate,
				preserveSubtree: nextPreserveSubtree,
				rootAction: effectiveAction,
			});
		}
		return out;
	}
	return obj;
}

async function runTests() {
	console.log("Running Bridge Protocol Integration Tests...");

	// --- TEST 1: Valid Playback Request ---
	const playbackMsg = {
		action: "play",
		requestId: "req_1",
		folderId: "Default",
		urlItem: { url: "https://test.com", title: "Test" },
		startPaused: true,
		ytdlQuality: "best" // Settings field
	};

	const snakedPlayback = toSnakeCase(playbackMsg);
	const result1 = validateContract(snakedPlayback);
	assert.ok(result1.valid, `Playback Request should be valid. Error: ${result1.error}`);
	console.log("  [OK] Playback Request Mapping");

	// --- TEST 2: Catch Misspelled Key & Verify Exact Python Acronym Parity ---
	assert.strictEqual(camelToSnake("folderID"), "folder_id", "camelToSnake must match Python translator._camel_to_snake for acronyms");
	assert.strictEqual(camelToSnake("https://example.com/myVideo"), "https://example.com/myVideo", "URL keys must not be case-converted");
	const typoMsg = {
		action: "play",
		foldrId: "Default", // Typo: foldrId vs folderId
	};
	const snakedTypo = toSnakeCase(typoMsg);
	const result2 = validateContract(snakedTypo);
	assert.strictEqual(result2.valid, false, "Should catch misspelled 'foldrId'");
	assert.ok(result2.error.includes("foldr_id"), "Should report the snaked version of the typo");
	console.log("  [OK] Caught Typo Key & Python Acronym Parity");

	// --- TEST 3: Whitelist Preservation ---
	const whitelistMsg = {
		action: "play",
		request_id: "already_snaked", // Should not be modified
		url: "https://example.com"
	};
	const snakedWhitelist = toSnakeCase(whitelistMsg);
	assert.strictEqual(snakedWhitelist.request_id, "already_snaked");
	assert.strictEqual(snakedWhitelist.url, "https://example.com");
	console.log("  [OK] Whitelist Preservation");

	// --- TEST 4: Service Request (AniList & Dependencies) ---
	const anilistMsg = {
		action: "get_anilist_releases",
		days: 7,
		force: true,
		deleteCache: false
	};
	const snakedAnilist = toSnakeCase(anilistMsg);
	const result4a = validateContract(snakedAnilist);
	assert.ok(result4a.valid, `AniList Request should be valid. Error: ${result4a.error}`);

	const depMsg = {
		action: "check_dependencies",
		force: true,
		forceRefresh: true
	};
	const snakedDep = toSnakeCase(depMsg);
	const result4b = validateContract(snakedDep);
	assert.ok(result4b.valid, `Check Dependencies Request should be valid. Error: ${result4b.error}`);
	console.log("  [OK] Service Request Mapping");

	// --- TEST 5: Illegal Key for Specific Action ---
	const illegalMsg = {
		action: "log_event",
		level: "INFO",
		message: "Hello",
		folderId: "Default" // folderId is NOT valid for log_event
	};
	const snakedIllegal = toSnakeCase(illegalMsg);
	const result5 = validateContract(snakedIllegal);
	assert.strictEqual(result5.valid, false, "Should catch irrelevant key for action");
	assert.ok(result5.error.includes("folder_id"), "Error should mention folder_id");
	console.log("  [OK] Caught Illegal Key for Action");

	// --- TEST 6: log_browser_error Schema Contract Checks ---
	// 6a: Valid full payload
	const validBrowserError = {
		action: "log_browser_error",
		requestId: "req_err_101",
		message: "Uncaught TypeError: Cannot read properties of undefined",
		context: "content.js:142",
		stack: "TypeError: Cannot read properties...\n    at content.js:142:15"
	};
	const snakedBrowserError = toSnakeCase(validBrowserError);
	const result6a = validateContract(snakedBrowserError);
	assert.ok(result6a.valid, `Valid log_browser_error should pass schema validation. Error: ${result6a.error}`);

	// 6b: Valid minimal payload (only action)
	const minimalBrowserError = { action: "log_browser_error" };
	const result6b = validateContract(toSnakeCase(minimalBrowserError));
	assert.ok(result6b.valid, `Minimal log_browser_error should pass schema validation. Error: ${result6b.error}`);

	// 6c: Reject 'level' on log_browser_error (level is only on log_event, not LogBrowserErrorRequest)
	const browserErrorWithLevel = {
		action: "log_browser_error",
		level: "ERROR",
		message: "Failed"
	};
	const result6c = validateContract(toSnakeCase(browserErrorWithLevel));
	assert.strictEqual(result6c.valid, false, "log_browser_error must reject 'level'");
	assert.ok(result6c.error.includes("level"), "Error message should mention 'level'");

	// 6d: Reject 'folder_id' / 'folderId' on log_browser_error
	const browserErrorWithFolder = {
		action: "log_browser_error",
		folderId: "Default",
		message: "Failed"
	};
	const result6d = validateContract(toSnakeCase(browserErrorWithFolder));
	assert.strictEqual(result6d.valid, false, "log_browser_error must reject 'folder_id'");
	assert.ok(result6d.error.includes("folder_id"));

	// 6e: Reject misspelled keys on log_browser_error (e.g., stackTrace instead of stack)
	const browserErrorWithTypo = {
		action: "log_browser_error",
		message: "Something broke",
		stackTrace: "Error at line 1" // Should be 'stack'
	};
	const result6e = validateContract(toSnakeCase(browserErrorWithTypo));
	assert.strictEqual(result6e.valid, false, "log_browser_error must reject misspelled 'stackTrace'");
	assert.ok(result6e.error.includes("stack_trace"));

	// 6f: Reject arbitrary unknown keys
	const browserErrorWithGarbage = {
		action: "log_browser_error",
		randomField: 12345
	};
	const result6f = validateContract(toSnakeCase(browserErrorWithGarbage));
	assert.strictEqual(result6f.valid, false, "log_browser_error must reject arbitrary unknown keys");
	console.log("  [OK] log_browser_error Contract & Payload Rejections");

	// --- TEST 7: Structural Payload Rejections (Missing Action, Unknown Action) ---
	// 7a: Missing action
	const missingAction = { requestId: "req_no_act", message: "foo" };
	const result7a = validateContract(toSnakeCase(missingAction));
	assert.strictEqual(result7a.valid, false);
	assert.strictEqual(result7a.error, "Missing 'action' key.");

	// 7b: Unknown action with unknown keys (rejected as unknown action)
	const unknownActionWithKeys = {
		action: "some_imaginary_action",
		unexpected_data: "forbidden"
	};
	const result7b = validateContract(toSnakeCase(unknownActionWithKeys));
	assert.strictEqual(result7b.valid, false);
	assert.ok(result7b.error.includes("Unknown action"));

	// 7c: Unknown action with only BaseRequest keys (fail-closed: rejected)
	const unknownActionBaseOnly = {
		action: "some_ping",
		requestId: "req_ping_1"
	};
	const result7c = validateContract(toSnakeCase(unknownActionBaseOnly));
	assert.strictEqual(result7c.valid, false, "Unknown actions must be rejected (fail-closed)");
	assert.ok(result7c.error.includes("Unknown action"));

	// 7d: Registered BaseRequest action with base keys (allowed)
	const knownPing = {
		action: "ping",
		requestId: "req_ping_1"
	};
	const result7d = validateContract(toSnakeCase(knownPing));
	assert.ok(result7d.valid, `Registered BaseRequest action 'ping' should be valid. Error: ${result7d.error}`);
	console.log("  [OK] Structural Contract Integrity (Missing/Unknown Actions)");

	// --- TEST 8: Other Extended Action Contracts ---
	// 8a: cancel_task
	const validCancel = { action: "cancel_task", taskId: "task_abc123" };
	assert.ok(validateContract(toSnakeCase(validCancel)).valid, "cancel_task should accept taskId");
	const invalidCancel = { action: "cancel_task", playlist: [] };
	assert.strictEqual(validateContract(toSnakeCase(invalidCancel)).valid, false, "cancel_task should reject playlist");

	// 8b: get_smart_reorder
	const validSmartReorder = { action: "get_smart_reorder", folderId: "Default", data: [] };
	assert.ok(validateContract(toSnakeCase(validSmartReorder)).valid, "get_smart_reorder should be valid");
	const invalidSmartReorder = { action: "get_smart_reorder", days: 7 };
	assert.strictEqual(validateContract(toSnakeCase(invalidSmartReorder)).valid, false, "get_smart_reorder rejects days");

	// 8c: set_ui_preferences
	const validSetUi = { action: "set_ui_preferences", preferences: { ytdl_quality: "best" } };
	assert.ok(validateContract(toSnakeCase(validSetUi)).valid, "set_ui_preferences should accept preferences");
	const invalidSetUi = { action: "set_ui_preferences", invalidOption: true };
	assert.strictEqual(validateContract(toSnakeCase(invalidSetUi)).valid, false, "set_ui_preferences rejects invalidOption");

	console.log("  [OK] Extended Action Schemas (cancel_task, get_smart_reorder, set_ui_preferences)");

	// --- TEST 9: Real utils/commUtils.js normalizeKeys (Python snake_case -> JS camelCase) ---
	assert.strictEqual(typeof normalizeKeys, "function", "commUtils.js must export normalizeKeys");

	const nativeResponse = {
		action: "playback_status",
		request_id: "req_status_42",
		is_running: true,
		is_paused: false,
		folder_id: "Anime",
		url: "https://example.com/watch?v=1",
		m3u8: "https://example.com/stream.m3u8",
		mp4: "https://example.com/video.mp4",
		url_item: {
			item_id: "ep_1",
			resume_time: 120.5,
			mark_watched: true
		},
		playlist_items: [
			{ folder_id: "Anime", start_paused: false }
		]
	};

	const camelNormalized = normalizeKeys(nativeResponse);
	assert.strictEqual(camelNormalized.action, "playback_status");
	assert.strictEqual(camelNormalized.request_id, "req_status_42", "request_id must stay snake_case (whitelisted)");
	assert.strictEqual(camelNormalized.url, "https://example.com/watch?v=1", "url must be preserved");
	assert.strictEqual(camelNormalized.m3u8, "https://example.com/stream.m3u8", "m3u8 must be preserved");
	assert.strictEqual(camelNormalized.mp4, "https://example.com/video.mp4", "mp4 must be preserved");
	assert.strictEqual(camelNormalized.isRunning, true);
	assert.strictEqual(camelNormalized.isPaused, false);
	assert.strictEqual(camelNormalized.folderId, "Anime");
	assert.deepStrictEqual(camelNormalized.urlItem, {
		itemId: "ep_1",
		resumeTime: 120.5,
		markWatched: true
	});
	assert.deepStrictEqual(camelNormalized.playlistItems, [
		{ folderId: "Anime", startPaused: false }
	]);

	// Round-trip: JS camelCase -> snake_case (contract) -> commUtils.normalizeKeys -> JS camelCase
	const roundTripped = normalizeKeys(snakedPlayback);
	assert.deepStrictEqual(roundTripped, {
		action: "play",
		request_id: "req_1",
		folderId: "Default",
		urlItem: { url: "https://test.com", title: "Test" },
		startPaused: true,
		ytdlQuality: "best"
	});

	// Primitives and null pass through unchanged
	assert.strictEqual(normalizeKeys(null), null);
	assert.strictEqual(normalizeKeys(undefined), undefined);
	assert.strictEqual(normalizeKeys("hello_world"), "hello_world");
	assert.strictEqual(normalizeKeys(42), 42);
	console.log("  [OK] Real utils/commUtils.js normalizeKeys & Round-Trip");

	// --- TEST 10: Preserved-key symmetry in toSnakeCase (headers, subtrees, folder named "folders") ---
	const exportPayload = toSnakeCase({
		action: "export_data",
		data: {
			folders: { lastPlayedId: "id1", playlist: [{ resumeTime: 12 }] },
			MyFolder: { lastPlayedId: "id2" },
		},
		httpHeaders: { "User-Agent": "UA", "sec-ch-ua": "Chrome" },
		youtubeTools: { videoSettings: { autoPause: true } },
	});
	assert.ok(Object.hasOwn(exportPayload.data, "MyFolder"), "export_data must preserve folder names");
	assert.strictEqual(exportPayload.data.folders.last_played_id, "id1", "Folder literally named 'folders' must still translate inner keys");
	assert.strictEqual(exportPayload.http_headers["User-Agent"], "UA");
	assert.strictEqual(exportPayload.youtube_tools.videoSettings.autoPause, true);
	console.log("  [OK] toSnakeCase preserved-key & folder-named-'folders' symmetry");

	// --- TEST 11: Automated contract validation of real nativeLink & MpvInterface outbound payloads ---
	const origChrome = global.chrome;
	const capturedNativeMessages = [];
	const mockStorageData = {
		folders: {
			Default: {
				playlist: [{ id: "ep1", url: "https://example.com/1.mp4", title: "Ep 1" }],
				lastPlayedId: "ep1",
			},
		},
		folderOrder: ["Default"],
		settings: {
			lastUsedFolderId: "Default",
			uiPreferences: {
				global: {
					launchGeometry: "1280x720",
					ytdlQuality: "best",
					enableCache: true,
				},
				domains: {},
			},
		},
	};
	try {
		const messageListeners = [];
		const mockPort = {
			onDisconnect: { addListener: () => {} },
			onMessage: { addListener: (fn) => messageListeners.push(fn) },
			postMessage: (msg) => {
				capturedNativeMessages.push(msg);
				queueMicrotask(() => {
					for (const fn of messageListeners) {
						fn({ request_id: msg.request_id, success: true, action: msg.action === "restore_session" ? "session_restored" : undefined });
					}
				});
			},
			disconnect: () => {},
		};
		global.chrome = {
			runtime: {
				id: "test-ext-id",
				connectNative: () => mockPort,
				sendMessage: (payload, cb) => {
					if (typeof cb === "function") cb({ success: true, item: { id: "ep1" } });
				},
				lastError: null,
			},
			storage: {
				local: {
					get: async () => ({
						mpv_settings: mockStorageData.settings,
						mpv_folder_index: mockStorageData.folderOrder,
						mpv_folder_data_Default: mockStorageData.folders.Default,
					}),
					set: async () => {},
					remove: async () => {},
				},
				onChanged: { addListener: () => {} },
			},
		};

		const { nativeLink } = await import(pathToFileURL(path.join(__dirname, "../../utils/nativeLink.js")).href);
		const sampleItem = { id: "ep1", url: "https://example.com/1.mp4", title: "Ep 1" };

		await nativeLink.ping();
		await nativeLink.isMpvRunning();
		await nativeLink.getPlaybackStatus();
		await nativeLink.play(sampleItem, "Default", { startPaused: true });
		await nativeLink.playM3U({ type: "items", value: [sampleItem] }, "Default");
		await nativeLink.append([sampleItem], "Default");
		await nativeLink.clearLive("Default");
		await nativeLink.reorderLive("Default", ["ep1"]);
		await nativeLink.getSmartReorder("Default");
		await nativeLink.syncToFile("Default");
		await nativeLink.setUiPreferences({ ytdlQuality: "best" });
		await nativeLink.getUiPreferences();
		await nativeLink.getDefaultAutomaticFlags();
		await nativeLink.getAnilistReleases({ days: 0, force: false });
		await nativeLink.getMetadataCache("0");
		await nativeLink.cancelTask("task_1");
		await nativeLink.updateItemMarkedAsWatched("Default", "ep1", { markedAsWatched: true, watched: true });
		await nativeLink.closeMpv("Default");

		assert.ok(capturedNativeMessages.length >= 18, "Expected all nativeLink outbound actions to be captured");
		for (const rawMsg of capturedNativeMessages) {
			const snaked = toSnakeCase(rawMsg);
			const res = validateContract(snaked);
			assert.ok(
				res.valid,
				`nativeLink outbound payload for action '${rawMsg.action}' failed bridge contract: ${res.error}`,
			);
		}

		// Also validate outbound messages emitted by MpvInterface.module.js that map to native actions
		const { MpvInterface } = await import(pathToFileURL(path.join(__dirname, "../../utils/MpvInterface.module.js")).href);
		const capturedUiMsgs = [];
		global.window.MPV_INTERNAL.playbackStateManager = {
			state: { isRunning: false, isLaunching: false, needsAppend: false, folderId: null },
			setLoading: () => {},
			setAppending: () => {},
			update: () => {},
		};
		global.chrome.runtime.sendMessage = (payload, cb) => {
			capturedUiMsgs.push(payload);
			if (typeof cb === "function") cb({ success: true });
		};

		await MpvInterface.play("Default", { startPaused: false });
		await MpvInterface.closeMpv("Default");
		await MpvInterface.reorderLive("Default", ["ep1"]);
		await MpvInterface.getSmartReorder("Default");
		await MpvInterface.updateMarkedAsWatched("Default", "ep1", true);

		for (const uiMsg of capturedUiMsgs) {
			if (Object.hasOwn(ACTION_SCHEMAS, uiMsg.action)) {
				const res = validateContract(toSnakeCase(uiMsg));
				assert.ok(
					res.valid,
					`MpvInterface outbound payload for action '${uiMsg.action}' failed bridge contract: ${res.error}`,
				);
			}
		}
		console.log(`  [OK] Contract-validated ${capturedNativeMessages.length} real nativeLink + ${capturedUiMsgs.length} MpvInterface outbound payloads`);
	} finally {
		global.chrome = origChrome;
	}

	console.log("\nALL BRIDGE PROTOCOL TESTS PASSED! 🤝");
}

runTests()
	.then(() => {
		global.window = savedWindow;
	})
	.catch((err) => {
		global.window = savedWindow;
		console.error("\nTEST FAILED! ❌");
		console.error(err);
		process.exit(1);
	});
