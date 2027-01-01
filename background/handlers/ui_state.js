// background/handlers/ui_state.js

import {
	isYouTubeUrl,
	normalizeYouTubeUrl,
	DOMAIN_SPECIFIC_KEYS,
} from "../../utils/commUtils.module.js";
import { updateContextMenus } from "../../utils/contextMenu.js";
import { nativeLink } from "../../utils/nativeLink.js";
import { createHandler } from "../handler_factory.js";
import { broadcastLog, broadcastToTabs } from "../messaging.js";
import { storage } from "../storage_instance.js";
import { broadcastPlaylistState, getVisualPlaybackState } from "../ui_broadcaster.js";
import { playbackManager } from "../playback_manager.js";
import * as m3u8_scanner_handlers from "./m3u8_scanner.js";
import * as playback_handlers from "./playback.js";
import {
	CONTENT_SCRIPT_ALLOWED_GLOBAL_PREFS,
	FORBIDDEN_DOMAIN_KEYS,
	GLOBAL_DEFAULTABLE_DOMAIN_KEYS,
	UI_ONLY_KEYS,
	extractHttpHostname,
	getSafeDomainPrefs,
	mergeNativePrefsIntoGlobal,
	resetNativeInfoCache,
	resolveTabDomain,
	setSafeDomainPrefs,
	syncGlobalPrefsToNativeHost,
} from "./ui_state_prefs.js";

export { UI_ONLY_KEYS };

// Helper to get current popup port (assigned by background.js)
let popupPort = null;
export function setPopupPort(port) {
	popupPort = port;
}
export function getPopupPort() {
	return popupPort;
}

export async function handleContentScriptInit(request, sender) {
	const tabId = sender.tab?.id;
	const origin = sender.origin;

	if (tabId && origin && sender.tab) {
		const data = await storage.get();
		const globalPrefs = data.settings.uiPreferences.global;

		const domain = extractHttpHostname(origin);

		// Defensive check for domains object
		const domains = data.settings.uiPreferences.domains || {};
		const domainPrefs = getSafeDomainPrefs(domains, domain);

		let isMinimized;
		if (typeof domainPrefs.minimized === "boolean") {
			isMinimized = domainPrefs.minimized;
		} else {
			isMinimized = globalPrefs.mode === "minimized";
		}

		const mpvStatus = await playback_handlers.handleIsMpvRunning().catch(() => ({ isRunning: false }));
		const currentMpvFolderId = (mpvStatus?.success && mpvStatus.isRunning && mpvStatus.folderId) ? mpvStatus.folderId : null;
		
		const rawFolderId = currentMpvFolderId || data.settings.lastUsedFolderId || Object.keys(data.folders)[0];
		const folderId =
			(rawFolderId &&
				Object.keys(data.folders || {}).find(
					(id) => id.toLowerCase() === rawFolderId.toLowerCase(),
				)) ||
			rawFolderId;
		const isFolderActive = !!(
			currentMpvFolderId &&
			folderId &&
			currentMpvFolderId.toLowerCase() === folderId.toLowerCase()
		);
		const folder = data.folders[folderId];
		
		let lastPlayedId = folder?.lastPlayedId;
		let isPaused = false;
		let needsAppend = false;

		if (isFolderActive) {
			const { isActive, isPaused: vPaused, needsAppend: vNeedsAppend, lastPlayedId: vLastPlayedId } = 
				await getVisualPlaybackState(folderId, folder?.playlist);
			
			if (isActive) {
				lastPlayedId = vLastPlayedId || lastPlayedId;
				isPaused = vPaused;
				needsAppend = vNeedsAppend;
			}
		}

		const detectedUrl = await m3u8_scanner_handlers.handleGetDetectedUrlForTab(tabId);

		await chrome.tabs.sendMessage(tabId, {
			action: "init_ui_state",
			tabId: tabId,
			shouldBeMinimized: isMinimized,
			folderId: folderId,
			lastPlayedId: lastPlayedId,
			isFolderActive: isFolderActive,
			isPaused: isPaused,
			needsAppend: needsAppend,
			playlist: folder?.playlist || [],
			detectedUrl: detectedUrl,
		}).catch(() => {});

		// STICKY PROMPT: If there's a pending clear for THIS folder, re-trigger it
		await playbackManager.initPromise;
		const session = playbackManager.findSessionByFolderId(folderId);
		if (session && session.pendingClear) {
			const { playedIds, sessionIds, scope, titles, isQuitting } = session.pendingClear;
			chrome.tabs.sendMessage(tabId, {
				action: "show_clear_confirmation",
				folderId: folderId,
				playedIds,
				sessionIds,
				scope,
				count: (playedIds || []).length,
				titles,
				isQuitting
			}).catch(() => {});
		}
	}
}

export const handleGetUiStateForTab = createHandler(async ({ request, sender }) => {
	const tabId = sender?.tab?.id ?? request.tabId;
	const tab = await chrome.tabs.get(tabId);
	const data = await storage.get();
	const globalPrefs = data.settings.uiPreferences.global;

	const domain = extractHttpHostname(tab?.url);

	const domains = data.settings.uiPreferences.domains || {};
	const domainPrefsRaw = getSafeDomainPrefs(domains, domain);
	
	const domainPrefs = {};
	DOMAIN_SPECIFIC_KEYS.forEach(key => {
		if (Object.hasOwn(domainPrefsRaw, key) && domainPrefsRaw[key] !== undefined) {
			domainPrefs[key] = domainPrefsRaw[key];
		}
	});

	const finalPrefs = { ...globalPrefs, ...domainPrefs };

	return {
		success: true,
		state: {
			minimized: finalPrefs.minimized ?? finalPrefs.mode === "minimized",
			preferences: finalPrefs,
			detectedUrl: await m3u8_scanner_handlers.handleGetDetectedUrlForTab(tabId),
		},
	};
}, {
	manualPersistence: true,
});

export async function handleReportPageUrl(request, sender) {
	const tabId = sender.tab?.id;
	if (!tabId || !request.url) return;

	let urlToReport = request.url;

	if (isYouTubeUrl(urlToReport)) {
		let isTargetYouTubePage = false;
		try {
			const parsed = new URL(urlToReport);
			const host = parsed.hostname.toLowerCase();
			const path = parsed.pathname;
			isTargetYouTubePage =
				host === "youtu.be" ||
				path === "/watch" ||
				path.startsWith("/shorts/") ||
				path.startsWith("/live/") ||
				path.replace(/\/+$/, "") === "/playlist";
		} catch (e) {
			console.debug("[UiState] Invalid YouTube URL in report_page_url:", urlToReport, e);
		}

		if (isTargetYouTubePage) {
			urlToReport = normalizeYouTubeUrl(urlToReport);
			const currentState = await m3u8_scanner_handlers.handleGetDetectedUrlForTab(tabId);

			if (currentState !== urlToReport && (!currentState || isYouTubeUrl(currentState))) {
				m3u8_scanner_handlers.handleUpdateDetectedUrlForTab(tabId, urlToReport);
				broadcastToTabs({
					action: "detected_url_changed",
					tabId: tabId,
					url: urlToReport,
				});
			}
		}
	}
}

export const handleSetLastFolderId = createHandler(async ({ request, data }) => {
	const { folderId } = request;
	if (!folderId) return { success: false, error: "No folderId provided." };

	data.settings.lastUsedFolderId = folderId;
	return { success: true };
}, {
	onSuccess: async (result, { folderId }) => {
		await broadcastPlaylistState(folderId, null, "last_folder_changed");
		await updateContextMenus(storage);
	}
});

export const handleSwitchPlaylist = createHandler(async () => {
	const nextFolderId = await storage.withLock(async () => {
		const data = await storage.get();
		const folderOrder = data.folderOrder || Object.keys(data.folders);
		if (folderOrder.length <= 1) return null;

		const currentFolderId = data.settings.lastUsedFolderId || folderOrder[0];
		const currentIndex = folderOrder.indexOf(currentFolderId);
		const candidate = folderOrder[(currentIndex + 1) % folderOrder.length];
		if (!candidate || candidate === currentFolderId) return null;

		data.settings.lastUsedFolderId = candidate;
		await storage.set(data);
		return candidate;
	});

	if (!nextFolderId) return { success: true };
	return { success: true, folderId: nextFolderId };
}, {
	manualPersistence: true,
	onSuccess: async (result) => {
		if (!result.folderId) return;
		await broadcastPlaylistState(result.folderId, null, "last_folder_changed");
		updateContextMenus(storage).catch((e) => console.error("Failed to update context menus:", e));
	}
});

export const handleGetUiPreferences = createHandler(async ({ request, data, sender }) => {
	const globalPrefs = { ...data.settings.uiPreferences.global };
	await mergeNativePrefsIntoGlobal(globalPrefs);

	const domain = await resolveTabDomain(request, sender);

	if (domain) {
		const domains = data.settings.uiPreferences.domains || {};
		const domainPrefsRaw = getSafeDomainPrefs(domains, domain);
		
		// Only merge allowed domain-specific overrides
		const domainPrefs = {};
		DOMAIN_SPECIFIC_KEYS.forEach(key => {
			if (Object.hasOwn(domainPrefsRaw, key) && domainPrefsRaw[key] !== undefined) {
				domainPrefs[key] = domainPrefsRaw[key];
			}
		});

		return { success: true, preferences: { ...globalPrefs, ...domainPrefs } };
	}
	return { success: true, preferences: globalPrefs };
}, {
	manualPersistence: true,
});

export const handleSetUiPreferences = createHandler(async ({ request, data, sender }) => {
	const rawPreferences = request.preferences && typeof request.preferences === "object" && !Array.isArray(request.preferences)
		? request.preferences
		: {};
	const isContentScript = Boolean(sender?.tab);
	const domain = await resolveTabDomain(request, sender);

	const domainPrefs = {};
	const globalPrefs = {};
	const acceptedPreferences = {};

	// Categorize preferences based on whether they are domain-specific or global,
	// enforcing content-script privilege boundaries.
	for (const [key, value] of Object.entries(rawPreferences)) {
		if (FORBIDDEN_DOMAIN_KEYS.has(key)) continue;

		if (DOMAIN_SPECIFIC_KEYS.includes(key)) {
			if (domain) {
				domainPrefs[key] = value;
				acceptedPreferences[key] = value;
			} else if (!isContentScript && GLOBAL_DEFAULTABLE_DOMAIN_KEYS.has(key)) {
				// Global defaults saved from popup settings (no domain context)
				globalPrefs[key] = value;
				acceptedPreferences[key] = value;
			}
			// Never let other domain-specific keys spill into globalPrefs
		} else {
			if (isContentScript && !CONTENT_SCRIPT_ALLOWED_GLOBAL_PREFS.has(key)) {
				continue;
			}
			globalPrefs[key] = value;
			acceptedPreferences[key] = value;
		}
	}

	// Update Global Preferences
	if (Object.keys(globalPrefs).length > 0) {
		data.settings.uiPreferences.global = { 
			...data.settings.uiPreferences.global, 
			...globalPrefs 
		};
		resetNativeInfoCache(true);
	}

	// Update Domain Preferences
	if (domain && Object.keys(domainPrefs).length > 0) {
		const existingDomainPrefs = getSafeDomainPrefs(data.settings.uiPreferences.domains, domain);
		setSafeDomainPrefs(data.settings.uiPreferences, domain, {
			...existingDomainPrefs,
			...domainPrefs,
		});
	}

	return { success: true, domain, newPreferences: acceptedPreferences, globalPrefs, domainPrefs };
}, {
	onSuccess: async (result, { data }) => {
		if (Object.keys(result.newPreferences || {}).length > 0) {
			broadcastToTabs({
				action: "preferences_changed",
				preferences: result.newPreferences,
				domain: result.domain,
			});
		}
		if (Object.keys(result.globalPrefs || {}).length > 0) {
			try {
				await syncGlobalPrefsToNativeHost(data, result.globalPrefs);
			} catch (e) {
				console.warn("Failed to sync preferences to native host:", e);
			}

			updateContextMenus(storage).catch((e) =>
				console.error("Failed to update context menus:", e),
			);
		}
	}
});

export const handleGetDefaultAutomaticFlags = createHandler(async () => {
	try {
		const response = await nativeLink.getDefaultAutomaticFlags();
		if (response.success && response.flags) return { success: true, flags: response.flags };
	} catch (e) {
		broadcastLog({ text: `[Background]: Failed to fetch default flags: ${e.message}`, type: "error" });
	}

	const defaultData = storage._getDefaultData();
	return { success: true, flags: defaultData.settings.uiPreferences.global.automaticMpvFlags };
}, {
	manualPersistence: true,
});

export const handleSetMinimizedState = createHandler(async ({ request, data, sender }) => {
	const { minimized } = request;
	const tabId = sender?.tab?.id ?? request.tabId;
	let domain = null;
	
	// PERSISTENCE: If we have a tabId, update the domain preference
	if (tabId) {
		try {
			const tab = await chrome.tabs.get(tabId);
			domain = extractHttpHostname(tab?.url);
			if (domain) {
				const existingDomainPrefs = getSafeDomainPrefs(data.settings.uiPreferences.domains, domain);
				setSafeDomainPrefs(data.settings.uiPreferences, domain, {
					...existingDomainPrefs,
					minimized,
				});
				console.log(`[Background]: Persisted minimized=${minimized} for domain: ${domain}`);
			}
		} catch (e) {
			console.warn("[Background]: Failed to persist minimized state for domain:", e);
		}
	}

	// Broadcast to tabs. If it was a domain-specific action (via tabId), specify the domain
	// so that other domains don't mirror the change.
	broadcastToTabs({
		action: "set_minimized_state",
		minimized,
		domain: domain,
	});
	
	return { success: true };
});

export function handleHeartbeat() {
	return { success: true };
}

export function handleForceReloadSettings() {
	broadcastToTabs({ action: "preferences_changed", preferences: {} });
	return { success: true };
}

export const handleForceRefreshDependencies = createHandler(async () => {
	resetNativeInfoCache(false);
	const response = await nativeLink.call("check_dependencies", { forceRefresh: true });

	if (response.success) {
		const dependencyStatus = {
			mpv: response.mpv, ytdlp: response.ytdlp, ffmpeg: response.ffmpeg, node: response.node,
		};
		await storage.withLock(async () => {
			const freshData = await storage.get();
			freshData.settings.uiPreferences.global.dependencyStatus = dependencyStatus;
			await storage.set(freshData);
		});
		broadcastToTabs({
			action: "preferences_changed",
			preferences: { dependencyStatus },
		});
		broadcastLog({ text: "[Background]: Dependency status refreshed successfully.", type: "info" });
	}
	return response;
}, {
	manualPersistence: true,
});

export async function handleOpenPopup(request, sender) {
	if (popupPort) {
		try { 
			popupPort.postMessage({ action: "close_popup" }); 
		} catch (e) {
			console.debug("[UiState] Failed to post close_popup message:", e);
		}
		return { success: true };
	}

	if (chrome.action && chrome.action.openPopup) {
		chrome.action.openPopup({ windowId: sender?.tab?.windowId }).catch(() => {});
		return { success: true };
	}
	return { success: false, error: "openPopup not supported." };
}
