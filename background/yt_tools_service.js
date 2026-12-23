/**
 * Manages the optional, isolated "Shinku's YouTube Tools" sub-extension.
 * Disabled by default; dynamically registers/unregisters MAIN & ISOLATED
 * content scripts via chrome.scripting without modifying manifest.json.
 */

import { logger } from "../utils/SystemLogger.module.js";

const YT_TOOLS_MATCHES = ["https://www.youtube.com/*", "https://m.youtube.com/*", "https://youtube.com/*"];
const ALLOWED_YT_HOSTS = new Set(["www.youtube.com", "m.youtube.com", "youtube.com"]);
const ALLOWED_THUMBNAIL_HOSTS = new Set(["i.ytimg.com", "i9.ytimg.com"]);
const MAX_LIBRARY_ENTRIES = 1000;
const MAX_THUMBNAIL_URL_LEN = 256;
const MAX_VIDEO_URL_LEN = 512;
const IS_STANDALONE_BUILD = false;
const YT_BRIDGE_SCRIPT_ID = "shinku-yt-bridge";
const YT_MAIN_SCRIPT_ID = "shinku-yt-main";
export const YT_LIBRARY_MENU_ID = "shinku-yt-save-library";
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const MPV_ACTION_ICONS = {
	16: "images/icon16.png",
	32: "images/icon32.png",
	48: "images/icon48.png",
	128: "images/icon128.png",
};

const YT_ACTION_ICONS = {
	16: "yt-tools/icons/icon16.png",
	32: "yt-tools/icons/icon32.png",
	48: "yt-tools/icons/icon48.png",
	128: "yt-tools/icons/icon128.png",
};

let actionIconSyncInitialized = false;
let iconSyncGeneration = 0;
let registrationQueue = Promise.resolve();
let libraryWriteQueue = Promise.resolve();
const tabIconSyncQueues = new Map();
const tabIconSeq = new Map();

function isValidVideoId(id) {
	return typeof id === "string" && VALID_VIDEO_ID_RE.test(id) && !FORBIDDEN_KEYS.has(id);
}

export function isAllowedYouTubeThumbnailUrl(value) {
	if (typeof value !== "string" || !value || value.length > MAX_THUMBNAIL_URL_LEN) return false;
	try {
		const parsed = new URL(value);
		if (parsed.protocol !== "https:") return false;
		if (parsed.username || parsed.password || parsed.port) return false;
		return ALLOWED_THUMBNAIL_HOSTS.has(parsed.hostname.toLowerCase());
	} catch (_err) {
		return false;
	}
}

export function isAllowedYouTubeVideoUrl(value) {
	if (typeof value !== "string" || !value || value.length > MAX_VIDEO_URL_LEN) return false;
	try {
		const parsed = new URL(value);
		if (parsed.protocol !== "https:") return false;
		if (parsed.username || parsed.password || parsed.port) return false;
		const host = parsed.hostname.toLowerCase();
		return ALLOWED_YT_HOSTS.has(host) || host === "youtu.be";
	} catch (_err) {
		return false;
	}
}

function isYouTubeUrl(urlStr) {
	if (!urlStr || typeof urlStr !== "string") return false;
	try {
		const parsed = new URL(urlStr);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
		const host = parsed.hostname.toLowerCase();
		return ALLOWED_YT_HOSTS.has(host);
	} catch (_err) {
		return false;
	}
}

async function getDominantIconState() {
	const { shinkuYtToolsEnabled, shinkuExtensionSettings } = await chrome.storage.local.get([
		"shinkuYtToolsEnabled",
		"shinkuExtensionSettings",
	]);
	const enabled = Boolean(shinkuYtToolsEnabled);
	const playlistManager = shinkuExtensionSettings?.["playlist-manager"];
	const categoryEnabled = playlistManager?.["playlist-manager"] !== false;
	const dominant = Boolean(playlistManager?.["yt-dominant-on-youtube"]);
	return enabled && categoryEnabled && dominant;
}

async function _performSyncTabActionIcon(tabId, url, dominantOverride = null) {
	if (IS_STANDALONE_BUILD || !tabId || !chrome?.action?.setIcon) return;
	try {
		const dominantEnabled = dominantOverride === null ? await getDominantIconState() : Boolean(dominantOverride);
		const isDominant = dominantEnabled && isYouTubeUrl(url);
		await chrome.action.setIcon({
			tabId,
			path: isDominant ? YT_ACTION_ICONS : MPV_ACTION_ICONS,
		});
		if (chrome.action.setTitle) {
			await chrome.action.setTitle({
				tabId,
				title: isDominant ? "Shinku's YouTube Tools" : "MPV Playlist Organizer",
			});
		}
	} catch (e) {
		logger.debug(`[YT Tools] syncTabActionIcon skipped for tab ${tabId}: ${e?.message}`);
	}
}

export function syncTabActionIcon(tabId, url, dominantOverride = null) {
	if (IS_STANDALONE_BUILD || !tabId || !chrome?.action?.setIcon) return Promise.resolve();
	const prev = tabIconSyncQueues.get(tabId) || Promise.resolve();
	const next = prev.then(() => _performSyncTabActionIcon(tabId, url, dominantOverride));
	const settled = next.catch(() => {});
	tabIconSyncQueues.set(tabId, settled);
	settled.then(() => {
		if (tabIconSyncQueues.get(tabId) === settled) {
			tabIconSyncQueues.delete(tabId);
		}
	});
	return next;
}

async function syncAllTabActionIcons() {
	if (IS_STANDALONE_BUILD || !chrome?.tabs?.query || !chrome?.action?.setIcon) return;
	const gen = ++iconSyncGeneration;
	const seqSnapshot = new Map(tabIconSeq);
	try {
		const dominantState = await getDominantIconState();
		if (gen !== iconSyncGeneration) return;
		const tabs = await chrome.tabs.query({});
		if (gen !== iconSyncGeneration) return;
		await Promise.allSettled(
			tabs
				.filter((tab) => {
					if (!tab?.id) return false;
					return (tabIconSeq.get(tab.id) || 0) === (seqSnapshot.get(tab.id) || 0);
				})
				.map((tab) => syncTabActionIcon(tab.id, tab.url || tab.pendingUrl || "", dominantState))
		);
	} catch (e) {
		logger.debug(`[YT Tools] syncAllTabActionIcons skipped: ${e?.message}`);
	}
}

export function initYtToolsActionIconSync() {
	if (IS_STANDALONE_BUILD || actionIconSyncInitialized) return;
	actionIconSyncInitialized = true;

	if (chrome?.storage?.onChanged) {
		chrome.storage.onChanged.addListener((changes, areaName) => {
			if (areaName !== "local") return;
			if (changes.shinkuYtToolsEnabled || changes.shinkuExtensionSettings) {
				syncAllTabActionIcons().catch((e) =>
					logger.debug(`[YT Tools] storage icon sync skipped: ${e?.message}`)
				);
			}
		});
	}

	if (chrome?.tabs?.onUpdated) {
		chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
			if (changeInfo.url || changeInfo.status === "loading" || changeInfo.status === "complete") {
				tabIconSeq.set(tabId, (tabIconSeq.get(tabId) || 0) + 1);
				syncTabActionIcon(tabId, changeInfo.url || tab?.url || tab?.pendingUrl || "");
			}
		});
	}

	if (chrome?.tabs?.onActivated && chrome?.tabs?.get) {
		chrome.tabs.onActivated.addListener(async ({ tabId }) => {
			if (!tabId) return;
			const seq = (tabIconSeq.get(tabId) || 0) + 1;
			tabIconSeq.set(tabId, seq);
			try {
				const tab = await chrome.tabs.get(tabId);
				if (tabIconSeq.get(tabId) !== seq) return;
				await syncTabActionIcon(tabId, tab?.url || tab?.pendingUrl || "");
			} catch (e) {
				logger.debug(`[YT Tools] onActivated icon sync skipped: ${e?.message}`);
			}
		});
	}

	if (chrome?.tabs?.onReplaced && chrome?.tabs?.get) {
		chrome.tabs.onReplaced.addListener(async (addedTabId) => {
			if (!addedTabId) return;
			const seq = (tabIconSeq.get(addedTabId) || 0) + 1;
			tabIconSeq.set(addedTabId, seq);
			try {
				const tab = await chrome.tabs.get(addedTabId);
				if (tabIconSeq.get(addedTabId) !== seq) return;
				await syncTabActionIcon(addedTabId, tab?.url || tab?.pendingUrl || "");
			} catch (e) {
				logger.debug(`[YT Tools] onReplaced icon sync skipped: ${e?.message}`);
			}
		});
	}

	if (chrome?.tabs?.onRemoved) {
		chrome.tabs.onRemoved.addListener((tabId) => {
			tabIconSeq.delete(tabId);
		});
	}

	syncAllTabActionIcons().catch((e) =>
		logger.debug(`[YT Tools] initial icon sync skipped: ${e?.message}`)
	);
}

/**
 * Extracts a YouTube video ID from standard watch, shorts, live, embed, or youtu.be URLs.
 * @param {string} urlStr
 * @returns {string|null}
 */
export function extractYouTubeVideoId(urlStr) {
	if (!urlStr || typeof urlStr !== "string") return null;
	try {
		const url = new URL(urlStr);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		const host = url.hostname.toLowerCase();
		let candidate = null;
		if (host === "youtu.be") {
			const parts = url.pathname.slice(1).split("/").filter(Boolean);
			if (parts[0] === "watch") {
				candidate = url.searchParams.get("v");
			} else {
				candidate = parts[0] || null;
			}
		} else if (host === "youtube.com" || host.endsWith(".youtube.com")) {
			const v = url.searchParams.get("v");
			if (v) {
				candidate = v;
			} else {
				const parts = url.pathname.split("/").filter(Boolean);
				if (parts.length >= 2 && ["shorts", "live", "embed"].includes(parts[0])) {
					candidate = parts[1];
				}
			}
		}
		return isValidVideoId(candidate) ? candidate : null;
	} catch {
		return null;
	}
}

/**
 * Registers or unregisters the YouTube Tools dynamic content scripts
 * based on `shinkuYtToolsEnabled` in chrome.storage.local.
 * Serialized to prevent concurrent enable/disable races.
 * @returns {Promise<boolean>} Current enabled state
 */
export function syncYtToolsRegistration() {
	const nextTask = registrationQueue.then(() => _performSyncYtToolsRegistration());
	registrationQueue = nextTask.catch(() => {});
	return nextTask;
}

async function _performSyncYtToolsRegistration() {
	if (!chrome?.scripting?.registerContentScripts) {
		return false;
	}
	const { shinkuYtToolsEnabled } = await chrome.storage.local.get("shinkuYtToolsEnabled");
	const enabled = Boolean(shinkuYtToolsEnabled);

	const targetIds = [YT_BRIDGE_SCRIPT_ID, YT_MAIN_SCRIPT_ID];
	let existingIds = [];
	try {
		const existing = await chrome.scripting.getRegisteredContentScripts({ ids: targetIds });
		existingIds = existing.map((s) => s.id);
	} catch (e) {
		logger.debug(`[YT Tools] getRegisteredContentScripts check failed: ${e?.message}`);
	}

	if (enabled) {
		if (existingIds.length > 0) {
			await chrome.scripting
				.unregisterContentScripts({ ids: existingIds })
				.catch((e) => logger.debug(`[YT Tools] unregisterContentScripts skipped: ${e?.message}`));
		}
		await chrome.scripting.registerContentScripts([
			{
				id: YT_BRIDGE_SCRIPT_ID,
				matches: YT_TOOLS_MATCHES,
				js: ["yt-tools/yt_defaults.js", "yt-tools/yt_bridge.js"],
				runAt: "document_start",
				world: "ISOLATED",
				persistAcrossSessions: true,
			},
			{
				id: YT_MAIN_SCRIPT_ID,
				matches: YT_TOOLS_MATCHES,
				js: ["yt-tools/yt_content.js"],
				runAt: "document_start",
				world: "MAIN",
				persistAcrossSessions: true,
			},
		]);
		logger.info("[YT Tools] Dynamic content scripts registered.");
		await injectIntoOpenMatchingTabs();
	} else if (existingIds.length > 0) {
		await chrome.scripting.unregisterContentScripts({ ids: existingIds });
		logger.info("[YT Tools] Dynamic content scripts unregistered.");
	}

	await syncAllTabActionIcons();
	return enabled;
}

async function injectIntoOpenMatchingTabs() {
	if (!chrome?.tabs?.query || !chrome?.scripting?.executeScript) {
		return;
	}
	try {
		const tabs = await chrome.tabs.query({ url: YT_TOOLS_MATCHES });
		for (const tab of tabs) {
			if (!tab.id) continue;
			await chrome.scripting
				.executeScript({
					target: { tabId: tab.id },
					files: ["yt-tools/yt_defaults.js", "yt-tools/yt_bridge.js"],
					world: "ISOLATED",
				})
				.catch((e) => logger.debug(`[YT Tools] ISOLATED inject skipped for tab ${tab.id}: ${e?.message}`));
			await chrome.scripting
				.executeScript({
					target: { tabId: tab.id },
					files: ["yt-tools/yt_content.js"],
					world: "MAIN",
				})
				.catch((e) => logger.debug(`[YT Tools] MAIN inject skipped for tab ${tab.id}: ${e?.message}`));
		}
	} catch (e) {
		logger.debug(`[YT Tools] Live tab injection skipped: ${e?.message}`);
	}
}

/**
 * Enables or disables YouTube Tools, updates script registration, and
 * injects into already-open matching tabs when enabled.
 * @param {boolean} enabled
 * @returns {Promise<{success: boolean, enabled: boolean}>}
 */
export function setYtToolsEnabled(enabled) {
	const flag = Boolean(enabled);
	const nextTask = registrationQueue.then(async () => {
		await chrome.storage.local.set({ shinkuYtToolsEnabled: flag });
		await _performSyncYtToolsRegistration();
		return { success: true, enabled: flag };
	});
	registrationQueue = nextTask.catch(() => {});
	return nextTask;
}

function normalizeLibraryDictionary(rawLibrary) {
	const out = {};
	if (Array.isArray(rawLibrary)) {
		for (const item of rawLibrary) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const vid = String(item.id || item.videoId || "");
			if (!isValidVideoId(vid)) continue;
			out[vid] = { ...item, id: vid, videoId: vid };
		}
		return out;
	}
	if (rawLibrary && typeof rawLibrary === "object") {
		for (const [k, item] of Object.entries(rawLibrary)) {
			if (FORBIDDEN_KEYS.has(k) || !item || typeof item !== "object" || Array.isArray(item)) continue;
			const vid = String(item.id || item.videoId || k);
			if (!isValidVideoId(vid)) continue;
			out[vid] = { ...item, id: vid, videoId: vid };
		}
	}
	return out;
}

export function pickSanitizedLibraryEntryFields(source) {
	const clean = {};
	if (!source || typeof source !== "object" || Array.isArray(source)) {
		return clean;
	}
	const stringFields = [
		["title", 500],
		["channel", 200],
		["uploader", 200],
		["author", 200],
		["status", 64],
		["note", 2000],
	];
	for (const [field, maxLen] of stringFields) {
		if (Object.prototype.hasOwnProperty.call(source, field) && typeof source[field] === "string") {
			clean[field] = source[field].slice(0, maxLen);
		}
	}
	if (Object.prototype.hasOwnProperty.call(source, "thumbnail") && isAllowedYouTubeThumbnailUrl(source.thumbnail)) {
		clean.thumbnail = source.thumbnail;
	}
	if (Object.prototype.hasOwnProperty.call(source, "url") && isAllowedYouTubeVideoUrl(source.url)) {
		clean.url = source.url;
	}
	for (const numField of ["currentTime", "duration"]) {
		if (Object.prototype.hasOwnProperty.call(source, numField)) {
			const num = Number(source[numField]);
			if (Number.isFinite(num) && num >= 0) {
				clean[numField] = num;
			}
		}
	}
	if (Object.prototype.hasOwnProperty.call(source, "progress")) {
		const prog = Number(source.progress);
		if (Number.isFinite(prog) && prog >= 0 && prog <= 100) {
			clean.progress = prog;
		}
	}
	for (const boolField of ["done", "pinned"]) {
		if (Object.prototype.hasOwnProperty.call(source, boolField) && typeof source[boolField] === "boolean") {
			clean[boolField] = source[boolField];
		}
	}
	if (Object.prototype.hasOwnProperty.call(source, "doneAt")) {
		if (source.doneAt === null) {
			clean.doneAt = null;
		} else {
			const num = Number(source.doneAt);
			if (Number.isFinite(num) && num > 0) {
				clean.doneAt = num;
			}
		}
	}
	for (const tsField of ["addedAt", "updatedAt", "lastWatched", "timestamp"]) {
		if (Object.prototype.hasOwnProperty.call(source, tsField)) {
			const num = Number(source[tsField]);
			if (Number.isFinite(num) && num > 0) {
				clean[tsField] = num;
			}
		}
	}
	return clean;
}

export function enforceLibraryEntryCap(library, maxEntries = MAX_LIBRARY_ENTRIES, protectedKey = null) {
	const keys = Object.keys(library);
	if (keys.length <= maxEntries) return;
	const toEvict = keys.length - maxEntries;
	const ranked = keys.map((key) => {
		const item = library[key] || {};
		const isProtected = protectedKey !== null && key === protectedKey;
		const isDone = Boolean(item.done);
		const ts =
			Number(
				isDone
					? item.doneAt || item.updatedAt || item.lastWatched || item.timestamp || item.addedAt || 0
					: item.updatedAt || item.lastWatched || item.timestamp || item.addedAt || 0
			) || 0;
		return { key, isProtected, isDone, ts };
	});
	ranked.sort((a, b) => {
		if (a.isProtected !== b.isProtected) return a.isProtected ? 1 : -1;
		if (a.isDone !== b.isDone) return a.isDone ? -1 : 1;
		return a.ts - b.ts;
	});
	for (let i = 0; i < toEvict; i++) {
		delete library[ranked[i].key];
	}
}

function enqueueLibraryWrite(taskFn) {
	const nextPromise = libraryWriteQueue.then(taskFn);
	libraryWriteQueue = nextPromise.catch(() => {});
	return nextPromise;
}

/**
 * Centralized serialized mutator for `shinkuLibrary` in chrome.storage.local.
 * Handles `action: "shinku_yt_library_mutate"` from both content scripts (`op: "save"`)
 * and popup UI (`op: "save" | "update" | "delete" | "clear" | "import"`).
 * @param {object} request
 * @param {chrome.runtime.MessageSender} [sender]
 */
export async function handleYtLibraryMutation(request, sender = null) {
	if (!request || typeof request !== "object") {
		return { success: false, error: "Invalid library mutation request" };
	}
	const op = request.op;
	const isFromTab = Boolean(sender?.tab);

	if (op !== "save" && isFromTab) {
		return { success: false, error: "Forbidden: popup-only library operation" };
	}

	if (isFromTab) {
		const senderUrl = sender.url || sender.tab.url || "";
		if (!isYouTubeUrl(senderUrl)) {
			return { success: false, error: "Unauthorized origin or YouTube Tools disabled" };
		}
		const { shinkuYtToolsEnabled } = await chrome.storage.local.get("shinkuYtToolsEnabled");
		if (!shinkuYtToolsEnabled) {
			return { success: false, error: "Unauthorized origin or YouTube Tools disabled" };
		}
	}

	if (!["save", "update", "delete", "clear", "import"].includes(op)) {
		return { success: false, error: `Unsupported library mutation op: ${String(op)}` };
	}

	return enqueueLibraryWrite(async () => {
		const storageData = await chrome.storage.local.get(
			isFromTab ? ["shinkuLibrary", "shinkuYtToolsEnabled"] : "shinkuLibrary"
		);
		if (isFromTab && storageData.shinkuYtToolsEnabled !== true) {
			return { success: false, error: "YouTube Tools disabled" };
		}
		const library = normalizeLibraryDictionary(storageData.shinkuLibrary);

		if (op === "save") {
			const entryData =
				request.entry && typeof request.entry === "object" && !Array.isArray(request.entry)
					? request.entry
					: request;
			const videoId = String(request.videoId || entryData.videoId || entryData.id || "");
			if (!isValidVideoId(videoId)) {
				return { success: false, error: "Invalid videoId" };
			}
			if (request.remove === true) {
				delete library[videoId];
				for (const [k, v] of Object.entries(library)) {
					if (v && typeof v === "object" && String(v.id || v.videoId) === videoId) {
						delete library[k];
					}
				}
				await chrome.storage.local.set({ shinkuLibrary: library });
				return { success: true, videoId, removed: true };
			}
			const existing =
				Object.prototype.hasOwnProperty.call(library, videoId) &&
				library[videoId] &&
				typeof library[videoId] === "object"
					? library[videoId]
					: {};
			const sanitizedExisting = pickSanitizedLibraryEntryFields(existing);
			const sanitizedIncoming = pickSanitizedLibraryEntryFields(entryData);
			library[videoId] = {
				...sanitizedExisting,
				...sanitizedIncoming,
				id: videoId,
				videoId,
				updatedAt: sanitizedIncoming.updatedAt || Date.now(),
			};
			enforceLibraryEntryCap(library, MAX_LIBRARY_ENTRIES, videoId);
			await chrome.storage.local.set({ shinkuLibrary: library });
			return { success: true, videoId };
		}

		if (op === "update") {
			const patch =
				request.patch && typeof request.patch === "object" && !Array.isArray(request.patch)
					? request.patch
					: request.entry && typeof request.entry === "object" && !Array.isArray(request.entry)
						? request.entry
						: request;
			const videoId = String(request.videoId || patch.videoId || patch.id || "");
			if (!isValidVideoId(videoId)) {
				return { success: false, error: "Invalid videoId" };
			}
			const existing =
				Object.prototype.hasOwnProperty.call(library, videoId) &&
				library[videoId] &&
				typeof library[videoId] === "object"
					? library[videoId]
					: {};
			const sanitizedExisting = pickSanitizedLibraryEntryFields(existing);
			const sanitizedPatch = pickSanitizedLibraryEntryFields(patch);
			library[videoId] = {
				...sanitizedExisting,
				...sanitizedPatch,
				id: videoId,
				videoId,
				updatedAt: sanitizedPatch.updatedAt || Date.now(),
			};
			enforceLibraryEntryCap(library, MAX_LIBRARY_ENTRIES, videoId);
			await chrome.storage.local.set({ shinkuLibrary: library });
			return { success: true, videoId };
		}

		if (op === "delete") {
			const rawIds = Array.isArray(request.videoIds)
				? request.videoIds
				: request.videoId
					? [request.videoId]
					: [];
			const idSet = new Set(
				rawIds.map((id) => String(id)).filter((id) => id && !FORBIDDEN_KEYS.has(id))
			);
			let removedCount = 0;
			for (const id of idSet) {
				if (Object.prototype.hasOwnProperty.call(library, id)) {
					delete library[id];
					removedCount++;
				}
			}
			for (const [k, v] of Object.entries(library)) {
				if (!FORBIDDEN_KEYS.has(k) && v && typeof v === "object" && idSet.has(String(v.id || v.videoId))) {
					delete library[k];
					removedCount++;
				}
			}
			await chrome.storage.local.set({ shinkuLibrary: library });
			return { success: true, removedCount };
		}

		if (op === "clear") {
			if (request.doneOnly === true) {
				for (const [k, v] of Object.entries(library)) {
					if (v && typeof v === "object" && Boolean(v.done)) {
						delete library[k];
					}
				}
				await chrome.storage.local.set({ shinkuLibrary: library });
			} else {
				await chrome.storage.local.set({ shinkuLibrary: {} });
			}
			return { success: true };
		}

		if (op === "import") {
			const baseLibrary = request.replace === true ? {} : library;
			const incomingNormalized = normalizeLibraryDictionary(request.library);
			for (const [vid, rawEntry] of Object.entries(incomingNormalized)) {
				if (!isValidVideoId(vid)) continue;
				const existing =
					Object.prototype.hasOwnProperty.call(baseLibrary, vid) &&
					baseLibrary[vid] &&
					typeof baseLibrary[vid] === "object"
						? pickSanitizedLibraryEntryFields(baseLibrary[vid])
						: {};
				const sanitized = pickSanitizedLibraryEntryFields(rawEntry);
				baseLibrary[vid] = {
					...existing,
					...sanitized,
					id: vid,
					videoId: vid,
					updatedAt: sanitized.updatedAt || existing.updatedAt || Date.now(),
				};
			}
			enforceLibraryEntryCap(baseLibrary, MAX_LIBRARY_ENTRIES);
			await chrome.storage.local.set({ shinkuLibrary: baseLibrary });
			return { success: true, count: Object.keys(baseLibrary).length };
		}

		return { success: false, error: "Unhandled op" };
	});
}

/**
 * Saves a YouTube video (from a right-click link or current watch page)
 * into `shinkuLibrary` in chrome.storage.local.
 * @param {string} targetUrl
 * @param {chrome.tabs.Tab} tab
 */
export async function handleSaveYouTubeLinkToLibrary(targetUrl, tab) {
	const videoId = extractYouTubeVideoId(targetUrl);
	if (!videoId) return { success: false, error: "Not a YouTube video URL" };

	// If right-clicked on the currently playing watch page, let yt_content.js capture exact currentTime/duration
	const tabVideoId = tab?.url ? extractYouTubeVideoId(tab.url) : null;
	if (tab?.id && tabVideoId === videoId) {
		try {
			const resp = await chrome.tabs.sendMessage(tab.id, { action: "shinku_yt_save_current_video" });
			if (resp && resp.success === true && resp.saved !== false && (!resp.videoId || resp.videoId === videoId)) {
				return { success: true, videoId };
			}
		} catch (e) {
			logger.debug(`[YT Tools] Active tab save message failed, falling back to oEmbed: ${e?.message}`);
		}
	}

	let oembedTitle = null;
	let oembedUploader = null;
	try {
		const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`)}&format=json`;
		const resp = await fetch(oembedUrl, { signal: AbortSignal.timeout(5000) });
		if (resp.ok) {
			const meta = await resp.json();
			if (meta?.title) oembedTitle = meta.title;
			if (meta?.author_name) oembedUploader = meta.author_name;
		}
	} catch (e) {
		logger.debug(`[YT Tools] oEmbed fetch failed for ${videoId}: ${e?.message}`);
	}

	await enqueueLibraryWrite(async () => {
		const { shinkuLibrary } = await chrome.storage.local.get("shinkuLibrary");
		const library = normalizeLibraryDictionary(shinkuLibrary);
		const existing =
			Object.prototype.hasOwnProperty.call(library, videoId) &&
			library[videoId] &&
			typeof library[videoId] === "object"
				? pickSanitizedLibraryEntryFields(library[videoId])
				: {};
		const resolvedTitle = oembedTitle || existing.title || `YouTube Video (${videoId})`;
		const resolvedUploader = oembedUploader || existing.channel || existing.uploader || "YouTube";
		library[videoId] = {
			...existing,
			id: videoId,
			videoId,
			title: String(resolvedTitle).slice(0, 500),
			channel: String(resolvedUploader).slice(0, 200),
			uploader: String(resolvedUploader).slice(0, 200),
			thumbnail: `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/mqdefault.jpg`,
			url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
			currentTime: existing.currentTime || 0,
			duration: existing.duration || 0,
			done: false,
			doneAt: null,
			updatedAt: Date.now(),
		};
		enforceLibraryEntryCap(library, MAX_LIBRARY_ENTRIES, videoId);
		await chrome.storage.local.set({ shinkuLibrary: library });
	});
	return { success: true, videoId };
}
