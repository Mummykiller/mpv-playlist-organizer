/**
 * Serialized storage mutations and sanitization for `shinkuLibrary`.
 */

import {
	FORBIDDEN_KEYS,
	MAX_LIBRARY_ENTRIES,
	createSerialQueue,
	extractYouTubeVideoId,
	getYtToolsLogger,
	isAllowedYouTubeThumbnailUrl,
	isAllowedYouTubeVideoUrl,
	isValidVideoId,
	verifyTabMutationAccess,
} from "./common.js";

const enqueueLibraryWrite = createSerialQueue();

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
		const access = await verifyTabMutationAccess(sender);
		if (!access.allowed) {
			return { success: false, error: access.error };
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

	const logger = getYtToolsLogger();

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
