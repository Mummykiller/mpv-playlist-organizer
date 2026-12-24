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
const MAX_SHADOW_RESUME_ENTRIES = 200;
const MAX_SHADOW_COMPLETED_ENTRIES = 200;
const DEFAULT_SHADOW_RETENTION_DAYS = 7;
const DEFAULT_SHADOW_COMPLETED_RETENTION_DAYS = 3;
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
let shadowResumeWriteQueue = Promise.resolve();
let channelRuleWriteQueue = Promise.resolve();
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
			const hasExisting =
				Object.prototype.hasOwnProperty.call(library, videoId) &&
				library[videoId] &&
				typeof library[videoId] === "object";
			const existing = hasExisting ? library[videoId] : {};
			const sanitizedExisting = pickSanitizedLibraryEntryFields(existing);
			const sanitizedIncoming = pickSanitizedLibraryEntryFields(entryData);
			if (request.promote === true && hasExisting) {
				const placeholderTitle = `YouTube Video (${videoId})`;
				const existingTitle = typeof sanitizedExisting.title === "string" ? sanitizedExisting.title.trim() : "";
				const incomingTitle = typeof sanitizedIncoming.title === "string" ? sanitizedIncoming.title.trim() : "";
				const mergedTitle =
					existingTitle && existingTitle !== placeholderTitle
						? existingTitle
						: incomingTitle || existingTitle || placeholderTitle;
				const existingTime = Number(sanitizedExisting.currentTime) || 0;
				const incomingTime = Number(sanitizedIncoming.currentTime) || 0;
				const existingDuration = Number(sanitizedExisting.duration) || 0;
				const incomingDuration = Number(sanitizedIncoming.duration) || 0;
				library[videoId] = {
					...sanitizedExisting,
					...sanitizedIncoming,
					title: mergedTitle,
					currentTime: Math.max(existingTime, incomingTime),
					duration: Math.max(existingDuration, incomingDuration),
					done: sanitizedExisting.done === true,
					doneAt: sanitizedExisting.done === true ? (sanitizedExisting.doneAt ?? Date.now()) : null,
					id: videoId,
					videoId,
					updatedAt: sanitizedIncoming.updatedAt || Date.now(),
				};
			} else {
				library[videoId] = {
					...sanitizedExisting,
					...sanitizedIncoming,
					id: videoId,
					videoId,
					updatedAt: sanitizedIncoming.updatedAt || Date.now(),
				};
			}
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

const ALLOWED_CHANNEL_AVATAR_HOSTS = new Set(["yt3.ggpht.com", "yt3.googleusercontent.com"]);
const MAX_SUBSCRIBED_CHANNELS = 2000;
const MAX_CHANNEL_RULES = 500;
const VALID_CHANNEL_EXEMPT_FILTERS = new Set([
	"all",
	"live",
	"streamed",
	"upcoming",
	"shorts",
	"members",
	"watched",
	"posts",
	"mixes",
	"duration",
	"keyword",
]);

function isAllowedChannelAvatarUrl(url) {
	if (typeof url !== "string" || !url || url.length > 256) return false;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:") return false;
		if (parsed.username || parsed.password || parsed.port) return false;
		return ALLOWED_CHANNEL_AVATAR_HOSTS.has(parsed.hostname.toLowerCase());
	} catch {
		return false;
	}
}

export function sanitizeSubscribedChannels(rawChannels) {
	if (!Array.isArray(rawChannels)) return [];
	const seen = new Set();
	const out = [];
	for (const ch of rawChannels) {
		if (out.length >= MAX_SUBSCRIBED_CHANNELS) break;
		if (!ch || typeof ch !== "object" || Array.isArray(ch)) continue;
		const channelId =
			typeof ch.channelId === "string" ? ch.channelId.trim().slice(0, 64) : "";
		const rawHandle = typeof ch.handle === "string" ? ch.handle.trim().slice(0, 128) : "";
		const handleMatch = rawHandle.match(/@[A-Za-z0-9._-]+/);
		const handle = handleMatch ? handleMatch[0].toLowerCase() : "";
		const name =
			typeof ch.name === "string"
				? ch.name.replace(/\s+/g, " ").trim().slice(0, 160)
				: "";
		if (!channelId && !handle && !name) continue;
		const key = channelId || handle || `name:${name.toLowerCase()}`;
		if (!key || FORBIDDEN_KEYS.has(key) || seen.has(key)) continue;
		seen.add(key);
		out.push({
			key,
			channelId,
			handle,
			name: name || handle || channelId,
			avatar: isAllowedChannelAvatarUrl(ch.avatar) ? ch.avatar : "",
		});
	}
	return out;
}

export function sanitizeChannelFilterRules(rawRules) {
	const out = {};
	if (!rawRules || typeof rawRules !== "object" || Array.isArray(rawRules)) {
		return out;
	}
	let count = 0;
	for (const [rawKey, rule] of Object.entries(rawRules)) {
		if (count >= MAX_CHANNEL_RULES) break;
		if (FORBIDDEN_KEYS.has(rawKey) || !rawKey || rawKey.length > 180) continue;
		if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue;
		const rawFilters = Array.isArray(rule.exemptFilters) ? rule.exemptFilters : [];
		const exemptFilters = [
			...new Set(
				rawFilters
					.map((f) => String(f || "").trim().toLowerCase())
					.filter((f) => VALID_CHANNEL_EXEMPT_FILTERS.has(f))
			),
		];
		if (exemptFilters.length === 0) continue;
		const channelId =
			typeof rule.channelId === "string" ? rule.channelId.trim().slice(0, 64) : "";
		const rawHandle = typeof rule.handle === "string" ? rule.handle.trim().slice(0, 128) : "";
		const handleMatch = rawHandle.match(/@[A-Za-z0-9._-]+/);
		const handle = handleMatch ? handleMatch[0].toLowerCase() : "";
		const name =
			typeof rule.name === "string"
				? rule.name.replace(/\s+/g, " ").trim().slice(0, 160)
				: "";
		const key = String(rule.key || rawKey).trim().slice(0, 180);
		if (!key || FORBIDDEN_KEYS.has(key)) continue;
		out[key] = {
			key,
			channelId,
			handle,
			name: name || handle || channelId || key,
			exemptFilters,
			source: rule.source === "subscription" ? "subscription" : "manual",
			updatedAt:
				typeof rule.updatedAt === "number" && Number.isFinite(rule.updatedAt) && rule.updatedAt > 0
					? rule.updatedAt
					: Date.now(),
		};
		count++;
	}
	return out;
}

function extractBalancedJsonFromText(text, marker) {
	if (typeof text !== "string" || !marker) return null;
	let searchFrom = 0;
	while (searchFrom < text.length) {
		const idx = text.indexOf(marker, searchFrom);
		if (idx === -1) return null;
		searchFrom = idx + marker.length;
		let start = searchFrom;
		while (start < text.length && /\s/.test(text[start])) {
			start++;
		}
		if (start >= text.length || text[start] !== "{") continue;

		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let i = start; i < text.length; i++) {
			const ch = text[i];
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') inString = true;
			else if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) {
					try {
						const parsed = JSON.parse(text.slice(start, i + 1));
						if (parsed && typeof parsed === "object") return parsed;
					} catch (_err) {
						logger.debug("[YT Tools] Skipping non-JSON ytInitialData candidate:", _err?.message || _err);
					}
					break;
				}
			}
		}
	}
	return null;
}

function extractChannelsFromYtInitialData(rootObj) {
	const channels = [];
	const tokens = [];
	if (!rootObj || typeof rootObj !== "object") return { channels, tokens };
	const stack = [rootObj];
	const visited = new Set();

	while (stack.length > 0 && channels.length < MAX_SUBSCRIBED_CHANNELS) {
		const node = stack.pop();
		if (!node || typeof node !== "object" || visited.has(node)) continue;
		visited.add(node);

		if (Array.isArray(node)) {
			for (let i = node.length - 1; i >= 0; i--) {
				stack.push(node[i]);
			}
			continue;
		}

		const cr = node.channelRenderer || node.gridChannelRenderer || node.compactChannelRenderer;
		if (cr && typeof cr === "object") {
			const cid = typeof cr.channelId === "string" ? cr.channelId : "";
			const titleText =
				cr.title?.simpleText ||
				(Array.isArray(cr.title?.runs) ? cr.title.runs.map((r) => r?.text || "").join("") : "");
			const canonicalBase =
				cr.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl ||
				cr.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url ||
				"";
			const handleMatch = String(canonicalBase).match(/\/(@[A-Za-z0-9._-]+)/);
			const thumbs = cr.thumbnail?.thumbnails;
			let avatar = "";
			if (Array.isArray(thumbs) && thumbs.length > 0) {
				const rawThumb = String(thumbs[0]?.url || "");
				avatar = rawThumb.startsWith("//") ? `https:${rawThumb}` : rawThumb;
			}
			channels.push({
				channelId: cid,
				handle: handleMatch ? handleMatch[1] : "",
				name: titleText,
				avatar,
			});
		}

		if (node.continuationItemRenderer && typeof node.continuationItemRenderer === "object") {
			const token =
				node.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token || "";
			if (typeof token === "string" && token) {
				tokens.push(token);
			}
		}

		for (const val of Object.values(node)) {
			if (val && typeof val === "object") stack.push(val);
		}
	}
	return { channels, tokens };
}

async function fetchSubscriptionsDirectlyFromServiceWorker() {
	if (typeof fetch !== "function") {
		return { success: false, stage: "direct-fetch", error: "fetch API unavailable in service worker" };
	}
	try {
		const signal =
			typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
				? AbortSignal.timeout(8000)
				: undefined;
		const resp = await fetch("https://www.youtube.com/feed/channels", {
			credentials: "include",
			...(signal ? { signal } : {}),
		});
		if (!resp || !resp.ok) {
			return {
				success: false,
				stage: "direct-fetch",
				error: `YouTube /feed/channels returned HTTP ${resp?.status ?? "unknown"}`,
			};
		}
		const html = await resp.text();
		let initialData = null;
		for (const marker of [
			"var ytInitialData =",
			'window["ytInitialData"] =',
			"window['ytInitialData'] =",
			"ytInitialData =",
		]) {
			initialData = extractBalancedJsonFromText(html, marker);
			if (initialData) break;
		}
		if (!initialData) {
			return {
				success: false,
				stage: "direct-parse",
				error: "Could not find ytInitialData in YouTube /feed/channels response (you may not be signed in)",
			};
		}
		const { channels } = extractChannelsFromYtInitialData(initialData);
		return {
			success: true,
			channels,
			source: "service_worker_fetch",
		};
	} catch (e) {
		return {
			success: false,
			stage: "direct-fetch",
			error: `Direct /feed/channels fetch failed: ${e?.message || String(e)}`,
		};
	}
}

async function injectYtToolsIntoSingleTab(tabId) {
	if (!chrome?.scripting?.executeScript || !tabId) return false;
	try {
		await chrome.scripting.executeScript({
			target: { tabId },
			files: ["yt-tools/yt_defaults.js", "yt-tools/yt_bridge.js"],
			world: "ISOLATED",
		});
		await chrome.scripting.executeScript({
			target: { tabId },
			files: ["yt-tools/yt_content.js"],
			world: "MAIN",
		});
		return true;
	} catch (e) {
		logger.debug(`[YT Tools] Re-inject into tab ${tabId} failed: ${e?.message}`);
		return false;
	}
}

async function sendScrapeMessageToTab(tabId) {
	try {
		return await chrome.tabs.sendMessage(
			tabId,
			{ action: "shinku_yt_scrape_subscriptions" },
			{ frameId: 0 }
		);
	} catch (firstErr) {
		// Some test mocks only accept (tabId, message); only retry without options if it's a signature error
		if (firstErr && /frameId|Invalid invocation/i.test(String(firstErr.message || ""))) {
			return await chrome.tabs.sendMessage(tabId, { action: "shinku_yt_scrape_subscriptions" });
		}
		throw firstErr;
	}
}

/**
 * Popup-only handler for `action: "shinku_yt_sync_subscriptions"`.
 * Queries an open YouTube tab (auto-injecting if stale), asks yt_bridge -> yt_content
 * to scrape the user's subscribed channels from /feed/channels (with DOM fallback),
 * falls back to direct service-worker fetch if needed, sanitizes, and stores them
 * in `shinkuSubscribedChannels`.
 * @param {chrome.runtime.MessageSender} [sender]
 */
export async function handleSyncYouTubeSubscriptions(sender = null) {
	if (sender?.tab) {
		return { success: false, stage: "auth", error: "Forbidden: popup-only operation" };
	}
	const { shinkuYtToolsEnabled } = await chrome.storage.local.get("shinkuYtToolsEnabled");
	if (shinkuYtToolsEnabled !== true) {
		return {
			success: false,
			stage: "disabled",
			error: "Enable YouTube Tools first to sync subscriptions.",
		};
	}

	const stageErrors = [];

	// Stage 1: Try open YouTube tabs (same-origin session + full continuation support)
	if (chrome?.tabs?.query && chrome?.tabs?.sendMessage) {
		let tabs = [];
		try {
			tabs = await chrome.tabs.query({ url: YT_TOOLS_MATCHES });
		} catch (e) {
			stageErrors.push(`tab-query: ${e?.message || e}`);
		}

		const validTabs = (tabs || [])
			.filter((t) => t?.id && isYouTubeUrl(t.url))
			.sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)));

		for (const tab of validTabs.slice(0, 3)) {
			let resp = null;
			let tabErr = null;
			try {
				resp = await sendScrapeMessageToTab(tab.id);
			} catch (e) {
				tabErr = e?.message || String(e);
			}

			// If tab didn't have yt_bridge/yt_content injected (e.g. opened before reload), inject & retry once
			if (
				(!resp || (resp.success === false && resp.stage === "bridge")) &&
				chrome?.scripting?.executeScript
			) {
				const injected = await injectYtToolsIntoSingleTab(tab.id);
				if (injected) {
					await new Promise((r) => setTimeout(r, 450));
					try {
						resp = await sendScrapeMessageToTab(tab.id);
						tabErr = null;
					} catch (retryErr) {
						tabErr = retryErr?.message || String(retryErr);
					}
				}
			}

			if (resp && resp.success === true && Array.isArray(resp.channels) && resp.channels.length > 0) {
				const channels = sanitizeSubscribedChannels(resp.channels);
				const syncedAt = Date.now();
				await chrome.storage.local.set({
					shinkuSubscribedChannels: { syncedAt, channels },
				});
				return {
					success: true,
					count: channels.length,
					syncedAt,
					source: resp.source || "tab",
				};
			}

			if (resp && resp.success === true && Array.isArray(resp.channels) && resp.channels.length === 0) {
				const diag = resp.diagnostics || {};
				stageErrors.push(
					`tab ${tab.id} returned 0 channels (http=${diag.httpStatus ?? "?"}, initialData=${Boolean(diag.hasInitialData)}, fetchErr=${diag.fetchError || "none"}, dom=${diag.domFallbackCount ?? 0})`
				);
			} else if (resp?.error) {
				stageErrors.push(`${resp.stage || "tab"}: ${resp.error}`);
			} else if (tabErr) {
				stageErrors.push(`tab-message(${tab.id}): ${tabErr}`);
			} else {
				stageErrors.push(`tab-message(${tab.id}): empty response`);
			}
		}

		if (validTabs.length === 0 && stageErrors.length === 0) {
			stageErrors.push("no open YouTube tab found");
		}
	} else {
		stageErrors.push("tabs API unavailable");
	}

	// Stage 2: Direct service-worker fallback using host_permissions
	const direct = await fetchSubscriptionsDirectlyFromServiceWorker();
	if (direct.success && Array.isArray(direct.channels) && direct.channels.length > 0) {
		const channels = sanitizeSubscribedChannels(direct.channels);
		const syncedAt = Date.now();
		await chrome.storage.local.set({
			shinkuSubscribedChannels: { syncedAt, channels },
		});
		return {
			success: true,
			count: channels.length,
			syncedAt,
			source: direct.source,
		};
	}

	if (direct.success && Array.isArray(direct.channels) && direct.channels.length === 0) {
		stageErrors.push("direct-fetch: /feed/channels parsed 0 subscriptions (not signed in?)");
	} else if (direct.error) {
		stageErrors.push(`${direct.stage || "direct-fetch"}: ${direct.error}`);
	}

	const summary = stageErrors.join(" | ") || "Unknown subscription sync failure";
	logger.warn(`[YT Tools] Subscription sync failed: ${summary}`);
	return {
		success: false,
		stage: "sync",
		error: `Sync failed (${summary})`,
	};
}

function enqueueChannelRuleWrite(taskFn) {
	const next = channelRuleWriteQueue.then(taskFn);
	channelRuleWriteQueue = next.catch(() => {});
	return next;
}

/**
 * Centralized serialized mutator for `shinkuChannelFilterRules` in chrome.storage.local.
 * Handles `action: "shinku_yt_channel_rule_mutate"` (e.g. one-click Filter-Proof toggle on YouTube).
 * @param {object} request
 * @param {chrome.runtime.MessageSender} [sender]
 */
export async function handleChannelRuleMutation(request, sender = null) {
	if (!request || typeof request !== "object") {
		return { success: false, error: "Invalid channel rule request" };
	}
	const op = request.op;
	const isFromTab = Boolean(sender?.tab);

	if (isFromTab) {
		const senderUrl = sender.url || sender.tab.url || "";
		if (!isYouTubeUrl(senderUrl)) {
			return { success: false, error: "Unauthorized origin or YouTube Tools disabled" };
		}
		const { shinkuYtToolsEnabled } = await chrome.storage.local.get("shinkuYtToolsEnabled");
		if (shinkuYtToolsEnabled !== true) {
			return { success: false, error: "Unauthorized origin or YouTube Tools disabled" };
		}
	}

	if (op === "import" && isFromTab) {
		return { success: false, error: "Forbidden: popup-only channel rule operation" };
	}

	if (op !== "toggle_all" && op !== "import") {
		return { success: false, error: `Unsupported channel rule op: ${String(op)}` };
	}

	if (op === "import") {
		const sanitizedIncoming = sanitizeChannelFilterRules(request.rules);
		if (Object.keys(sanitizedIncoming).length === 0) {
			return { success: true, imported: 0 };
		}
		return enqueueChannelRuleWrite(async () => {
			const stored = await chrome.storage.local.get(["shinkuChannelFilterRules"]);
			const existingRules = sanitizeChannelFilterRules(stored.shinkuChannelFilterRules);
			const mergedRaw = { ...existingRules, ...sanitizedIncoming };
			const prioritized = {};
			for (const [k, v] of Object.entries(sanitizedIncoming)) {
				prioritized[k] = v;
			}
			for (const [k, v] of Object.entries(mergedRaw)) {
				if (!Object.prototype.hasOwnProperty.call(prioritized, k)) {
					prioritized[k] = v;
				}
			}
			const sanitized = sanitizeChannelFilterRules(prioritized);
			await chrome.storage.local.set({ shinkuChannelFilterRules: sanitized });
			return {
				success: true,
				imported: Object.keys(sanitizedIncoming).length,
				count: Object.keys(sanitized).length,
			};
		});
	}

	const rawChannelId = typeof request.channelId === "string" ? request.channelId.trim().slice(0, 64) : "";
	const channelIdMatch = rawChannelId.match(/UC[A-Za-z0-9_-]{10,40}/);
	const channelId = channelIdMatch ? channelIdMatch[0] : "";
	const rawHandle = typeof request.handle === "string" ? request.handle.trim().slice(0, 128) : "";
	const handleMatch = rawHandle.match(/@[A-Za-z0-9._-]+/);
	const handle = handleMatch ? handleMatch[0].toLowerCase() : "";
	const name =
		typeof request.name === "string"
			? request.name.replace(/\s+/g, " ").trim().slice(0, 160)
			: "";
	const fallbackKey = channelId || handle || (name ? `name:${name.toLowerCase()}` : "");
	if (!fallbackKey || FORBIDDEN_KEYS.has(fallbackKey)) {
		return { success: false, error: "Missing channel identifier" };
	}

	return enqueueChannelRuleWrite(async () => {
		const keysToRead = isFromTab
			? ["shinkuChannelFilterRules", "shinkuYtToolsEnabled"]
			: ["shinkuChannelFilterRules"];
		const stored = await chrome.storage.local.get(keysToRead);
		if (isFromTab && stored.shinkuYtToolsEnabled !== true) {
			return { success: false, error: "YouTube Tools disabled" };
		}

		const rules = sanitizeChannelFilterRules(stored.shinkuChannelFilterRules);
		const targetCidLower = channelId.toLowerCase();
		const targetNameLower = name.toLowerCase();
		let matchedKey = null;

		for (const [k, rule] of Object.entries(rules)) {
			if (targetCidLower && rule.channelId && rule.channelId.toLowerCase() === targetCidLower) {
				matchedKey = k;
				break;
			}
			if (handle && rule.handle && rule.handle.toLowerCase() === handle) {
				matchedKey = k;
				break;
			}
			if (k === fallbackKey) {
				matchedKey = k;
				break;
			}
		}
		if (!matchedKey && targetNameLower) {
			for (const [k, rule] of Object.entries(rules)) {
				if (rule.name && rule.name.toLowerCase() === targetNameLower) {
					matchedKey = k;
					break;
				}
			}
		}

		const existing = matchedKey ? rules[matchedKey] : null;
		const existingFilters = Array.isArray(existing?.exemptFilters) ? existing.exemptFilters : [];
		const hadAll = existingFilters.includes("all");
		let isFilterProof = false;

		if (hadAll) {
			// Preserve any granular rules if previously configured; otherwise un-exempt completely
			const granular = existingFilters.filter((f) => f !== "all");
			if (granular.length > 0) {
				rules[matchedKey] = {
					...existing,
					channelId: channelId || existing.channelId || "",
					handle: handle || existing.handle || "",
					name: name || existing.name || handle || channelId || matchedKey,
					exemptFilters: granular,
					updatedAt: Date.now(),
				};
			} else {
				delete rules[matchedKey];
			}
			isFilterProof = false;
		} else {
			const targetKey = matchedKey || fallbackKey;
			const mergedFilters = ["all", ...existingFilters.filter((f) => f !== "all")];
			const nextEntry = {
				key: targetKey,
				channelId: channelId || existing?.channelId || "",
				handle: handle || existing?.handle || "",
				name: name || existing?.name || handle || channelId || targetKey,
				exemptFilters: mergedFilters,
				source: existing?.source === "subscription" ? "subscription" : "manual",
				updatedAt: Date.now(),
			};
			// Put newest/updated rule first if at cap so it isn't dropped
			if (!matchedKey && Object.keys(rules).length >= MAX_CHANNEL_RULES) {
				const oldestKey = Object.keys(rules).sort(
					(a, b) => (rules[a].updatedAt || 0) - (rules[b].updatedAt || 0)
				)[0];
				if (oldestKey) delete rules[oldestKey];
			}
			rules[targetKey] = nextEntry;
			isFilterProof = true;
		}

		const sanitized = sanitizeChannelFilterRules(rules);
		await chrome.storage.local.set({ shinkuChannelFilterRules: sanitized });
		return {
			success: true,
			key: matchedKey || fallbackKey,
			isFilterProof,
			count: Object.keys(sanitized).length,
		};
	});
}

function enqueueShadowResumeWrite(taskFn) {
	const next = shadowResumeWriteQueue.then(taskFn);
	shadowResumeWriteQueue = next.catch(() => {});
	return next;
}

function sanitizeShadowTitle(raw) {
	if (typeof raw !== "string") return "";
	return raw.replace(/\s+/g, " ").trim().slice(0, 120);
}

function parseFiniteNumber(raw) {
	if (typeof raw === "number") return Number.isFinite(raw) ? raw : Number.NaN;
	if (typeof raw === "string" && raw.trim() !== "") {
		const n = Number(raw);
		return Number.isFinite(n) ? n : Number.NaN;
	}
	return Number.NaN;
}

export function normalizeAndPruneShadowResumeMap(
	rawMap,
	{
		retentionDays = DEFAULT_SHADOW_RETENTION_DAYS,
		completedRetentionDays = DEFAULT_SHADOW_COMPLETED_RETENTION_DAYS,
		maxEntries = MAX_SHADOW_RESUME_ENTRIES,
		maxCompletedEntries = MAX_SHADOW_COMPLETED_ENTRIES,
		now = Date.now(),
		preserveId = null,
	} = {}
) {
	const parsedDays = parseFiniteNumber(retentionDays);
	const safeDays = Number.isFinite(parsedDays)
		? Math.min(90, Math.max(1, parsedDays))
		: DEFAULT_SHADOW_RETENTION_DAYS;
	const parsedCompletedDays = parseFiniteNumber(completedRetentionDays);
	const safeCompletedDays = Number.isFinite(parsedCompletedDays)
		? Math.min(30, Math.max(0, parsedCompletedDays))
		: DEFAULT_SHADOW_COMPLETED_RETENTION_DAYS;
	const activeCutoffMs = now - safeDays * 86400 * 1000;
	const completedCutoffMs = now - safeCompletedDays * 86400 * 1000;
	const activeEntries = {};
	const completedEntries = {};

	if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
		for (const [k, item] of Object.entries(rawMap)) {
			if (!isValidVideoId(k) || !item || typeof item !== "object" || Array.isArray(item)) continue;
			const videoId = isValidVideoId(item.videoId) ? item.videoId : k;
			const time = Math.floor(Number(item.time));
			const duration = Math.floor(Number(item.duration));
			const updatedAt = Number(item.updatedAt);
			if (!Number.isFinite(time) || time < 0) continue;
			if (!Number.isFinite(duration) || duration < 0) continue;
			if (!Number.isFinite(updatedAt) || updatedAt <= 0) continue;

			if (item.completed === true) {
				if (safeCompletedDays <= 0) continue;
				const completedAt =
					Number.isFinite(Number(item.completedAt)) && Number(item.completedAt) > 0
						? Number(item.completedAt)
						: updatedAt;
				if (completedAt < completedCutoffMs) continue;
				completedEntries[videoId] = { videoId, time, duration, updatedAt, completed: true, completedAt };
			} else {
				if (updatedAt < activeCutoffMs) continue;
				const title = sanitizeShadowTitle(item.title);
				const entry = { videoId, time, duration, updatedAt };
				if (title) entry.title = title;
				activeEntries[videoId] = entry;
			}
		}
	}

	const activeKeys = Object.keys(activeEntries);
	if (activeKeys.length > maxEntries) {
		const sorted = activeKeys.sort((a, b) => (activeEntries[a].updatedAt || 0) - (activeEntries[b].updatedAt || 0));
		let excess = activeKeys.length - maxEntries;
		for (const k of sorted) {
			if (excess <= 0) break;
			if (preserveId && k === preserveId) continue;
			delete activeEntries[k];
			excess--;
		}
	}

	const completedKeys = Object.keys(completedEntries);
	if (completedKeys.length > maxCompletedEntries) {
		const sorted = completedKeys.sort(
			(a, b) => (completedEntries[a].completedAt || 0) - (completedEntries[b].completedAt || 0)
		);
		let excess = completedKeys.length - maxCompletedEntries;
		for (const k of sorted) {
			if (excess <= 0) break;
			if (preserveId && k === preserveId) continue;
			delete completedEntries[k];
			excess--;
		}
	}

	return { ...activeEntries, ...completedEntries };
}

function countShadowResumeBuckets(map) {
	let activeCount = 0;
	let completedCount = 0;
	if (map && typeof map === "object") {
		for (const item of Object.values(map)) {
			if (item && typeof item === "object" && item.completed === true) {
				completedCount++;
			} else if (item && typeof item === "object") {
				activeCount++;
			}
		}
	}
	return { activeCount, completedCount, totalCount: activeCount + completedCount };
}

/**
 * Centralized serialized mutator for `shinkuShadowResume` in chrome.storage.local.
 * Handles `action: "shinku_yt_shadow_resume_mutate"` with `op: "save" | "complete" | "delete" | "clear" | "clear_completed"`.
 * @param {object} request
 * @param {chrome.runtime.MessageSender} [sender]
 */
export async function handleShadowResumeMutation(request, sender = null) {
	if (!request || typeof request !== "object") {
		return { success: false, error: "Invalid shadow resume request" };
	}
	const op = request.op;
	const isFromTab = Boolean(sender?.tab);

	if ((op === "clear" || op === "clear_completed") && isFromTab) {
		return { success: false, error: "Forbidden: popup-only shadow resume operation" };
	}

	if (isFromTab) {
		const senderUrl = sender.url || sender.tab.url || "";
		if (!isYouTubeUrl(senderUrl)) {
			return { success: false, error: "Unauthorized origin or YouTube Tools disabled" };
		}
		const { shinkuYtToolsEnabled } = await chrome.storage.local.get("shinkuYtToolsEnabled");
		if (shinkuYtToolsEnabled !== true) {
			return { success: false, error: "Unauthorized origin or YouTube Tools disabled" };
		}
	}

	if (!["save", "complete", "delete", "clear", "clear_completed"].includes(op)) {
		return { success: false, error: `Unsupported shadow resume op: ${String(op)}` };
	}

	return enqueueShadowResumeWrite(async () => {
		const keysToRead = isFromTab
			? ["shinkuShadowResume", "shinkuExtensionSettings", "shinkuYtToolsEnabled"]
			: ["shinkuShadowResume", "shinkuExtensionSettings"];
		const stored = await chrome.storage.local.get(keysToRead);
		if (isFromTab && stored.shinkuYtToolsEnabled !== true) {
			return { success: false, error: "YouTube Tools disabled" };
		}

		if (op === "clear") {
			await chrome.storage.local.set({ shinkuShadowResume: {} });
			return { success: true, count: 0, activeCount: 0, completedCount: 0 };
		}

		const shadowCfg = stored.shinkuExtensionSettings?.["shadow-resume-settings"] || {};
		const retentionDays = shadowCfg["shadow-resume-retention-days"] ?? DEFAULT_SHADOW_RETENTION_DAYS;
		const completedRetentionDays =
			shadowCfg["shadow-resume-completed-retention-days"] ?? DEFAULT_SHADOW_COMPLETED_RETENTION_DAYS;
		const map = normalizeAndPruneShadowResumeMap(stored.shinkuShadowResume, {
			retentionDays,
			completedRetentionDays,
		});

		if (op === "clear_completed") {
			for (const [k, item] of Object.entries(map)) {
				if (item?.completed === true) {
					delete map[k];
				}
			}
			await chrome.storage.local.set({ shinkuShadowResume: map });
			const counts = countShadowResumeBuckets(map);
			return { success: true, count: counts.totalCount, activeCount: counts.activeCount, completedCount: 0 };
		}

		const videoId = String(request.videoId || "");
		if (!isValidVideoId(videoId)) {
			return { success: false, error: "Invalid videoId" };
		}

		if (op === "delete" || request.remove === true) {
			const existed = Object.prototype.hasOwnProperty.call(map, videoId);
			delete map[videoId];
			await chrome.storage.local.set({ shinkuShadowResume: map });
			const counts = countShadowResumeBuckets(map);
			return {
				success: true,
				videoId,
				removed: existed,
				count: counts.totalCount,
				activeCount: counts.activeCount,
				completedCount: counts.completedCount,
			};
		}

		const time = Math.floor(Number(request.time));
		const duration = Math.floor(Number(request.duration));
		if (!Number.isFinite(time) || time < 0 || !Number.isFinite(duration) || duration <= 0) {
			return { success: false, error: "Invalid time or duration" };
		}

		const now = Date.now();
		if (op === "complete") {
			const parsedCompletedDays = parseFiniteNumber(completedRetentionDays);
			const safeCompletedDays = Number.isFinite(parsedCompletedDays)
				? Math.min(30, Math.max(0, parsedCompletedDays))
				: DEFAULT_SHADOW_COMPLETED_RETENTION_DAYS;
			if (safeCompletedDays <= 0) {
				const existed = Object.prototype.hasOwnProperty.call(map, videoId);
				delete map[videoId];
				await chrome.storage.local.set({ shinkuShadowResume: map });
				const counts = countShadowResumeBuckets(map);
				return {
					success: true,
					videoId,
					completed: false,
					removed: existed,
					count: counts.totalCount,
					activeCount: counts.activeCount,
					completedCount: counts.completedCount,
				};
			}
			map[videoId] = {
				videoId,
				time,
				duration,
				updatedAt: now,
				completed: true,
				completedAt: now,
			};
			const pruned = normalizeAndPruneShadowResumeMap(map, {
				retentionDays,
				completedRetentionDays: safeCompletedDays,
				preserveId: videoId,
				now,
			});
			await chrome.storage.local.set({ shinkuShadowResume: pruned });
			const counts = countShadowResumeBuckets(pruned);
			return {
				success: true,
				videoId,
				completed: true,
				count: counts.totalCount,
				activeCount: counts.activeCount,
				completedCount: counts.completedCount,
			};
		}

		const existingTitle = sanitizeShadowTitle(map[videoId]?.title);
		const title = sanitizeShadowTitle(request.title) || existingTitle;
		const nextEntry = {
			videoId,
			time,
			duration,
			updatedAt: now,
		};
		if (title) {
			nextEntry.title = title;
		}
		map[videoId] = nextEntry;
		const pruned = normalizeAndPruneShadowResumeMap(map, {
			retentionDays,
			completedRetentionDays,
			preserveId: videoId,
			now,
		});
		await chrome.storage.local.set({ shinkuShadowResume: pruned });
		const counts = countShadowResumeBuckets(pruned);
		return {
			success: true,
			videoId,
			count: counts.totalCount,
			activeCount: counts.activeCount,
			completedCount: counts.completedCount,
		};
	});
}
