/**
 * Manages all playlist-related actions like adding, removing, clearing, and reordering.
 */

import { debouncedSyncToNativeHostFile } from "../background/core_services.js";
import { findM3u8InUrl, unregisterActiveScannerWindow } from "../background/handlers/m3u8_scanner.js";
import { clearResumeTimeThrottle } from "../background/handlers/playback.js";
import { createHandler } from "../background/handler_factory.js";
import { broadcastPlaylistState, broadcastItemUpdate, isFolderActive } from "../background/ui_broadcaster.js";
import { broadcastLog } from "../background/messaging.js";
import { isYouTubeUrl, normalizeYouTubeUrl, promptUserConfirmation } from "./commUtils.module.js";
import { nativeLink } from "./nativeLink.js";
import { storage } from "../background/storage_instance.js";
import { playbackManager } from "../background/playback_manager.js";
import { processPlaylist, processPlaylistItem } from "./item_processor.js";

// Keep track of URLs currently being processed to avoid concurrent duplicates
const scrapingInProgress = new Set();

export async function handleUpdateItemTitle(req) {
	const { folderId, itemId, newTitle } = req;
	if (!folderId || !itemId || !newTitle) return { success: false };

	const runLocked = (fn) =>
		typeof storage.withLock === "function" ? storage.withLock(fn) : fn();

	const outcome = await runLocked(async () => {
		const data = await storage.get();
		const actualFolderId = Object.keys(data.folders).find(
			(id) => id.toLowerCase() === folderId.toLowerCase()
		);

		if (!actualFolderId || !data.folders[actualFolderId]) return { found: false };

		const folder = data.folders[actualFolderId];
		const item = folder.playlist.find((i) => i.id === itemId);
		if (!item) return { found: false };

		let updated = false;
		if (item.title !== newTitle) {
			item.title = newTitle;
			item.lastModified = Date.now();
			await storage.set(data, actualFolderId);
			updated = true;
		}
		return { found: true, updated, actualFolderId };
	});

	if (!outcome.found) return { success: false };
	if (outcome.updated) {
		debouncedSyncToNativeHostFile(outcome.actualFolderId, false);

		// Surgical update for all UIs (instantly updates the single line)
		broadcastItemUpdate(outcome.actualFolderId, itemId, { title: newTitle });

		// Full state sync for consistency
		broadcastPlaylistState(outcome.actualFolderId);
	}
	return { success: true };
}

/**
 * Low-level helper to add a URL to a specific folder's data object.
 * Handles duplicate checking and persistence.
 */
async function addUrlToFolder(
	folderId,
	url,
	title,
	originalTab = null,
	sender = null,
	isAutoAdd = false,
) {
	try {
		const normalizedUrl = normalizeYouTubeUrl(url);
		const preCheckData = await storage.get();
		const preActualFolderId = Object.keys(preCheckData.folders).find(
			(id) => id.toLowerCase() === folderId.toLowerCase()
		);

		if (!preActualFolderId || !preCheckData.folders[preActualFolderId]) {
			return { success: false, error: `Folder '${folderId}' not found.` };
		}

		const preDuplicateBehavior =
			preCheckData.settings.uiPreferences.global.duplicateUrlBehavior || "ask";
		const preIsDuplicate = preCheckData.folders[preActualFolderId].playlist.some(
			(item) => normalizeYouTubeUrl(item.url) === normalizedUrl,
		);

		if (preIsDuplicate) {
			if (isAutoAdd) return { success: true, message: "Silent duplicate rejection." };
			if (preDuplicateBehavior === "never") {
				const logMessage = `[Background]: URL already in folder '${preActualFolderId}'. "Never Add" is on.`;
				broadcastLog({ text: logMessage, type: "info" });
				return { success: true, message: logMessage };
			}

			if (preDuplicateBehavior === "ask") {
				const preferredTabId = originalTab?.id || sender?.tab?.id || null;
				const confirmed = await promptUserConfirmation(
					`URL is already in folder '${preActualFolderId}'. Add it again?`,
					preferredTabId,
				);
				if (!confirmed) return { success: true, message: "Add cancelled by user." };
			}
		}

		// Use the centralized item processor to create the standard item object
		const newItem = processPlaylistItem({ url, title });
		if (!newItem) return { success: false, error: "Failed to process item." };

		const runLocked = (fn) =>
			typeof storage.withLock === "function" ? storage.withLock(fn) : fn();

		const lockResult = await runLocked(async () => {
			const data = await storage.get();
			const actualFolderId = Object.keys(data.folders).find(
				(id) => id.toLowerCase() === folderId.toLowerCase()
			);

			if (!actualFolderId || !data.folders[actualFolderId]) {
				return { earlyResponse: { success: false, error: `Folder '${folderId}' not found.` } };
			}

			const duplicateBehavior =
				data.settings.uiPreferences.global.duplicateUrlBehavior || "ask";
			const isDuplicate = data.folders[actualFolderId].playlist.some(
				(item) => normalizeYouTubeUrl(item.url) === normalizedUrl,
			);

			if (isDuplicate) {
				if (isAutoAdd) {
					return { earlyResponse: { success: true, message: "Silent duplicate rejection." } };
				}
				if (duplicateBehavior === "never") {
					const logMessage = `[Background]: URL already in folder '${actualFolderId}'. "Never Add" is on.`;
					broadcastLog({ text: logMessage, type: "info" });
					return { earlyResponse: { success: true, message: logMessage } };
				}
			}

			data.folders[actualFolderId].playlist.push(newItem);
			await storage.set(data, actualFolderId);
			return {
				actualFolderId,
				autoAppendOnAdd: Boolean(data.settings.uiPreferences.global.autoAppendOnAdd),
			};
		});

		if (lockResult.earlyResponse) {
			return lockResult.earlyResponse;
		}

		const { actualFolderId, autoAppendOnAdd } = lockResult;

		debouncedSyncToNativeHostFile(actualFolderId, true);

		broadcastLog({
			text: `[Background]: Added to '${actualFolderId}': ${newItem.title}`,
			type: "info",
		});

		// Check for live append or broadcast playlist change
		await playbackManager.initPromise;
		const isActive = isFolderActive(actualFolderId);
		if (isActive && autoAppendOnAdd) {
			nativeLink
				.append(newItem, actualFolderId)
				.then(() => broadcastPlaylistState(actualFolderId))
				.catch((e) => console.warn("[PlaylistManager] Live append failed:", e));
		} else {
			await broadcastPlaylistState(actualFolderId);
		}

		return { success: true, item: newItem };
	} catch (error) {
		console.error("[PlaylistManager] Error adding URL:", error);
		return { success: false, error: error.message };
	}
}

function buildYouTubeOEmbedUrl(rawUrl) {
	const parsed = new URL(rawUrl);
	const host = parsed.hostname.toLowerCase();
	const path = parsed.pathname.replace(/\/+$/, "");
	const listId = parsed.searchParams.get("list");

	if ((host === "youtube.com" || host.endsWith(".youtube.com")) && path === "/playlist" && listId) {
		const target = `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`;
		return {
			isPlaylist: true,
			oEmbedUrl: `https://www.youtube.com/oembed?url=${encodeURIComponent(target)}&format=json`,
		};
	}

	let videoId = parsed.searchParams.get("v");
	if (!videoId && host === "youtu.be") {
		const parts = parsed.pathname.slice(1).split("/").filter(Boolean);
		videoId = parts[0] === "watch" ? parsed.searchParams.get("v") : parts[0];
	} else if (!videoId) {
		const parts = parsed.pathname.split("/").filter(Boolean);
		if (parts.length >= 2 && ["shorts", "live", "embed", "v"].includes(parts[0])) {
			videoId = parts[1];
		}
	}

	if (!videoId || !/^[a-zA-Z0-9_-]{1,64}$/.test(videoId)) {
		throw new Error("Could not extract YouTube video ID");
	}
	const target = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
	return {
		isPlaylist: false,
		oEmbedUrl: `https://www.youtube.com/oembed?url=${encodeURIComponent(target)}&format=json`,
	};
}

/**
 * Handles complex URL addition including YouTube scraping and M3U8 scanning.
 */
async function _scrapeAndAddUrl(
	folderId,
	urlToAdd,
	tab,
	sender,
	skipYouTubeCheck = false,
	isAutoAdd = false,
) {
	const isYt = isYouTubeUrl(urlToAdd);

	if (isYt && !skipYouTubeCheck) {
		broadcastLog({
			text: `[Background]: YouTube URL detected. Scraping title...`,
			type: "info",
		});

		const isPlaylistHint = (() => {
			try {
				const u = new URL(urlToAdd);
				return u.pathname.replace(/\/+$/, "") === "/playlist" && u.searchParams.has("list");
			} catch {
				return false;
			}
		})();

		try {
			const { isPlaylist, oEmbedUrl } = buildYouTubeOEmbedUrl(urlToAdd);
			const response = await fetch(oEmbedUrl, { signal: AbortSignal.timeout(5000) });
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}`);
			}
			const videoDetails = await response.json();

			const itemTitle =
				videoDetails.title ||
				(isPlaylist ? "YouTube Playlist" : "YouTube Video");
			const finalTitle = videoDetails.author_name
				? `${videoDetails.author_name} - ${itemTitle}`
				: itemTitle;

			return await addUrlToFolder(folderId, urlToAdd, finalTitle, tab, sender, isAutoAdd);
		} catch (e) {
			broadcastLog({
				text: `[Background]: YouTube oEmbed scrape failed: ${e.message}. Adding URL directly without scanner.`,
				type: "warning",
			});
			const fallbackTitle = isPlaylistHint ? "YouTube Playlist" : "YouTube Video";
			return await addUrlToFolder(folderId, urlToAdd, fallbackTitle, tab, sender, isAutoAdd);
		}
	} else {
		broadcastLog({
			text: `[Background]: Non-YouTube URL detected. Scanning for stream and title...`,
			type: "info",
		});

		let scanResult;
		try {
			scanResult = await findM3u8InUrl(urlToAdd, tab);
			// Refinement 4: Only fail if the URL is missing.
			// findM3u8InUrl already handles fallback titles.
			if (scanResult.url) {
				return await addUrlToFolder(
					folderId,
					scanResult.url,
					scanResult.title || "Scanned Stream",
					tab,
					sender,
					isAutoAdd,
				);
			} else {
				const message = `[Background]: Scanner did not detect a video stream on '${urlToAdd}'. Nothing added.`;
				broadcastLog({ text: message, type: "info" });
				return { success: false, error: message };
			}
		} catch (error) {
			const message = `[Background]: Scanner failed for '${urlToAdd}'. Adding original URL as fallback. Error: ${error.message}`;
			broadcastLog({ text: message, type: "info" });
			return await addUrlToFolder(folderId, urlToAdd, urlToAdd, tab, sender, isAutoAdd);
		} finally {
			if (scanResult?.scannerTab?.windowId) {
				chrome.windows.remove(scanResult.scannerTab.windowId).catch(() => {});
			}
			if (scanResult?.scannerTab?.id) {
				unregisterActiveScannerWindow(scanResult.scannerTab.id).catch(() => {});
			}
		}
	}
}

/**
 * Orchestrates the addition of a URL based on an incoming request.
 */
export async function handleAdd(request, sender) {
	let tabId = request.tabId || sender.tab?.id;
	const folderId = request.folderId;
	let tab = request.tab || sender.tab;
	const isAutoAdd = !!request.isAutoAdd;
	const isStreamUrl = !!request.isStreamUrl;

	if (!tab && tabId) {
		try {
			tab = await chrome.tabs.get(tabId);
		} catch (e) {
			console.debug("[PlaylistManager] Failed to get tab for tabId:", tabId, e);
		}
	}
	if (!tab) {
		const [activeTab] = await chrome.tabs.query({
			active: true,
			currentWindow: true,
		});
		tab = activeTab;
		tabId = tab?.id;
	}

	const urlToProcess = request.data?.url || tab?.url;
	const normalizedDedupKey = urlToProcess ? normalizeYouTubeUrl(urlToProcess) : null;
	if (normalizedDedupKey && scrapingInProgress.has(normalizedDedupKey)) {
		return { success: true, message: "Scraping already in progress." };
	}

	if (!folderId) {
		return { success: false, error: "Missing folderId for add action." };
	}

	// Case 1: We already have URL and Title (Manual or simple direct add)
	if (request.data?.url && request.data?.title) {
		const key = normalizeYouTubeUrl(request.data.url);
		scrapingInProgress.add(key);
		try {
			return await addUrlToFolder(
				folderId,
				request.data.url,
				request.data.title,
				tab,
				sender,
				isAutoAdd
			);
		} finally {
			scrapingInProgress.delete(key);
		}
	} 
	
	// Case 2: We have a URL but no title, and it's marked as a stream URL (Bypass Scanner)
	// This is the specific path used by Auto-Add to avoid opening scanner windows.
	if (isStreamUrl && request.data?.url) {
		const key = normalizeYouTubeUrl(request.data.url);
		scrapingInProgress.add(key);
		try {
			// Just use the page title or URL as title
			const title = tab?.title || request.data.url;
			return await addUrlToFolder(
				folderId,
				request.data.url,
				title,
				tab,
				sender,
				isAutoAdd
			);
		} finally {
			scrapingInProgress.delete(key);
		}
	}

	// Case 3: Need to scrape (Normal Add button click or Context Menu)
	const urlToScan = request.data?.url || tab?.url;
	if (!urlToScan) {
		return { success: false, error: "Cannot scrape this page. URL missing." };
	}
	const scanKey = normalizeYouTubeUrl(urlToScan);
	scrapingInProgress.add(scanKey);
	try {
		return await _scrapeAndAddUrl(folderId, urlToScan, tab, sender, false, isAutoAdd);
	} finally {
		scrapingInProgress.delete(scanKey);
	}
}

const PLAYLIST_MUTATION_OPTIONS = Object.freeze({
	requireFolder: true,
	syncToNative: true,
	syncImmediate: true,
	broadcastPlaylist: true,
});

export const handleClear = createHandler(async (context) => {
	const { folderId, data } = context;
	const actualFolderId = Object.keys(data.folders).find(
		(id) => id.toLowerCase() === folderId.toLowerCase()
	);

	if (!actualFolderId || !data.folders[actualFolderId])
		return { success: false, error: "Folder not found." };

	context.folderId = actualFolderId;
	const removedIds = (data.folders[actualFolderId].playlist || []).map((i) => i.id).filter(Boolean);
	data.folders[actualFolderId].playlist = [];
	data.folders[actualFolderId].lastPlayedId = null;
	clearResumeTimeThrottle(removedIds);

	if (data.settings.uiPreferences.global.liveRemoval !== false) {
		nativeLink.clearLive(actualFolderId).catch(() => {});
	}
	
	return { success: true, folderId: actualFolderId, message: `Playlist for '${actualFolderId}' cleared.` };
}, PLAYLIST_MUTATION_OPTIONS);

export const handleRemoveItem = createHandler(async (context) => {
	const { request, folderId, data } = context;
	const indexToRemove = request.data?.index;
	const idToRemove = request.data?.id;

	const actualFolderId = Object.keys(data.folders).find(
		(id) => id.toLowerCase() === folderId.toLowerCase()
	);

	if (actualFolderId && data.folders[actualFolderId]) {
		context.folderId = actualFolderId;
		const playlist = data.folders[actualFolderId].playlist;
		let finalIndex = -1;

		if (idToRemove) {
			finalIndex = playlist.findIndex((item) => item.id === idToRemove);
		} else if (typeof indexToRemove === "number") {
			finalIndex = indexToRemove;
		}

		if (finalIndex >= 0 && finalIndex < playlist.length) {
			const itemToRemove = playlist[finalIndex];
			playlist.splice(finalIndex, 1);
			clearResumeTimeThrottle(itemToRemove.id);

			if (data.folders[actualFolderId].lastPlayedId === itemToRemove.id) {
				data.folders[actualFolderId].lastPlayedId = null;
			}

			if (data.settings.uiPreferences.global.liveRemoval !== false) {
				nativeLink.call("remove_item_live", {
					folderId: actualFolderId,
					itemId: itemToRemove.id,
				}).catch((e) => console.warn("[PlaylistManager] Live removal failed:", e));
			}
			return { success: true, folderId: actualFolderId, message: "Item removed." };
		}
	}
	return { success: false, error: "Invalid item index or ID." };
}, PLAYLIST_MUTATION_OPTIONS);

export const handleSetPlaylistOrder = createHandler(async (context) => {
	const { request, folderId, data } = context;
	const rawOrder = request.data?.order;
	if (!Array.isArray(rawOrder)) {
		return { success: false, error: "Invalid playlist order." };
	}
	const actualFolderId = Object.keys(data.folders).find(
		(id) => id.toLowerCase() === folderId.toLowerCase()
	);

	if (!actualFolderId || !data.folders[actualFolderId]) return { success: false };

	const existingById = new Map(
		(data.folders[actualFolderId].playlist || []).map((item) => [item.id, item]),
	);

	const mergedOrder = [];
	for (const rawItem of rawOrder) {
		const processed = processPlaylist([rawItem])[0];
		if (!processed) continue;
		const existingItem = existingById.get(processed.id);
		if (existingItem) {
			const incomingHasTs = typeof rawItem?.lastModified === "number";
			const existingTs = typeof existingItem.lastModified === "number" ? existingItem.lastModified : 0;
			const incomingTs = incomingHasTs ? rawItem.lastModified : 0;
			if (!incomingHasTs || existingTs > incomingTs) {
				mergedOrder.push({
					...processed,
					title: existingItem.title || processed.title,
					resumeTime: existingItem.resumeTime ?? processed.resumeTime,
					watched: existingItem.watched ?? processed.watched,
					markedAsWatched: existingItem.markedAsWatched ?? processed.markedAsWatched,
					currentlyPlaying: existingItem.currentlyPlaying ?? processed.currentlyPlaying,
					lastModified: Math.max(existingTs, incomingTs) || existingItem.lastModified || processed.lastModified,
				});
			} else {
				mergedOrder.push({
					...processed,
					currentlyPlaying: existingItem.currentlyPlaying ?? processed.currentlyPlaying,
				});
			}
		} else {
			mergedOrder.push(processed);
		}
	}

	context.folderId = actualFolderId;
	data.folders[actualFolderId].playlist = mergedOrder;
	
	return { success: true, folderId: actualFolderId };
}, PLAYLIST_MUTATION_OPTIONS);

export const handleGetSmartReorder = createHandler(async (context) => {
	const { folderId, storage } = context;
	await debouncedSyncToNativeHostFile(folderId, true);
	const response = await nativeLink.getSmartReorder(folderId);
	
	if (response.success && Array.isArray(response.playlist)) {
		return await storage.withLock(async () => {
			// RE-FETCH FRESH DATA to avoid overwriting concurrent changes (e.g. from heartbeats or other tabs)
			// while we were waiting for the Python reorder.
			const freshData = await storage.get(true);
			context.data = freshData;

			const actualFolderId = Object.keys(freshData.folders).find(
				(id) => id.toLowerCase() === folderId.toLowerCase()
			);

			if (actualFolderId && freshData.folders[actualFolderId]) {
				context.folderId = actualFolderId;
				const freshPlaylist = freshData.folders[actualFolderId].playlist || [];
				const freshById = new Map(freshPlaylist.map((item) => [item.id, item]));
				const seenIds = new Set();
				const mergedPlaylist = [];

				for (const reorderedItem of response.playlist) {
					if (!reorderedItem?.id || seenIds.has(reorderedItem.id)) continue;
					const freshItem = freshById.get(reorderedItem.id);
					if (!freshItem) continue; // Drop items concurrently deleted in browser storage
					seenIds.add(reorderedItem.id);

					const freshTs = typeof freshItem.lastModified === "number" ? freshItem.lastModified : 0;
					const reorderedTs = typeof reorderedItem.lastModified === "number" ? reorderedItem.lastModified : 0;
					if (freshTs >= reorderedTs) {
						mergedPlaylist.push(freshItem);
					} else {
						mergedPlaylist.push({
							...freshItem,
							...reorderedItem,
							currentlyPlaying: freshItem.currentlyPlaying,
						});
					}
				}

				// Append items concurrently added while Python reorder was in flight
				for (const freshItem of freshPlaylist) {
					if (!seenIds.has(freshItem.id)) {
						mergedPlaylist.push(freshItem);
					}
				}

				freshData.folders[actualFolderId].playlist = mergedPlaylist;
				await storage.set(freshData, actualFolderId);
				return { success: true, folderId: actualFolderId, playlist: mergedPlaylist };
			}
			return response;
		});
	}
	
	return response;
}, {
	requireFolder: true,
	broadcastPlaylist: true,
	manualPersistence: true,
});

export async function handleAddFromContextMenu(folderId, urlToAdd, title, tab) {
	const dedupKey = normalizeYouTubeUrl(urlToAdd);
	if (scrapingInProgress.has(dedupKey)) return { success: true };
	scrapingInProgress.add(dedupKey);
	try {
		return await _scrapeAndAddUrl(folderId, urlToAdd, tab, null);
	} finally {
		scrapingInProgress.delete(dedupKey);
	}
}

export async function handleGetPlaylist(request) {
	// Optimization: Use getFolder to avoid loading the entire library
	const { folder, settings } = await storage.getFolder(request.folderId);
	if (!folder) {
		return { success: false, error: `Folder '${request.folderId}' not found.` };
	}

	const { mpv_playback_cache } = await chrome.storage.local.get("mpv_playback_cache");
	
	// Fast Path: Check if cache already has status for THIS folder
	let finalStatus = null;
	if (mpv_playback_cache && mpv_playback_cache.folderId?.toLowerCase() === request.folderId?.toLowerCase()) {
		finalStatus = {
			isRunning: mpv_playback_cache.isRunning !== false,
			isPaused: mpv_playback_cache.isPaused,
			isIdle: mpv_playback_cache.isIdle,
			sessionIds: mpv_playback_cache.sessionIds,
			lastPlayedId: mpv_playback_cache.lastPlayedId,
			folderId: mpv_playback_cache.folderId,
		};
	}

	// Deep Check: Only query native host if cache is missing or says it's running (to get latest readahead/sessionIds)
	let hasAuthoritativeStatus = false;
	if (!finalStatus || finalStatus.isRunning) {
		const statusResponse = await nativeLink.getPlaybackStatus().catch(() => null);
		
		if (statusResponse?.success) {
			hasAuthoritativeStatus = true;
			if (!statusResponse.isRunning) {
				await playbackManager.clearStalePlaybackState(null, { preserveRecentLaunch: true });
				finalStatus = { isRunning: false, isPaused: false, isIdle: false, sessionIds: [] };
			} else {
				finalStatus = statusResponse;
				if (finalStatus.folderId) {
					const freshCache = {
						folderId: finalStatus.folderId,
						isRunning: true,
						isPaused: finalStatus.isPaused || false,
						isIdle: finalStatus.isIdle || false,
						sessionIds: finalStatus.sessionIds || [],
						lastPlayedId: finalStatus.lastPlayedId,
						timestamp: Date.now()
					};
					await playbackManager.setPlaybackCache(freshCache);
				}
			}
		}
	}

	const isProcessRunning = !!finalStatus?.isRunning;
	await playbackManager.initPromise;
	const isManagerActive = !hasAuthoritativeStatus && isFolderActive(request.folderId);
	let isActive = (isProcessRunning || isManagerActive) && (finalStatus?.folderId?.toLowerCase() === request.folderId?.toLowerCase() || !finalStatus?.folderId);
	let needsAppend = false;
	const lastPlayedId = finalStatus?.lastPlayedId || folder.lastPlayedId;

	// Calculate if we need append based on session IDs in cache vs current playlist
	if (isActive && finalStatus?.sessionIds) {
		const sessionIds = new Set(finalStatus.sessionIds);
		needsAppend = folder.playlist.some((item) => !sessionIds.has(item.id));
	}

	return {
		success: true,
		list: folder.playlist,
		lastPlayedId: lastPlayedId,
		isRunning: isActive,
		needsAppend: needsAppend,
		sessionIds: isActive ? finalStatus?.sessionIds || [] : [],
		isPaused: isActive ? ((finalStatus?.isPaused || finalStatus?.isIdle) ?? false) : false,
		isIdle: isActive ? (finalStatus?.isIdle ?? false) : false
	};
}
