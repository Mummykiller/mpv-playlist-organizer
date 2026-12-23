/**
 * JSDOM unit & integration tests for popup settings, backup, folders, playback quick-actions,
 * and popup.js preference/modal/keybind flows (Phase 6 & Section 7.3).
 */
const assert = require("node:assert").strict;
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "../..");

function createDomWithHtml(html, url = "https://extension.local/popup.html") {
	return new JSDOM(html, { url, runScripts: "outside-only" });
}

function installDomGlobals(dom) {
	const prev = {
		window: global.window,
		document: global.document,
		localStorageDesc: Object.getOwnPropertyDescriptor(global, "localStorage"),
		Event: global.Event,
		KeyboardEvent: global.KeyboardEvent,
		HTMLElement: global.HTMLElement,
		Node: global.Node,
		chrome: global.chrome,
	};
	global.window = dom.window;
	global.document = dom.window.document;
	Object.defineProperty(global, "localStorage", {
		value: dom.window.localStorage,
		writable: true,
		configurable: true,
	});
	global.Event = dom.window.Event;
	global.KeyboardEvent = dom.window.KeyboardEvent;
	global.HTMLElement = dom.window.HTMLElement;
	global.Node = dom.window.Node;
	return () => {
		global.window = prev.window;
		global.document = prev.document;
		if (prev.localStorageDesc) {
			Object.defineProperty(global, "localStorage", prev.localStorageDesc);
		} else {
			delete global.localStorage;
		}
		global.Event = prev.Event;
		global.KeyboardEvent = prev.KeyboardEvent;
		global.HTMLElement = prev.HTMLElement;
		global.Node = prev.Node;
		global.chrome = prev.chrome;
	};
}

async function testPopupBackup() {
	const dom = createDomWithHtml(`<!DOCTYPE html><html><body>
		<select id="folder-sel"><option value="Anime" selected>Anime</option></select>
		<div id="export-filename-modal" style="display:none;">
			<input id="export-filename-input" type="text" />
			<input id="export-opt-title" type="checkbox" checked />
			<input id="export-opt-lastplayed" type="checkbox" checked />
			<button id="export-save-btn"></button>
			<button id="export-cancel-btn"></button>
		</div>
		<div id="export-all-modal" style="display:none;">
			<div id="export-all-folder-list"></div>
			<input id="export-all-opt-title" type="checkbox" checked />
			<input id="export-all-opt-lastplayed" type="checkbox" checked />
			<button id="export-all-confirm-btn"></button>
			<button id="export-all-cancel-btn"></button>
		</div>
		<div id="import-selection-modal" style="display:none;">
			<select id="import-file-select"><option value="backup.json" selected>backup.json</option></select>
			<input id="import-opt-title" type="checkbox" checked />
			<input id="import-opt-lastplayed" type="checkbox" checked />
			<button id="import-confirm-btn"></button>
			<button id="import-cancel-btn"></button>
		</div>
		<button id="btn-export-data"></button>
		<button id="btn-mini-export-data"></button>
		<button id="btn-export-all"></button>
		<button id="btn-mini-export-all"></button>
		<button id="btn-open-export-folder"></button>
		<button id="btn-mini-open-export-folder"></button>
		<button id="btn-open-export-folder-alt"></button>
		<button id="btn-import-data"></button>
		<button id="btn-mini-import-data"></button>
		<button id="btn-import-settings"></button>
		<button id="btn-export-settings"></button>
	</body></html>`);

	const restore = installDomGlobals(dom);
	const sentMessages = [];
	const statuses = [];
	let releasePendingSend = null;

	global.chrome = {
		runtime: {
			id: "test-ext-id",
			lastError: null,
			sendMessage(msg, cb) {
				sentMessages.push(msg);
				if (msg.action === "get_all_folder_ids") {
					cb({ success: true, folderIds: ["Anime", "Music"] });
					return;
				}
				if (msg.action === "export_folder_playlist" || msg.action === "import_from_file" || msg.action === "export_all_playlists_separately") {
					releasePendingSend = () => cb({ success: true, message: `Done:${msg.action}` });
					return;
				}
				cb({ success: true, message: "OK" });
			},
		},
	};

	try {
		const { createBackupManager, isValidExportFilename } = await import(
			pathToFileURL(path.join(ROOT, "popup/popup_backup.js")).href
		);

		// Filename validator unit checks
		assert.strictEqual(isValidExportFilename("."), false, 'Reject "."');
		assert.strictEqual(isValidExportFilename(".."), false, 'Reject ".."');
		assert.strictEqual(isValidExportFilename("..."), false, 'Reject "..."');
		assert.strictEqual(isValidExportFilename("foo..bar"), false, 'Reject ".." traversal inside name');
		assert.strictEqual(isValidExportFilename("../evil"), false, "Reject slash traversal");
		assert.strictEqual(isValidExportFilename("my_backup.json"), true, "Accept normal filename with dot");
		assert.strictEqual(isValidExportFilename("mpv_playlist_2026-01"), true, "Accept normal filename");

		const manager = createBackupManager({
			uiManager: { folderSelect: document.getElementById("folder-sel") },
			showStatus: (text, isError) => statuses.push({ text, isError: Boolean(isError) }),
			populateFolderDropdowns: () => {},
			refreshPreferences: () => {},
			exportFilenameModal: document.getElementById("export-filename-modal"),
			exportFilenameInput: document.getElementById("export-filename-input"),
			exportSaveBtn: document.getElementById("export-save-btn"),
			exportCancelBtn: document.getElementById("export-cancel-btn"),
			importSelectionModal: document.getElementById("import-selection-modal"),
			importFileSelect: document.getElementById("import-file-select"),
			importConfirmBtn: document.getElementById("import-confirm-btn"),
			importCancelBtn: document.getElementById("import-cancel-btn"),
			exportDataBtn: document.getElementById("btn-export-data"),
			miniExportDataBtn: document.getElementById("btn-mini-export-data"),
			exportAllDataBtn: document.getElementById("btn-export-all"),
			miniExportAllDataBtn: document.getElementById("btn-mini-export-all"),
			openExportFolderBtn: document.getElementById("btn-open-export-folder"),
			miniOpenExportFolderBtn: document.getElementById("btn-mini-open-export-folder"),
			openExportFolderBtnAlt: document.getElementById("btn-open-export-folder-alt"),
			importDataBtn: document.getElementById("btn-import-data"),
			miniImportDataBtn: document.getElementById("btn-mini-import-data"),
			importSettingsBtn: document.getElementById("btn-import-settings"),
			exportSettingsBtn: document.getElementById("btn-export-settings"),
		});
		manager.bindBackupListeners();

		// Reject "." and ".." in single export
		const exportInput = document.getElementById("export-filename-input");
		const exportSaveBtn = document.getElementById("export-save-btn");
		for (const bad of [".", ".."]) {
			exportInput.value = bad;
			exportSaveBtn.click();
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.strictEqual(
			sentMessages.filter((m) => m.action === "export_folder_playlist").length,
			0,
			'Must not send export_folder_playlist for "." or ".."'
		);

		// Double-click guard on exportSaveBtn
		exportInput.value = "valid_export";
		exportSaveBtn.click();
		exportSaveBtn.click();
		assert.strictEqual(exportSaveBtn.disabled, true, "Save button disabled while export in flight");
		assert.strictEqual(
			sentMessages.filter((m) => m.action === "export_folder_playlist").length,
			1,
			"Double-click sends export_folder_playlist only once"
		);
		releasePendingSend();
		await new Promise((r) => setTimeout(r, 15));
		assert.strictEqual(exportSaveBtn.disabled, false, "Save button re-enabled after export completes");

		// Validate customNames in Export All
		document.getElementById("btn-export-all").click();
		await new Promise((r) => setTimeout(r, 15));
		const customInputs = document.querySelectorAll(".export-all-name-input");
		assert.strictEqual(customInputs.length, 2);
		customInputs[0].value = "..";
		document.getElementById("export-all-confirm-btn").click();
		await new Promise((r) => setTimeout(r, 10));
		assert.strictEqual(
			sentMessages.filter((m) => m.action === "export_all_playlists_separately").length,
			0,
			"Invalid customName blocks export_all_playlists_separately"
		);
		assert.strictEqual(
			document.getElementById("export-all-modal").style.display,
			"flex",
			"Modal stays open when customName validation fails"
		);

		// Valid customNames + double-click guard
		customInputs[0].value = "anime_backup";
		customInputs[1].value = "music_backup";
		const confirmAllBtn = document.getElementById("export-all-confirm-btn");
		confirmAllBtn.click();
		confirmAllBtn.click();
		assert.strictEqual(
			sentMessages.filter((m) => m.action === "export_all_playlists_separately").length,
			1,
			"Double-click sends export_all_playlists_separately only once"
		);
		releasePendingSend();
		await new Promise((r) => setTimeout(r, 15));
		assert.strictEqual(document.getElementById("export-all-modal").style.display, "none");

		// Double-click guard on importConfirmBtn
		const importConfirmBtn = document.getElementById("import-confirm-btn");
		importConfirmBtn.click();
		importConfirmBtn.click();
		assert.strictEqual(
			sentMessages.filter((m) => m.action === "import_from_file").length,
			1,
			"Double-click sends import_from_file only once"
		);
		releasePendingSend();
		await new Promise((r) => setTimeout(r, 15));
		assert.strictEqual(importConfirmBtn.disabled, false);
	} finally {
		restore();
		dom.window.close();
	}
}

async function testSettingsLists() {
	const dom = createDomWithHtml(`<!DOCTYPE html><html><body>
		<input id="restricted-domain-input" type="text" />
		<div id="restricted-domains-list-container"></div>
		<input id="scraper-filter-input" type="text" />
		<div id="scraper-filter-list-container"></div>
	</body></html>`);
	const restore = installDomGlobals(dom);

	try {
		const lists = await import(
			pathToFileURL(path.join(ROOT, "popup/settings_lists.js")).href
		);

		// Domain normalization & validation
		assert.strictEqual(lists.normalizeRestrictedDomain("localhost"), "localhost");
		assert.strictEqual(lists.normalizeRestrictedDomain("localhost:8080"), "localhost");
		assert.strictEqual(lists.normalizeRestrictedDomain("http://localhost:3000/watch"), "localhost");
		assert.strictEqual(lists.normalizeRestrictedDomain("example.com:8443/path"), "example.com");
		assert.strictEqual(lists.normalizeRestrictedDomain("xn--bcher-kva.example"), "xn--bcher-kva.example");
		assert.strictEqual(lists.normalizeRestrictedDomain("example.xn--p1ai:443"), "example.xn--p1ai");
		assert.strictEqual(lists.normalizeRestrictedDomain("sub.domain.co.uk"), "sub.domain.co.uk");
		assert.strictEqual(lists.normalizeRestrictedDomain("invalid"), null);
		assert.strictEqual(lists.normalizeRestrictedDomain("-bad.com"), null);
		assert.strictEqual(lists.normalizeRestrictedDomain("a..b.com"), null);
		assert.strictEqual(lists.normalizeRestrictedDomain("javascript:alert(1)"), null);
		assert.strictEqual(lists.normalizeRestrictedDomain("has space.com"), null);

		// Serialized pill list edits under async storage delay
		let storedPrefs = { restrictedDomains: [], scraperFilterWords: [] };
		const statuses = [];
		const ctx = {
			showStatus: (msg, isErr) => statuses.push({ msg, isErr: Boolean(isErr) }),
			async sendMessageAsync(msg) {
				await new Promise((r) => setTimeout(r, 10));
				if (msg.action === "get_ui_preferences") {
					return {
						success: true,
						preferences: {
							restrictedDomains: [...storedPrefs.restrictedDomains],
							scraperFilterWords: [...storedPrefs.scraperFilterWords],
						},
					};
				}
				if (msg.action === "set_ui_preferences") {
					storedPrefs = { ...storedPrefs, ...msg.preferences };
					return { success: true };
				}
				return { success: true };
			},
		};

		const domainInput = document.getElementById("restricted-domain-input");
		domainInput.value = "localhost:3000";
		const p1 = lists.addRestrictedDomain(ctx);
		domainInput.value = "xn--bcher-kva.example:8080";
		const p2 = lists.addRestrictedDomain(ctx);
		domainInput.value = "example.xn--p1ai";
		const p3 = lists.addRestrictedDomain(ctx);
		await Promise.all([p1, p2, p3]);

		assert.deepStrictEqual(
			storedPrefs.restrictedDomains,
			["localhost", "xn--bcher-kva.example", "example.xn--p1ai"],
			"Concurrent restricted domain additions serialize without clobbering"
		);

		const filterInput = document.getElementById("scraper-filter-input");
		filterInput.value = "promo";
		const f1 = lists.addScraperFilterWord(ctx);
		filterInput.value = "teaser";
		const f2 = lists.addScraperFilterWord(ctx);
		await Promise.all([f1, f2]);
		assert.deepStrictEqual(
			storedPrefs.scraperFilterWords,
			["promo", "teaser"],
			"Concurrent scraper filter word additions serialize without clobbering"
		);
	} finally {
		restore();
		dom.window.close();
	}
}

async function testOptionsManagerClampingGuardsAndSimpleGeometry() {
	const realHtml = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
	const dom = createDomWithHtml(realHtml);
	const restore = installDomGlobals(dom);

	try {
		// Verify #custom-geometry-container does NOT carry .setting-advanced in popup.html
		const customGeoEl = document.getElementById("custom-geometry-container");
		assert.ok(customGeoEl, "#custom-geometry-container exists in popup.html");
		assert.strictEqual(
			customGeoEl.classList.contains("setting-advanced"),
			false,
			"#custom-geometry-container must not have .setting-advanced so it works in Simple Mode"
		);
		assert.strictEqual(document.getElementById("new-folder-name").getAttribute("maxlength"), "128");
		assert.strictEqual(document.getElementById("mini-new-folder-name").getAttribute("maxlength"), "128");
		assert.strictEqual(document.getElementById("rename-folder-input").getAttribute("maxlength"), "128");

		const { OptionsManager } = await import(
			pathToFileURL(path.join(ROOT, "utils/settings.js")).href
		);
		const settingsUi = await import(
			pathToFileURL(path.join(ROOT, "popup/settings_ui.js")).href
		);

		// Direct clamping checks
		assert.strictEqual(settingsUi.clampNumericPreference("autoAddInactivityTimeout", 1), 5);
		assert.strictEqual(settingsUi.clampNumericPreference("autoAddInactivityTimeout", 9999), 3600);
		assert.strictEqual(settingsUi.clampNumericPreference("autoAddInactivityTimeout", ""), 30);
		assert.strictEqual(settingsUi.clampNumericPreference("autoAddInactivityTimeout", "not-a-num"), 30);
		assert.strictEqual(settingsUi.clampNumericPreference("cacheSecs", 2), 10);
		assert.strictEqual(settingsUi.clampNumericPreference("cacheSecs", 100000), 86400);
		assert.strictEqual(settingsUi.clampNumericPreference("demuxerReadaheadSecs", 0), 10);
		assert.strictEqual(settingsUi.clampNumericPreference("demuxerReadaheadSecs", 999999), 86400);
		assert.strictEqual(settingsUi.clampNumericPreference("ytdlpConcurrentFragments", 0), 1);
		assert.strictEqual(settingsUi.clampNumericPreference("ytdlpConcurrentFragments", 99), 16);
		assert.strictEqual(settingsUi.clampNumericPreference("reconnectDelay", 0), 1);
		assert.strictEqual(settingsUi.clampNumericPreference("reconnectDelay", 99), 30);
		assert.strictEqual(settingsUi.clampNumericPreference("popupWidth", 200), 400);
		assert.strictEqual(settingsUi.clampNumericPreference("popupWidth", 1200), 780);
		assert.strictEqual(settingsUi.clampNumericPreference("anilistImageHeight", 10), 40);
		assert.strictEqual(settingsUi.clampNumericPreference("anilistImageHeight", 500), 200);

		const sentSaves = [];
		let holdSaveResolve = null;
		let shouldHoldSave = false;

		const optionsManager = new OptionsManager({
			sendMessageAsync: (msg) => {
				if (msg.action === "set_ui_preferences") {
					sentSaves.push(msg.preferences);
					if (shouldHoldSave) {
						return new Promise((resolve) => {
							holdSaveResolve = () => resolve({ success: true });
						});
					}
				}
				return Promise.resolve({ success: true });
			},
			showStatus: () => {},
			fetchAniListReleases: () => {},
		});
		optionsManager.initializeEventListeners();

		// Populate baseline prefs
		optionsManager.updateAllPreferencesUI({
			launchGeometry: "",
			autoAddInactivityTimeout: 45,
			cacheSecs: 500,
			demuxerReadaheadSecs: 500,
			ytdlpConcurrentFragments: 4,
			reconnectDelay: 4,
			popupWidth: 600,
			anilistImageHeight: 126,
			ffmpegPath: "/usr/bin/ffmpeg",
		});

		// Simple mode + selecting "custom" on #geometry-select reveals #custom-geometry-container and saves ONCE immediately
		optionsManager.setSettingsMode("simple");
		const geoSelect = document.getElementById("geometry-select");
		sentSaves.length = 0;
		geoSelect.value = "custom";
		geoSelect.dispatchEvent(new dom.window.Event("change"));
		await new Promise((r) => setTimeout(r, 250));
		assert.strictEqual(customGeoEl.style.display, "flex", "Custom geometry container shown in Simple Mode");
		assert.strictEqual(sentSaves.length, 1, "Geometry change triggers a single immediate save (no duplicate)");
		assert.strictEqual(sentSaves[0].launchGeometry, "custom");

		// Numeric clamping on saveAllPreferences (out-of-range & empty/NaN fallback)
		document.getElementById("auto-add-timeout-input").value = "";
		document.getElementById("cache-secs-input").value = "999999";
		document.getElementById("demuxer-readahead-secs-input").value = "1";
		document.getElementById("ytdlp-concurrent-fragments-input").value = "50";
		document.getElementById("reconnect-delay-input").value = "0";
		document.getElementById("popup-width-slider").value = "400";
		document.getElementById("anilist-image-height-slider").value = "40";
		sentSaves.length = 0;
		await optionsManager.saveAllPreferences();
		const lastSaved = sentSaves[sentSaves.length - 1];
		assert.strictEqual(lastSaved.autoAddInactivityTimeout, 45, "Empty numeric falls back to last valid value");
		assert.strictEqual(lastSaved.cacheSecs, 86400, "cacheSecs clamped to max 86400");
		assert.strictEqual(lastSaved.demuxerReadaheadSecs, 10, "demuxerReadaheadSecs clamped to min 10");
		assert.strictEqual(lastSaved.ytdlpConcurrentFragments, 16, "ytdlpConcurrentFragments clamped to max 16");
		assert.strictEqual(lastSaved.reconnectDelay, 1, "reconnectDelay clamped to min 1");

		// Active-element clobber guard: focused input must not be overwritten by updateAllPreferencesUI
		const ffmpegInput = document.getElementById("ffmpeg-path-input");
		ffmpegInput.focus();
		assert.strictEqual(document.activeElement, ffmpegInput);
		ffmpegInput.value = "/custom/local/ffmpeg";
		optionsManager.updateAllPreferencesUI({
			ffmpegPath: "/stale/server/ffmpeg",
			nodePath: "/usr/bin/node",
		});
		assert.strictEqual(
			ffmpegInput.value,
			"/custom/local/ffmpeg",
			"Focused input must not be clobbered by preferences_changed"
		);
		assert.strictEqual(
			document.getElementById("node-path-input").value,
			"/usr/bin/node",
			"Unfocused input still updates normally"
		);

		// In-flight save guard: while a local save is in flight, updateAllPreferencesUI skips overwriting controls
		ffmpegInput.blur();
		shouldHoldSave = true;
		const savePromise = optionsManager.saveAllPreferences();
		document.getElementById("node-path-input").value = "/my/in-flight/node";
		optionsManager.updateAllPreferencesUI({ nodePath: "/stale/node" });
		assert.strictEqual(
			document.getElementById("node-path-input").value,
			"/my/in-flight/node",
			"In-flight local save prevents stale updateAllPreferencesUI overwrite"
		);
		holdSaveResolve();
		shouldHoldSave = false;
		await savePromise;

		// Flush pending debounced text-input writes on pagehide
		sentSaves.length = 0;
		ffmpegInput.value = "/flushed/on/pagehide";
		ffmpegInput.dispatchEvent(new dom.window.Event("input"));
		assert.strictEqual(sentSaves.length, 0, "Debounced input not yet sent before 200ms");
		dom.window.dispatchEvent(new dom.window.Event("pagehide"));
		assert.strictEqual(sentSaves.length, 1, "pagehide immediately flushes pending debounced save");
		assert.strictEqual(sentSaves[0].ffmpegPath, "/flushed/on/pagehide");

		// Category filter re-applied after updateAllPreferencesUI (e.g. Favorites tab with empty favorites keeps sections hidden)
		optionsManager.favoriteSettings.clear();
		optionsManager.applyCategoryFilter("favorites");
		optionsManager.updateAllPreferencesUI({ performanceProfile: "ultra", enableAnilistIntegration: true });
		const ultraContainer = document.getElementById("ultra-options-container");
		assert.strictEqual(
			ultraContainer.style.display,
			"none",
			"updateAllPreferencesUI re-applies Favorites filter so hidden containers do not leak into view"
		);

		// Keybind recording state tracking
		assert.strictEqual(optionsManager.isRecording(), false);
		const recordBtn = document.querySelector(".btn-record-keybind");
		const kbInput = recordBtn.parentElement.querySelector("input");
		recordBtn.click();
		assert.strictEqual(optionsManager.isRecording(), true);
		optionsManager.stopRecording();
		assert.strictEqual(optionsManager.isRecording(), false);
		assert.notStrictEqual(kbInput.value, "Press combination...");
	} finally {
		restore();
		dom.window.close();
	}
}

async function testFoldersAndPlaybackQuickActions() {
	const dom = createDomWithHtml(`<!DOCTYPE html><html><body>
		<select id="remove-folder-select"><option value="Default" selected>Default</option></select>
		<select id="mini-folder-select"><option value="Default" selected>Default</option></select>
		<input id="new-folder-name" type="text" />
		<button id="btn-remove-folder"></button>
		<button id="btn-rename-folder"></button>
		<div id="rename-folder-modal" style="display:none;">
			<input id="rename-folder-input" type="text" />
			<button id="rename-save-btn"></button>
			<button id="rename-cancel-btn"></button>
		</div>
		<button id="btn-toggle-reorder">Reorder</button>
		<button id="btn-mini-toggle-reorder"></button>
		<div id="reorder-container" style="display:none;"></div>
		<div id="mini-reorder-container" style="display:none;"></div>
		<div id="rename-remove-controls"></div>
		<div id="quick-actions-bar" class="quick-actions-bar">
			<button class="quick-action-btn" id="btn-quick-a"></button>
			<button class="quick-action-btn" id="btn-quick-c"></button>
			<button class="quick-action-btn btn-disconnected-toggle" id="btn-quick-d"></button>
		</div>
		<div id="playlist-container"></div>
		<button id="btn-mini-play"></button>
		<button id="btn-mini-add"></button>
		<button id="btn-mini-clear"></button>
		<button id="btn-mini-close-mpv"></button>
		<span id="mini-item-count">0</span>
	</body></html>`);
	const restore = installDomGlobals(dom);

	const statuses = [];
	const sent = [];
	let failGetAllFolders = false;
	let failSetFolderOrder = false;

	global.chrome = {
		runtime: {
			id: "test-ext-id",
			lastError: null,
			sendMessage(msg, cb) {
				sent.push(msg);
				if (msg.action === "get_all_folder_ids") {
					if (failGetAllFolders) cb({ success: false, error: "Storage error" });
					else cb({ success: true, folderIds: ["Default", "Movies"] });
					return;
				}
				if (msg.action === "set_folder_order") {
					cb(failSetFolderOrder ? { success: false, error: "Order rejected" } : { success: true });
					return;
				}
				cb({ success: true });
			},
		},
	};

	try {
		const { createFolderManager } = await import(
			pathToFileURL(path.join(ROOT, "popup/popup_folders.js")).href
		);
		const { createPlaybackManager } = await import(
			pathToFileURL(path.join(ROOT, "popup/popup_playback.js")).href
		);

		const folderMgr = createFolderManager({
			uiManager: {
				activeMode: "full",
				isMiniView: () => false,
				folderSelect: document.getElementById("remove-folder-select"),
				newFolderNameInput: document.getElementById("new-folder-name"),
			},
			showStatus: (msg, isError) => statuses.push({ msg, isError: Boolean(isError) }),
			showPopupConfirmation: async () => true,
			removeFolderSelect: document.getElementById("remove-folder-select"),
			miniFolderSelect: document.getElementById("mini-folder-select"),
			removeFolderBtn: document.getElementById("btn-remove-folder"),
			renameFolderBtn: document.getElementById("btn-rename-folder"),
			renameFolderModal: document.getElementById("rename-folder-modal"),
			renameFolderInput: document.getElementById("rename-folder-input"),
			renameSaveBtn: document.getElementById("rename-save-btn"),
			renameCancelBtn: document.getElementById("rename-cancel-btn"),
			toggleReorderBtn: document.getElementById("btn-toggle-reorder"),
			miniToggleReorderBtn: document.getElementById("btn-mini-toggle-reorder"),
			reorderContainer: document.getElementById("reorder-container"),
			miniReorderContainer: document.getElementById("mini-reorder-container"),
			getRefreshPlaylist: () => () => {},
		});
		folderMgr.bindFolderListeners();

		// 128-char folder name accepted; 129-char rejected
		const nameInput = document.getElementById("new-folder-name");
		nameInput.value = "a".repeat(129);
		folderMgr.handleCreateFolder();
		assert.strictEqual(sent.filter((m) => m.action === "create_folder").length, 0, "129-char folder rejected");
		nameInput.value = "a".repeat(128);
		folderMgr.handleCreateFolder();
		await new Promise((r) => setTimeout(r, 10));
		assert.strictEqual(sent.filter((m) => m.action === "create_folder").length, 1, "128-char folder accepted");

		// toggleReorderMode cancels cleanly on get_all_folder_ids failure
		failGetAllFolders = true;
		await folderMgr.toggleReorderMode();
		assert.strictEqual(
			document.getElementById("reorder-container").style.display,
			"none",
			"Reorder mode cancels and hides container on get_all_folder_ids error"
		);
		assert.strictEqual(
			document.getElementById("btn-toggle-reorder").classList.contains("active"),
			false,
			"Reorder button deactivated after error"
		);

		// toggleReorderMode checks res?.success on set_folder_order
		failGetAllFolders = false;
		failSetFolderOrder = true;
		await folderMgr.toggleReorderMode(); // open
		statuses.length = 0;
		await folderMgr.toggleReorderMode(); // save -> fails
		assert.ok(
			statuses.some((s) => s.isError && s.msg.includes("Order rejected")),
			"set_folder_order failure reports error status"
		);

		// Playback quick-action mode classes & resetQuickActionModes()
		const pbMgr = createPlaybackManager({
			popupState: { currentPlaylist: [] },
			showStatus: (msg, isError) => statuses.push({ msg, isError: Boolean(isError) }),
			showPopupConfirmation: async () => true,
			miniFolderSelect: document.getElementById("mini-folder-select"),
			miniPlayBtn: document.getElementById("btn-mini-play"),
			miniAddBtn: document.getElementById("btn-mini-add"),
			miniClearBtn: document.getElementById("btn-mini-clear"),
			miniCloseMpvBtn: document.getElementById("btn-mini-close-mpv"),
			miniItemCountSpan: document.getElementById("mini-item-count"),
			playlistContainer: document.getElementById("playlist-container"),
			getPlaylistRenderer: () => null,
			getCachedPrefs: () => ({}),
			getCurrentDetectedUrl: () => null,
			addDragDropListeners: folderMgr.addDragDropListeners,
			getDraggedItem: folderMgr.getDraggedItem,
		});
		pbMgr.bindPlaybackListeners();

		const btnA = document.getElementById("btn-quick-a");
		const btnC = document.getElementById("btn-quick-c");
		const btnD = document.getElementById("btn-quick-d");

		// Right-click btn-quick-a -> pick-start-mode-active on button
		btnA.oncontextmenu(new dom.window.Event("contextmenu"));
		assert.ok(btnA.classList.contains("active") && btnA.classList.contains("pick-start-mode-active"));

		// Click btn-quick-c -> live-reorder-active on button
		btnC.click();
		assert.ok(btnC.classList.contains("active") && btnC.classList.contains("live-reorder-active"));
		assert.strictEqual(btnA.classList.contains("pick-start-mode-active"), false);

		// Click btn-quick-d -> selection-mode-active on button
		btnD.click();
		assert.ok(btnD.classList.contains("active") && btnD.classList.contains("selection-mode-active"));
		assert.strictEqual(btnC.classList.contains("live-reorder-active"), false);

		// resetQuickActionModes clears everything including smart-sync-pending
		btnC.classList.add("smart-sync-pending");
		pbMgr.resetQuickActionModes();
		assert.strictEqual(btnD.classList.contains("selection-mode-active"), false);
		assert.strictEqual(btnD.classList.contains("active"), false);
		assert.strictEqual(btnC.classList.contains("smart-sync-pending"), false);
		assert.strictEqual(
			document.getElementById("playlist-container").classList.contains("selection-mode-active"),
			false
		);
	} finally {
		restore();
		dom.window.close();
	}
}

async function testPopupJsIntegrationFlows() {
	const realHtml = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
	const dom = createDomWithHtml(realHtml);
	const restore = installDomGlobals(dom);

	const runtimeListeners = [];
	const getUiPrefsCalls = [];
	const setUiPrefsCalls = [];
	let windowClosedCount = 0;

	dom.window.close = () => {
		windowClosedCount++;
	};
	global.window.MPV_INTERNAL = {
		playbackStateManager: {
			state: {},
			subscribe() {},
			update() {},
			setLoading() {},
			requestSync() {},
		},
	};
	global.SHINKU_YT_DEFAULTS = {};
	global.SHINKU_YT_QUALITIES = [];
	global.SHINKU_YT_UI_SCHEMA = [];

	global.chrome = {
		runtime: {
			id: "test-ext-id",
			lastError: null,
			connect: () => ({ onMessage: { addListener() {} } }),
			onMessage: {
				addListener(fn) {
					runtimeListeners.push(fn);
				},
			},
			sendMessage(msg, cb) {
				const reply = (res) => {
					if (typeof cb === "function") cb(res);
					return Promise.resolve(res);
				};
				if (msg?.action === "get_ui_preferences") {
					getUiPrefsCalls.push(msg);
					return reply({
						success: true,
						preferences: {
							mode: "full",
							kbOpenPopup: "Alt+P",
							showMinimizedStub: true,
							launchGeometry: "",
						},
					});
				}
				if (msg?.action === "set_ui_preferences") {
					setUiPrefsCalls.push(msg);
					return reply({ success: true });
				}
				if (msg?.action === "get_ui_state_for_tab") {
					return reply({
						success: true,
						state: {
							minimized: true,
							detectedUrl: "https://example.com/stream.m3u8",
							preferences: {
								mode: "minimized", // Domain override must NOT clobber global #default-ui-mode-select
								showMinimizedStub: false,
							},
						},
					});
				}
				if (msg?.action === "get_native_host_status") {
					return reply({ success: true, status: "online" });
				}
				if (msg?.action === "get_auto_add_state") {
					return reply({ success: true, active: false });
				}
				if (msg?.action === "get_playlist") {
					return reply({ success: true, list: [], isRunning: false });
				}
				return reply({ success: true });
			},
		},
		storage: {
			local: {
				async get() {
					return {
						mpv_settings: {
							uiPreferences: { global: { mode: "full", kbOpenPopup: "Alt+P" } },
							lastUsedFolderId: "Default",
						},
						mpv_folder_index: ["Default"],
						mpv_playback_cache: {},
						shinkuYtToolsEnabled: false,
					};
				},
				async set() {},
			},
			onChanged: { addListener() {} },
		},
		tabs: {
			async query() {
				return [{ id: 77, url: "https://example.com/watch" }];
			},
			sendMessage(_tabId, _msg, cb) {
				if (typeof cb === "function") cb({ success: true });
			},
		},
	};

	try {
		await import(`${pathToFileURL(path.join(ROOT, "popup.js")).href}?t=${Date.now()}`);
		dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
		await new Promise((r) => setTimeout(r, 80));

		// 1. Startup fetched global preferences (no tabId) and did not overwrite #default-ui-mode-select with domain override "minimized"
		assert.ok(getUiPrefsCalls.length >= 1, "get_ui_preferences called on startup");
		assert.strictEqual(
			getUiPrefsCalls.every((c) => c.tabId === undefined),
			true,
			"get_ui_preferences omits tabId so domain mode overrides do not leak into global settings"
		);
		assert.strictEqual(
			document.getElementById("default-ui-mode-select").value,
			"full",
			"#default-ui-mode-select retains global mode 'full' despite tab domain mode 'minimized'"
		);
		assert.strictEqual(
			document.getElementById("btn-mini-toggle-stub").classList.contains("active-toggle"),
			false,
			"Tab-specific quick toggle reflects uiState.preferences.showMinimizedStub"
		);

		// 2. preferences_changed also omits tabId and does not clobber tab-specific mini stub toggle
		const callsBefore = getUiPrefsCalls.length;
		for (const fn of runtimeListeners) {
			fn({ action: "preferences_changed" }, {}, () => {});
		}
		await new Promise((r) => setTimeout(r, 30));
		assert.ok(getUiPrefsCalls.length > callsBefore, "preferences_changed triggers get_ui_preferences");
		assert.strictEqual(
			getUiPrefsCalls[getUiPrefsCalls.length - 1].tabId,
			undefined,
			"preferences_changed fetches global preferences without tabId"
		);
		assert.strictEqual(
			document.getElementById("btn-mini-toggle-stub").classList.contains("active-toggle"),
			false,
			"Global preferences_changed does not clobber tab-specific mini stub toggle"
		);

		// 2b. Clicking #btn-mini-toggle-stub sends active tabId so it saves per-site, not globally
		const stubBtn = document.getElementById("btn-mini-toggle-stub");
		stubBtn.click();
		await new Promise((r) => setTimeout(r, 30));
		assert.strictEqual(setUiPrefsCalls.length, 1, "Clicking #btn-mini-toggle-stub calls set_ui_preferences");
		assert.strictEqual(setUiPrefsCalls[0].tabId, 77, "#btn-mini-toggle-stub includes active tabId for per-site persistence");
		assert.strictEqual(
			setUiPrefsCalls[0].preferences?.showMinimizedStub,
			true,
			"#btn-mini-toggle-stub toggles from tab-specific false -> true (not global true -> false)"
		);
		assert.strictEqual(
			stubBtn.classList.contains("active-toggle"),
			true,
			"#btn-mini-toggle-stub updates active-toggle class optimistically"
		);

		// 3. #btn-mini-manage-folders toggles display: "flex"
		const manageBtn = document.getElementById("btn-mini-manage-folders");
		const managePanel = document.getElementById("mini-folder-management-controls");
		manageBtn.click();
		assert.strictEqual(managePanel.style.display, "flex", "#btn-mini-manage-folders opens with display: flex");
		manageBtn.click();
		assert.strictEqual(managePanel.style.display, "none", "#btn-mini-manage-folders hides on second click");

		// 4. detected_url_changed clears .url-in-playlist
		const miniAddBtn = document.getElementById("btn-mini-add");
		miniAddBtn.classList.add("url-in-playlist");
		for (const fn of runtimeListeners) {
			fn({ action: "detected_url_changed", tabId: 77, url: "https://example.com/new.m3u8" }, {}, () => {});
		}
		await new Promise((r) => setTimeout(r, 30));
		assert.strictEqual(
			miniAddBtn.classList.contains("url-in-playlist"),
			false,
			"detected_url_changed clears stale .url-in-playlist class"
		);

		// 5. Keybind recording guard: pressing kbOpenPopup ("Alt+P") while recording does NOT close popup
		const kbOpenInput = document.getElementById("kb-open-popup-input");
		const recordBtn = kbOpenInput.parentElement.querySelector(".btn-record-keybind");
		recordBtn.click();
		const altPEvent = new dom.window.KeyboardEvent("keydown", {
			key: "p",
			altKey: true,
			bubbles: true,
			cancelable: true,
		});
		recordBtn.dispatchEvent(altPEvent);
		assert.strictEqual(windowClosedCount, 0, "Pressing kbOpenPopup while recording must NOT close popup");
		assert.strictEqual(kbOpenInput.value, "Alt+P", "Keybind recorder captures Alt+P cleanly");

		// Pressing Alt+P when NOT recording closes popup
		dom.window.document.body.dispatchEvent(
			new dom.window.KeyboardEvent("keydown", {
				key: "p",
				altKey: true,
				bubbles: true,
				cancelable: true,
			})
		);
		assert.strictEqual(windowClosedCount, 1, "Pressing kbOpenPopup outside recording closes popup");

		// 6. Switching to YouTube Tools tab resets quick actions, closes open MPV modals, and clears #status-message
		const btnD = document.getElementById("btn-quick-d");
		btnD.click();
		assert.strictEqual(btnD.classList.contains("selection-mode-active"), true);
		document.getElementById("rename-folder-modal").style.display = "flex";
		const statusEl = document.getElementById("status-message");
		statusEl.textContent = "Some MPV status";
		statusEl.classList.add("visible");

		const ytTabBtn = document.querySelector('#popup-extension-tabs .ext-tab-btn[data-ext-tab="yt"]');
		ytTabBtn.click();
		assert.strictEqual(btnD.classList.contains("selection-mode-active"), false, "onHideMpvView resets quick action modes");
		assert.strictEqual(document.getElementById("rename-folder-modal").style.display, "none", "onHideMpvView closes open MPV modal");
		assert.strictEqual(statusEl.textContent, "", "onHideMpvView clears #status-message");
	} finally {
		restore();
		dom.window.close();
	}
}

async function main() {
	await testPopupBackup();
	await testSettingsLists();
	await testOptionsManagerClampingGuardsAndSimpleGeometry();
	await testFoldersAndPlaybackQuickActions();
	await testPopupJsIntegrationFlows();
	console.log("All Popup & Settings JSDOM tests passed!");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
