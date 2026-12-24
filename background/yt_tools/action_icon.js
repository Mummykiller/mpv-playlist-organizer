/**
 * Manages toolbar action icon/title synchronization for YouTube Tools
 * when dominant-on-YouTube mode is enabled.
 */

import { getYtToolsLogger, isYouTubeUrl } from "./common.js";

const actionIconConfig = {
	isStandaloneBuild: false,
	mpvActionIcons: {
		16: "images/icon16.png",
		32: "images/icon32.png",
		48: "images/icon48.png",
		128: "images/icon128.png",
	},
	ytActionIcons: {
		16: "yt-tools/icons/icon16.png",
		32: "yt-tools/icons/icon32.png",
		48: "yt-tools/icons/icon48.png",
		128: "yt-tools/icons/icon128.png",
	},
	getTitle: (isDominant) => (isDominant ? "Shinku's YouTube Tools" : "MPV Playlist Organizer"),
};

let actionIconSyncInitialized = false;
let iconSyncGeneration = 0;
const tabIconSyncQueues = new Map();
const tabIconSeq = new Map();

export function configureActionIcon(options = {}) {
	if (typeof options.isStandaloneBuild === "boolean") {
		actionIconConfig.isStandaloneBuild = options.isStandaloneBuild;
	}
	if (options.ytActionIcons && typeof options.ytActionIcons === "object") {
		actionIconConfig.ytActionIcons = options.ytActionIcons;
	}
	if (options.mpvActionIcons && typeof options.mpvActionIcons === "object") {
		actionIconConfig.mpvActionIcons = options.mpvActionIcons;
	}
	if (typeof options.getTitle === "function") {
		actionIconConfig.getTitle = options.getTitle;
	}
}

export async function getDominantIconState() {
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

export async function _performSyncTabActionIcon(tabId, url, dominantOverride = null) {
	if (actionIconConfig.isStandaloneBuild || !tabId || !chrome?.action?.setIcon) return;
	try {
		const dominantEnabled = dominantOverride === null ? await getDominantIconState() : Boolean(dominantOverride);
		const isDominant = dominantEnabled && isYouTubeUrl(url);
		await chrome.action.setIcon({
			tabId,
			path: isDominant ? actionIconConfig.ytActionIcons : actionIconConfig.mpvActionIcons,
		});
		if (chrome.action.setTitle) {
			await chrome.action.setTitle({
				tabId,
				title: actionIconConfig.getTitle(isDominant),
			});
		}
	} catch (e) {
		getYtToolsLogger().debug(`[YT Tools] syncTabActionIcon skipped for tab ${tabId}: ${e?.message}`);
	}
}

export function syncTabActionIcon(tabId, url, dominantOverride = null) {
	if (actionIconConfig.isStandaloneBuild || !tabId || !chrome?.action?.setIcon) return Promise.resolve();
	const prev = tabIconSyncQueues.get(tabId) || Promise.resolve();
	const next = prev.then(() => _performSyncTabActionIcon(tabId, url, dominantOverride));
	const settled = next.catch((e) => {
		getYtToolsLogger().debug(`[YT Tools] tab icon queue settled with error for tab ${tabId}: ${e?.message || e}`);
	});
	tabIconSyncQueues.set(tabId, settled);
	settled.then(() => {
		if (tabIconSyncQueues.get(tabId) === settled) {
			tabIconSyncQueues.delete(tabId);
		}
	});
	return next;
}

export async function syncAllTabActionIcons() {
	if (actionIconConfig.isStandaloneBuild || !chrome?.tabs?.query || !chrome?.action?.setIcon) return;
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
		getYtToolsLogger().debug(`[YT Tools] syncAllTabActionIcons skipped: ${e?.message}`);
	}
}

async function syncTabIconFromTabLookup(tabId, eventName) {
	if (!tabId) return;
	const seq = (tabIconSeq.get(tabId) || 0) + 1;
	tabIconSeq.set(tabId, seq);
	try {
		const tab = await chrome.tabs.get(tabId);
		if (tabIconSeq.get(tabId) !== seq) return;
		await syncTabActionIcon(tabId, tab?.url || tab?.pendingUrl || "");
	} catch (e) {
		getYtToolsLogger().debug(`[YT Tools] ${eventName} icon sync skipped: ${e?.message}`);
	}
}

export function initYtToolsActionIconSync() {
	if (actionIconConfig.isStandaloneBuild || actionIconSyncInitialized) return;
	actionIconSyncInitialized = true;

	if (chrome?.storage?.onChanged) {
		chrome.storage.onChanged.addListener((changes, areaName) => {
			if (areaName !== "local") return;
			if (changes.shinkuYtToolsEnabled || changes.shinkuExtensionSettings) {
				syncAllTabActionIcons().catch((e) =>
					getYtToolsLogger().debug(`[YT Tools] storage icon sync skipped: ${e?.message}`)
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
		chrome.tabs.onActivated.addListener(({ tabId }) => {
			syncTabIconFromTabLookup(tabId, "onActivated");
		});
	}

	if (chrome?.tabs?.onReplaced && chrome?.tabs?.get) {
		chrome.tabs.onReplaced.addListener((addedTabId) => {
			syncTabIconFromTabLookup(addedTabId, "onReplaced");
		});
	}

	if (chrome?.tabs?.onRemoved) {
		chrome.tabs.onRemoved.addListener((tabId) => {
			tabIconSeq.delete(tabId);
		});
	}

	syncAllTabActionIcons().catch((e) =>
		getYtToolsLogger().debug(`[YT Tools] initial icon sync skipped: ${e?.message}`)
	);
}
