// background/ui_broadcaster.js

import { storage } from "./storage_instance.js";
import { nativeLink } from "../utils/nativeLink.js";
import { broadcastToTabs } from "./messaging.js";
import { playbackManager } from "./playback_manager.js";

/**
 * Checks if a specific folder is currently active in MPV.
 * @param {string} folderId The ID of the folder to check.
 * @returns {boolean} True if the folder is active and playing.
 */
export function isFolderActive(folderId) {
	const session = playbackManager.findSessionByFolderId(folderId);
	return !!(session && session.isPlaying);
}

const IDLE_VISUAL_STATE = Object.freeze({
	isActive: false,
	isRunning: false,
	isPaused: false,
	needsAppend: false,
	sessionIds: [],
});

/**
 * Robust async check for visual playback state.
 * Returns { isActive, isPaused } and accounts for sync status (UI Reversion).
 */
export async function getVisualPlaybackState(folderId, playlist = null) {
	try {
		await playbackManager.initPromise;
		// 1. Try to get real-time status with a tight timeout
		const statusResponse = await nativeLink.getPlaybackStatus().catch(() => null);
		const hasAuthoritativeStatus = Boolean(statusResponse && statusResponse.success !== false);

		// Authoritative "not running" from native host clears any stale local session/cache
		if (hasAuthoritativeStatus && !statusResponse.isRunning) {
			await playbackManager.clearStalePlaybackState(null, { preserveRecentLaunch: true });
			return { ...IDLE_VISUAL_STATE, folderId };
		}

		// 2. If native host is not available/timed out, fallback to local cache
		let finalStatus = hasAuthoritativeStatus ? statusResponse : null;
		if (!finalStatus) {
			const { mpv_playback_cache } = await chrome.storage.local.get(
				"mpv_playback_cache",
			);
			if (mpv_playback_cache && mpv_playback_cache.folderId?.toLowerCase() === folderId?.toLowerCase()) {
				finalStatus = {
					isRunning: mpv_playback_cache.isRunning !== false,
					isPaused: mpv_playback_cache.isPaused,
					sessionIds: mpv_playback_cache.sessionIds,
					lastPlayedId: mpv_playback_cache.lastPlayedId,
					folderId: mpv_playback_cache.folderId,
				};
			}
		}

		if (!finalStatus)
			return { ...IDLE_VISUAL_STATE };

		// Rely on automated normalization
		const isProcessRunning = !!finalStatus.isRunning;
		const isManagerActive = !hasAuthoritativeStatus && isFolderActive(folderId);
		const folderMatches = finalStatus.folderId?.toLowerCase() === folderId?.toLowerCase();
		const isActive = (isProcessRunning || isManagerActive) && folderMatches;
		
		const isPaused = (finalStatus.isPaused || finalStatus.isIdle) ?? false;
		let needsAppend = false;
		const lastPlayedId = finalStatus.lastPlayedId;

		const rawSessionIds = finalStatus.sessionIds;
		if (isActive && rawSessionIds && playlist) {
			const sessionIdsSet = new Set(rawSessionIds);
			needsAppend = playlist.some((item) => !sessionIdsSet.has(item.id));
		}

		return {
			folderId: finalStatus.folderId || folderId,
			isActive,
			isRunning: isActive,
			isPaused,
			needsAppend,
			lastPlayedId,
			sessionIds: isActive ? rawSessionIds || [] : [],
		};
	} catch (e) {
		console.error("[UIBroadcaster] Error getting playback state:", e);
		return { ...IDLE_VISUAL_STATE };
	}
}

/**
 * Broadcasts a full playlist update to all UI components.
 * Standardizes the payload structure to prevent UI flicker/mismatches.
 */
export async function broadcastPlaylistState(folderId, playlist = null, action = "playlist_dirty") {
	await playbackManager.initPromise;
	const data = await storage.get();
	const actualFolderId =
		(folderId &&
			Object.keys(data.folders || {}).find(
				(k) => k.toLowerCase() === folderId.toLowerCase(),
			)) ||
		folderId;
	const targetPlaylist = playlist || data.folders?.[actualFolderId]?.playlist || [];
	
	const { isActive, isPaused, needsAppend, lastPlayedId, sessionIds } = 
		await getVisualPlaybackState(actualFolderId, targetPlaylist);

	// Get completed items for visual filtering
	const session = playbackManager.findSessionByFolderId(actualFolderId);
	const completedIds = session ? Array.from(session.completedItemIds) : [];

	// Fetch current cache for flag persistence (launching/idle/health)
	const { mpv_playback_cache: storageCache } = await chrome.storage.local.get("mpv_playback_cache");
	const mpv_playback_cache = storageCache || playbackManager.syncCache;
	const cacheMatchesFolder = Boolean(
		mpv_playback_cache &&
			mpv_playback_cache.folderId?.toLowerCase() === actualFolderId?.toLowerCase(),
	);

	// Standardize state object to ensure all flags are present for UI syncing.
	const pbState = {
		folderId: actualFolderId,
		isRunning: isActive,
		isLaunching: Boolean(cacheMatchesFolder && mpv_playback_cache?.isLaunching),
		isAppending: false, // Background is source of truth
		isPaused: isPaused,
		isIdle: Boolean(cacheMatchesFolder && mpv_playback_cache?.isIdle),
		needsAppend: needsAppend,
		health: (cacheMatchesFolder && mpv_playback_cache?.health) || "ok",
		lastPlayedId:
			lastPlayedId ||
			(cacheMatchesFolder
				? mpv_playback_cache?.last_played_id || mpv_playback_cache?.lastPlayedId
				: null) ||
			data.folders?.[actualFolderId]?.lastPlayedId,
		sessionIds: isActive
			? sessionIds?.length
				? sessionIds
				: cacheMatchesFolder
					? mpv_playback_cache?.sessionIds || []
					: []
			: [],
		completedIds: completedIds,
	};

	// PROACTIVE: Sync to storage so all tabs see it instantly without broadcast,
	// but never clobber active_playback_state when a different folder is running/launching.
	const shouldUpdateActiveState =
		isActive ||
		!mpv_playback_cache ||
		mpv_playback_cache.isRunning === false ||
		cacheMatchesFolder;
	if (shouldUpdateActiveState) {
		await chrome.storage.local.set({ active_playback_state: pbState });
	}

	broadcastToTabs({
		action: action,
		folderId: actualFolderId,
		// Omit playlist array to prevent payload overload. 
		// The UI will fetch from storage if needed.
		lastPlayedId: pbState.lastPlayedId,
		isFolderActive: isActive,
		isPaused: isPaused,
		needsAppend: needsAppend,
		sessionIds: pbState.sessionIds,
		completedIds: completedIds,
	});
}

/**
 * Broadcasts a lightweight playback state update to all UI components.
 */
export async function broadcastPlaybackState(folderId, statusOverride = {}) {
	await playbackManager.initPromise;
	const { mpv_playback_cache: storageCache } = await chrome.storage.local.get("mpv_playback_cache");
	const mpv_playback_cache = storageCache || playbackManager.syncCache;
	
	const targetFolderId = folderId || mpv_playback_cache?.folderId;
	if (!targetFolderId) return;

	const isActive = isFolderActive(targetFolderId);
	const cacheIsActive = !!(mpv_playback_cache && mpv_playback_cache.isRunning !== false && mpv_playback_cache.folderId?.toLowerCase() === targetFolderId?.toLowerCase());
	const isRunning = isActive || cacheIsActive;
	
	let needsAppend = false;
	if (isRunning) {
		const storageData = await storage.get();
		const folderKey = Object.keys(storageData.folders || {}).find(k => k.toLowerCase() === targetFolderId.toLowerCase());
		const folder = folderKey ? storageData.folders[folderKey] : storageData.folders[targetFolderId];
		const rawSessionIds = mpv_playback_cache?.sessionIds;
		
		if (folder && folder.playlist && rawSessionIds) {
			const sessionSet = new Set(rawSessionIds);
			needsAppend = folder.playlist.some(item => !sessionSet.has(item.id));
		}
	}

	const state = {
		folderId: targetFolderId,
		isRunning: isRunning,
		isLaunching: !!mpv_playback_cache?.isLaunching,
		isAppending: false, // Always clear optimistic UI flags when background speaks
		isPaused: mpv_playback_cache?.isPaused || false,
		isIdle: mpv_playback_cache?.isIdle || false,
		lastPlayedId: mpv_playback_cache?.last_played_id || mpv_playback_cache?.lastPlayedId,
		needsAppend: needsAppend,
		sessionIds: isRunning ? mpv_playback_cache?.sessionIds || [] : [],
		health: mpv_playback_cache?.health || "ok",
		...statusOverride
	};

	// PROACTIVE: Sync to storage so all tabs see it instantly without broadcast
	await chrome.storage.local.set({ active_playback_state: state });

	broadcastToTabs({
		action: "playback_state_changed",
		state: state
	});
}

/**
 * Broadcasts a delta update for a single playlist item.
 */
export function broadcastItemUpdate(folderId, itemId, delta) {
	broadcastToTabs({
		action: "update_playlist_item",
		folderId: folderId,
		itemId: itemId,
		delta: delta
	});
}