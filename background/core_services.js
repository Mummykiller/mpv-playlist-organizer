// background/core_services.js

import { nativeLink } from "../utils/nativeLink.js";
import { broadcastLog } from "./messaging.js";

/**
 * core_services.js
 * High-level orchestration services that might depend on both storage and native connection.
 */

const SYNC_STATE_KEY = "mpv_pending_sync_state";
const SYNC_ALARM_NAME = "sync-to-native-host";

let syncQueue = Promise.resolve();
let syncGenCounter = 0;
const pendingSyncFolders = new Map(); // folderId -> generation
let pendingFullSyncGen = 0;

const getSyncStorage = () => {
	if (typeof chrome !== "undefined" && chrome?.storage?.local) {
		return chrome.storage.local;
	}
	return null;
};

const persistPendingSyncState = async () => {
	const store = getSyncStorage();
	if (!store) return;
	try {
		if (pendingFullSyncGen === 0 && pendingSyncFolders.size === 0) {
			await store.remove(SYNC_STATE_KEY);
		} else {
			await store.set({
				[SYNC_STATE_KEY]: {
					pendingFullSync: pendingFullSyncGen > 0,
					pendingSyncFolders: Array.from(pendingSyncFolders.keys()),
				},
			});
		}
	} catch (e) {
		console.error(`[CoreSync] Failed to persist pending sync state: ${e.message}`);
	}
};

const syncInitPromise = (async () => {
	const store = getSyncStorage();
	if (!store) return;
	try {
		const res = await store.get(SYNC_STATE_KEY);
		const saved = res?.[SYNC_STATE_KEY];
		if (saved && typeof saved === "object") {
			if (saved.pendingFullSync && pendingFullSyncGen === 0) {
				pendingFullSyncGen = ++syncGenCounter;
			}
			if (Array.isArray(saved.pendingSyncFolders)) {
				for (const id of saved.pendingSyncFolders) {
					if (id && !pendingSyncFolders.has(id)) {
						pendingSyncFolders.set(id, ++syncGenCounter);
					}
				}
			}
		}
	} catch (e) {
		console.error(`[CoreSync] Failed to restore pending sync state: ${e.message}`);
	}
})();

const _syncToNativeHostFile = async (folderId = null) => {
	await syncInitPromise;
	syncQueue = syncQueue.then(async () => {
		const startFullGen = pendingFullSyncGen;
		const startFolderGens =
			folderId === null
				? new Map(pendingSyncFolders)
				: new Map(
						pendingSyncFolders.has(folderId)
							? [[folderId, pendingSyncFolders.get(folderId)]]
							: [],
					);

		try {
			const res = await nativeLink.syncToFile(folderId);
			if (res && res.success === false) {
				throw new Error(res.error || "Sync failed");
			}
			if (folderId === null) {
				if (pendingFullSyncGen <= startFullGen) {
					pendingFullSyncGen = 0;
				}
				for (const [fid, gen] of startFolderGens.entries()) {
					if (pendingSyncFolders.has(fid) && pendingSyncFolders.get(fid) <= gen) {
						pendingSyncFolders.delete(fid);
					}
				}
			} else {
				const gen = startFolderGens.get(folderId);
				if (
					gen !== undefined &&
					pendingSyncFolders.has(folderId) &&
					pendingSyncFolders.get(folderId) <= gen
				) {
					pendingSyncFolders.delete(folderId);
				}
			}
			await persistPendingSyncState();
		} catch (e) {
			if (folderId === null) {
				if (pendingFullSyncGen === 0) {
					pendingFullSyncGen = ++syncGenCounter;
				}
			} else if (!pendingSyncFolders.has(folderId)) {
				pendingSyncFolders.set(folderId, ++syncGenCounter);
			}
			await persistPendingSyncState();
			if (typeof chrome !== "undefined" && chrome?.alarms?.create) {
				chrome.alarms.create(SYNC_ALARM_NAME, { delayInMinutes: 1 });
			}
			console.error(`[CoreSync] ${e.message}`);
			broadcastLog({
				text: `[Background]: Sync failed: ${e.message}`,
				type: "error",
			});
		}
	});
	return syncQueue;
};

export const debouncedSyncToNativeHostFile = (
	folderId = null,
	immediate = false,
) => {
	if (immediate) {
		return _syncToNativeHostFile(folderId).then(() => {
			if (
				pendingFullSyncGen === 0 &&
				pendingSyncFolders.size === 0 &&
				typeof chrome !== "undefined" &&
				chrome?.alarms?.clear
			) {
				chrome.alarms.clear(SYNC_ALARM_NAME);
			}
		});
	}
	const gen = ++syncGenCounter;
	if (folderId === null) {
		pendingFullSyncGen = gen;
	} else {
		pendingSyncFolders.set(folderId, gen);
	}
	syncInitPromise.then(() => persistPendingSyncState());
	if (typeof chrome !== "undefined" && chrome?.alarms?.create) {
		chrome.alarms.create(SYNC_ALARM_NAME, { delayInMinutes: 1 });
	}
};

/**
 * Flushes any pending debounced syncs (either full or per-folder) and clears pending state.
 */
export const flushPendingSync = async () => {
	await syncInitPromise;
	if (pendingFullSyncGen > 0) {
		return _syncToNativeHostFile(null);
	}
	if (pendingSyncFolders.size === 0) {
		return;
	}
	const foldersToSync = Array.from(pendingSyncFolders.keys());
	return Promise.all(foldersToSync.map((id) => _syncToNativeHostFile(id)));
};
