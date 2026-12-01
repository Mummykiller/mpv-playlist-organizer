// background/playback_storage_sync.js
// Extracted storage-backed playlist telemetry and status mutators for playback handlers.
// All read-modify-write paths are serialized under storage.withLock while external IPC,
// playback cache updates, and UI broadcasts remain outside the lock.

import { debouncedSyncToNativeHostFile } from "./core_services.js";
import { storage } from "./storage_instance.js";
import { broadcastItemUpdate } from "./ui_broadcaster.js";

export const RESUME_TIME_WRITE_THROTTLE_MS = 10000;
const resumeTimeThrottles = new Map(); // itemId -> lastWriteTimestamp
const pendingResumeUpdates = new Map(); // itemId -> { folderId, itemId, resumeTime, lastModified }
const pendingResumeTimers = new Map(); // itemId -> timeoutId

const runLocked = (fn) =>
	typeof storage.withLock === "function" ? storage.withLock(fn) : fn();

export function getCanonicalFolderId(storageData, folderId) {
	if (!folderId || !storageData?.folders) return folderId;
	return (
		Object.keys(storageData.folders).find(
			(id) => id.toLowerCase() === folderId.toLowerCase(),
		) || folderId
	);
}

export function clearResumeTimeThrottle(itemIds = null) {
	if (itemIds === null) {
		resumeTimeThrottles.clear();
		for (const timerId of pendingResumeTimers.values()) {
			clearTimeout(timerId);
		}
		pendingResumeTimers.clear();
		pendingResumeUpdates.clear();
		return;
	}
	const list = Array.isArray(itemIds) ? itemIds : [itemIds];
	for (const id of list) {
		if (!id) continue;
		resumeTimeThrottles.delete(id);
		pendingResumeUpdates.delete(id);
		if (pendingResumeTimers.has(id)) {
			clearTimeout(pendingResumeTimers.get(id));
			pendingResumeTimers.delete(id);
		}
	}
}

/**
 * Flushes throttled pending resume-time updates to storage under storage.withLock.
 * @param {string|string[]|null} [targetItemIds=null] Specific item ID(s) to flush, or null for all.
 * @returns {Promise<number>} Number of items persisted.
 */
export async function flushPendingResumeUpdates(targetItemIds = null) {
	const entriesToFlush = [];
	if (targetItemIds === null) {
		for (const [id, entry] of pendingResumeUpdates.entries()) {
			entriesToFlush.push(entry);
			pendingResumeUpdates.delete(id);
			if (pendingResumeTimers.has(id)) {
				clearTimeout(pendingResumeTimers.get(id));
				pendingResumeTimers.delete(id);
			}
		}
	} else {
		const ids = Array.isArray(targetItemIds) ? targetItemIds : [targetItemIds];
		for (const id of ids) {
			if (!id || !pendingResumeUpdates.has(id)) continue;
			entriesToFlush.push(pendingResumeUpdates.get(id));
			pendingResumeUpdates.delete(id);
			if (pendingResumeTimers.has(id)) {
				clearTimeout(pendingResumeTimers.get(id));
				pendingResumeTimers.delete(id);
			}
		}
	}

	if (entriesToFlush.length === 0) return 0;

	const { dirtyFolders, persistedCount } = await runLocked(async () => {
		const storageData = await storage.get();
		const dirty = new Set();
		let count = 0;
		const now = Date.now();

		for (const entry of entriesToFlush) {
			const actualFolderId = getCanonicalFolderId(storageData, entry.folderId);
			const folder = actualFolderId ? storageData.folders?.[actualFolderId] : null;
			if (!folder || !Array.isArray(folder.playlist)) continue;

			const item = folder.playlist.find((i) => i.id === entry.itemId);
			if (!item) continue;

			const existingTs = typeof item.lastModified === "number" ? item.lastModified : 0;
			const incomingTs = typeof entry.lastModified === "number" ? entry.lastModified : now;
			if (incomingTs >= existingTs) {
				item.resumeTime = entry.resumeTime;
				item.lastModified = incomingTs;
				dirty.add(actualFolderId);
				resumeTimeThrottles.set(entry.itemId, now);
				count++;
			}
		}

		for (const fid of dirty) {
			await storage.set(storageData, fid);
		}
		return { dirtyFolders: Array.from(dirty), persistedCount: count };
	});

	for (const fid of dirtyFolders) {
		debouncedSyncToNativeHostFile(fid, false);
	}
	return persistedCount;
}

/**
 * Clears currentlyPlaying flags for a folder on MPV exit under storage.withLock.
 */
export async function clearCurrentlyPlayingLocked(folderId) {
	return runLocked(async () => {
		const storageData = await storage.get();
		const actualFolderId = getCanonicalFolderId(storageData, folderId);
		const folder = storageData.folders?.[actualFolderId] || null;

		if (folder && Array.isArray(folder.playlist)) {
			let playingFlagCleared = false;
			const now = Date.now();
			folder.playlist.forEach((item) => {
				if (item.currentlyPlaying) {
					item.currentlyPlaying = false;
					item.lastModified = now;
					playingFlagCleared = true;
				}
			});
			if (playingFlagCleared) {
				await storage.set(storageData, actualFolderId);
			}
		}

		return {
			actualFolderId,
			folder: folder ? { ...folder, playlist: Array.isArray(folder.playlist) ? [...folder.playlist] : [] } : null,
			globalPrefs: storageData?.settings?.uiPreferences?.global || {},
		};
	});
}

/**
 * Applies Smart Resume reordered playlist items from _handlePlayM3ULogic under storage.withLock.
 */
export async function syncSmartResumePlaylistLocked(folderId, playlistItems) {
	return runLocked(async () => {
		const freshData = await storage.get();
		const actualFolderId = getCanonicalFolderId(freshData, folderId);
		if (!freshData.folders?.[actualFolderId]) {
			return { actualFolderId, updated: false };
		}
		freshData.folders[actualFolderId].playlist = playlistItems;
		if (playlistItems.length > 0) {
			freshData.folders[actualFolderId].lastPlayedId = playlistItems[0].id;
		}
		await storage.set(freshData, actualFolderId);
		return {
			actualFolderId,
			updated: true,
			playlist: [...freshData.folders[actualFolderId].playlist],
		};
	});
}

/**
 * Updates folder.lastPlayedId and mutually exclusive item.currentlyPlaying under storage.withLock.
 */
export async function updateLastPlayedLocked(folderId, itemId) {
	return runLocked(async () => {
		const storageData = await storage.get();
		const actualFolderId = getCanonicalFolderId(storageData, folderId);
		const folder = storageData.folders?.[actualFolderId];

		if (!folder) {
			return { actualFolderId, found: false, playlist: null };
		}

		const now = Date.now();
		folder.lastPlayedId = itemId;
		folder.playlist.forEach((item) => {
			const isCurrent = item.id === itemId;
			if (item.currentlyPlaying !== isCurrent || isCurrent) {
				item.currentlyPlaying = isCurrent;
				item.lastModified = now;
			}
		});

		await storage.set(storageData, actualFolderId);
		return {
			actualFolderId,
			found: true,
			playlist: [...folder.playlist],
		};
	});
}

/**
 * Persists item resumeTime with 10s throttle + trailing flush guarantee under storage.withLock.
 */
export async function updateItemResumeTime(data) {
	const { folderId, itemId, resumeTime, lastModified } = data;
	if (!folderId || !itemId || itemId === -1 || itemId === "-1") return;

	const now = Date.now();
	const effectiveLastModified = lastModified || now;
	const lastWrite = resumeTimeThrottles.get(itemId) || 0;

	if (now - lastWrite >= RESUME_TIME_WRITE_THROTTLE_MS) {
		// Cancel any queued trailing flush since we are writing the latest timestamp now
		pendingResumeUpdates.delete(itemId);
		if (pendingResumeTimers.has(itemId)) {
			clearTimeout(pendingResumeTimers.get(itemId));
			pendingResumeTimers.delete(itemId);
		}
		resumeTimeThrottles.set(itemId, now);

		const outcome = await runLocked(async () => {
			const storageData = await storage.get();
			const actualFolderId = getCanonicalFolderId(storageData, folderId);
			const folder = actualFolderId ? storageData.folders?.[actualFolderId] : null;
			if (!folder || !Array.isArray(folder.playlist)) {
				return { found: false, actualFolderId };
			}
			const item = folder.playlist.find((i) => i.id === itemId);
			if (!item) return { found: false, actualFolderId };

			item.resumeTime = resumeTime;
			item.lastModified = effectiveLastModified;
			await storage.set(storageData, actualFolderId);
			return { found: true, actualFolderId, resumeTime: item.resumeTime };
		});

		if (outcome.found) {
			debouncedSyncToNativeHostFile(outcome.actualFolderId, false);
			broadcastItemUpdate(outcome.actualFolderId, itemId, {
				resumeTime: outcome.resumeTime,
			});
		}
		return;
	}

	// Within the 10s throttle window: store latest value for trailing flush so no progress is lost
	pendingResumeUpdates.set(itemId, {
		folderId,
		itemId,
		resumeTime,
		lastModified: effectiveLastModified,
	});

	if (!pendingResumeTimers.has(itemId)) {
		const delayMs = Math.max(10, RESUME_TIME_WRITE_THROTTLE_MS - (now - lastWrite));
		const timerId = setTimeout(() => {
			pendingResumeTimers.delete(itemId);
			flushPendingResumeUpdates(itemId).catch((e) => {
				console.debug("[PlaybackStorageSync] Trailing resume flush failed:", e?.message || e);
			});
		}, delayMs);
		pendingResumeTimers.set(itemId, timerId);
	}

	// Still broadcast real-time delta for UI progress indicators
	const snapshot = await storage.get();
	const actualFolderId = getCanonicalFolderId(snapshot, folderId);
	const folder = actualFolderId ? snapshot.folders?.[actualFolderId] : null;
	if (folder?.playlist?.some((i) => i.id === itemId)) {
		broadcastItemUpdate(actualFolderId, itemId, { resumeTime });
	}
}

/**
 * Updates item.currentlyPlaying after playback_status_changed using a fresh locked storage read.
 */
export async function syncPlaybackStatusCurrentlyPlayingLocked(folderId, lastPlayedId) {
	return runLocked(async () => {
		const storageData = await storage.get();
		const actualFolderId = getCanonicalFolderId(storageData, folderId);
		const folder = storageData.folders?.[actualFolderId];
		if (!folder) {
			return { actualFolderId, found: false, playlist: null };
		}

		if (lastPlayedId && Array.isArray(folder.playlist)) {
			let changed = false;
			const now = Date.now();
			folder.playlist.forEach((item) => {
				const isCurrent = item.id === lastPlayedId;
				if (item.currentlyPlaying !== isCurrent) {
					item.currentlyPlaying = isCurrent;
					item.lastModified = now;
					changed = true;
				}
			});
			if (changed) {
				await storage.set(storageData, actualFolderId);
			}
		}

		return {
			actualFolderId,
			found: true,
			playlist: Array.isArray(folder.playlist) ? [...folder.playlist] : [],
		};
	});
}

/**
 * Updates watched / markedAsWatched flags for a single item under storage.withLock.
 */
export async function updateItemMarkedAsWatchedLocked({
	folderId,
	itemId,
	markedAsWatched,
	watched,
	lastModified,
}) {
	return runLocked(async () => {
		const storageData = await storage.get();
		const actualFolderId = getCanonicalFolderId(storageData, folderId);
		const folder = actualFolderId ? storageData.folders?.[actualFolderId] : null;
		if (!folder || !Array.isArray(folder.playlist)) {
			return { actualFolderId, found: false };
		}

		const item = folder.playlist.find((i) => i.id === itemId);
		if (!item) {
			return { actualFolderId, found: false };
		}

		if (markedAsWatched !== undefined) item.markedAsWatched = markedAsWatched;
		if (watched !== undefined) item.watched = watched;
		item.lastModified = lastModified || Date.now();

		await storage.set(storageData, actualFolderId);
		return {
			actualFolderId,
			found: true,
			watched: item.watched,
			markedAsWatched: item.markedAsWatched,
		};
	});
}

/**
 * Reconciles lastPlayedId and item resumeTime on session restoration under storage.withLock.
 * Only overwrites resumeTime when diskItem.lastModified >= item.lastModified.
 */
export async function reconcileSessionRestoredLocked(rawFolderId, result) {
	return runLocked(async () => {
		const storageData = await storage.get();
		const folderId = getCanonicalFolderId(storageData, rawFolderId);
		const folder = storageData.folders?.[folderId];
		if (!folder) {
			return { found: false, folderId };
		}

		let needsSave = false;
		if (result.lastPlayedId && result.lastPlayedId !== folder.lastPlayedId) {
			folder.lastPlayedId = result.lastPlayedId;
			needsSave = true;
		}

		if (result.playlist && Array.isArray(result.playlist)) {
			const diskPlaylistMap = new Map(result.playlist.map((item) => [item.id, item]));
			const now = Date.now();
			folder.playlist.forEach((item) => {
				const diskItem = diskPlaylistMap.get(item.id);
				if (!diskItem) return;
				const diskResume = diskItem.resumeTime ?? diskItem.resume_time;
				if (diskResume === undefined || item.resumeTime === diskResume) return;

				const diskTs = diskItem.lastModified ?? diskItem.last_modified ?? 0;
				const localTs = item.lastModified || 0;
				if (diskTs >= localTs) {
					item.resumeTime = diskResume;
					item.lastModified = diskTs || now;
					needsSave = true;
				}
			});
		}

		if (needsSave) {
			await storage.set(storageData, folderId);
		}

		return {
			found: true,
			folderId,
			folderName: folder.name || folderId,
			playlist: [...folder.playlist],
		};
	});
}
