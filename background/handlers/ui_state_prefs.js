// background/handlers/ui_state_prefs.js

import { DOMAIN_SPECIFIC_KEYS } from "../../utils/commUtils.module.js";
import { nativeLink } from "../../utils/nativeLink.js";
import { storage } from "../storage_instance.js";

// Cache for native host info to speed up UI preference retrieval
const _nativeInfoCache = {
	decoder: null,
	ffmpegPath: null,
	nodePath: null,
	enableUrlAnalysis: undefined,
	browserForUrlAnalysis: undefined,
	enableYoutubeAnalysis: undefined,
	userAgentString: undefined,
	timestamp: 0,
};
const CACHE_TTL_MS = 600000; // 10 minutes
export const NATIVE_HYDRATED_KEYS = [
	"enableUrlAnalysis",
	"browserForUrlAnalysis",
	"enableYoutubeAnalysis",
	"userAgentString",
];
const NATIVE_HYDRATED_STORAGE_KEY = "mpv_native_prefs_hydrated";
let _nativePrefsHydrated = false;

export const FORBIDDEN_DOMAIN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const CONTENT_SCRIPT_ALLOWED_GLOBAL_PREFS = new Set([
	"logVisible",
	"anilistPanelVisible",
]);
export const GLOBAL_DEFAULTABLE_DOMAIN_KEYS = new Set([
	"mode",
	"showMinimizedStub",
	"lockAnilistPanel",
	"forcePanelAttached",
	"anilistAttachOnOpen",
	"oneClickAdd",
	"enableAnilistIntegration",
]);

// Settings that are strictly UI-side and should not be synced to the native host
export const UI_ONLY_KEYS = [
	...DOMAIN_SPECIFIC_KEYS,
	"logVisible",
	"launchGeometry",
	"customGeometryWidth",
	"customGeometryHeight",
	"customMpvFlags",
	"forceTerminal",
	"showPlayNewButton",
	"duplicateUrlBehavior",
	"syncGlobalRemovals",
	"syncGlobalRemovalsLive",
	"autoAppendOnAdd",
	"autoAddInactivityTimeout",
	"autoAddAutoOff",
	"confirmRemoveFolder",
	"confirmClearPlaylist",
	"confirmCloseMpv",
	"confirmPlayNew",
	"confirmFolderSwitch",
	"clearOnCompletion",
	"clearOnItemFinish",
	"clearScope",
	"enableDblclickCopy",
	"anilistImageHeight",
	"popupWidth",
	"showWatchedStatusGui",
	"restrictedDomains",
	"kbAddPlaylist",
	"kbPlayPlaylist",
	"kbToggleController",
	"kbSwitchPlaylist",
	"kbOpenPopup",
	"dependencyStatus",
	"streamScannerTimeout",
	"autofocusNewFolder",
	"showCopyTitleButton",
	"disableAnilistCache",
	"ytdlpUpdateBehavior",
	"popupWidthLocked",
	"scraperFilterWords",
];

export function getSafeDomainPrefs(domains, domain) {
	if (
		!domain ||
		FORBIDDEN_DOMAIN_KEYS.has(domain) ||
		!domains ||
		typeof domains !== "object" ||
		!Object.hasOwn(domains, domain)
	) {
		return {};
	}
	const entry = domains[domain];
	return entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {};
}

export function setSafeDomainPrefs(uiPreferences, domain, nextPrefs) {
	if (!domain || FORBIDDEN_DOMAIN_KEYS.has(domain)) return;
	if (!uiPreferences.domains || typeof uiPreferences.domains !== "object") {
		uiPreferences.domains = {};
	}
	Object.defineProperty(uiPreferences.domains, domain, {
		value: nextPrefs,
		writable: true,
		enumerable: true,
		configurable: true,
	});
}

export function extractHttpHostname(url) {
	if (typeof url !== "string" || (!url.startsWith("http:") && !url.startsWith("https:"))) {
		return null;
	}
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		const hostname = parsed.hostname;
		if (!hostname || FORBIDDEN_DOMAIN_KEYS.has(hostname.toLowerCase())) return null;
		return hostname;
	} catch (e) {
		console.debug("[UiState] Invalid URL:", url, e);
		return null;
	}
}

export async function resolveTabDomain(request, sender) {
	const fromOrigin = extractHttpHostname(sender?.origin);
	if (fromOrigin) return fromOrigin;

	const fromTab = extractHttpHostname(sender?.tab?.url);
	if (fromTab) return fromTab;

	const fromSender = extractHttpHostname(sender?.url);
	if (fromSender) return fromSender;

	// Never let content scripts spoof another tab's domain via untrusted request.tabId
	if (sender?.tab) return null;

	if (request?.tabId) {
		try {
			const tab = await chrome.tabs.get(request.tabId);
			const fromTabId = extractHttpHostname(tab?.url);
			if (fromTabId) return fromTabId;
		} catch (e) {
			console.debug("[UiState] Failed to get tab URL for tabId:", request.tabId, e);
		}
	}

	return null;
}

export async function isNativePrefsHydrated() {
	if (_nativePrefsHydrated) return true;
	if (typeof chrome !== "undefined" && chrome?.storage?.local?.get) {
		try {
			const res = await chrome.storage.local.get(NATIVE_HYDRATED_STORAGE_KEY);
			if (res?.[NATIVE_HYDRATED_STORAGE_KEY]) {
				_nativePrefsHydrated = true;
				return true;
			}
		} catch (e) {
			console.debug("[UiState] Failed to read hydration flag:", e?.message || e);
		}
	}
	return false;
}

export async function markNativePrefsHydrated() {
	_nativePrefsHydrated = true;
	if (typeof chrome !== "undefined" && chrome?.storage?.local?.set) {
		await chrome.storage.local.set({ [NATIVE_HYDRATED_STORAGE_KEY]: true }).catch(() => {});
	}
}

export function resetNativeInfoCache(includeHydrated = true) {
	_nativeInfoCache.decoder = null;
	_nativeInfoCache.ffmpegPath = null;
	_nativeInfoCache.nodePath = null;
	if (includeHydrated) {
		for (const key of NATIVE_HYDRATED_KEYS) {
			_nativeInfoCache[key] = undefined;
		}
	}
	_nativeInfoCache.timestamp = 0;
}

export async function mergeNativePrefsIntoGlobal(globalPrefs) {
	const hydrated = await isNativePrefsHydrated();
	const now = Date.now();
	if (_nativeInfoCache.timestamp && now - _nativeInfoCache.timestamp < CACHE_TTL_MS) {
		if (_nativeInfoCache.decoder) globalPrefs.mpvDecoder = _nativeInfoCache.decoder;
		if (_nativeInfoCache.ffmpegPath && !globalPrefs.ffmpegPath) globalPrefs.ffmpegPath = _nativeInfoCache.ffmpegPath;
		if (_nativeInfoCache.nodePath && !globalPrefs.nodePath) globalPrefs.nodePath = _nativeInfoCache.nodePath;
		if (!hydrated) {
			for (const key of NATIVE_HYDRATED_KEYS) {
				if (_nativeInfoCache[key] !== undefined) {
					globalPrefs[key] = _nativeInfoCache[key];
				}
			}
		}
		return;
	}

	try {
		const nativeSettings = await nativeLink.getUiPreferences();
		if (nativeSettings?.success && nativeSettings.preferences) {
			const np = nativeSettings.preferences;
			if (np.mpvDecoder) {
				globalPrefs.mpvDecoder = np.mpvDecoder;
				_nativeInfoCache.decoder = np.mpvDecoder;
			}
			if (np.ffmpegPath) {
				if (!globalPrefs.ffmpegPath) globalPrefs.ffmpegPath = np.ffmpegPath;
				_nativeInfoCache.ffmpegPath = np.ffmpegPath;
			}
			if (np.nodePath) {
				if (!globalPrefs.nodePath) globalPrefs.nodePath = np.nodePath;
				_nativeInfoCache.nodePath = np.nodePath;
			}
			for (const key of NATIVE_HYDRATED_KEYS) {
				if (Object.hasOwn(np, key) && np[key] !== undefined) {
					_nativeInfoCache[key] = np[key];
					if (!hydrated) {
						globalPrefs[key] = np[key];
					}
				}
			}
			_nativeInfoCache.timestamp = now;
		}
	} catch (e) {
		console.warn("Could not sync native settings:", e);
	}
}

export async function syncGlobalPrefsToNativeHost(data, updatedGlobalPrefs) {
	const syncPrefs = {};
	const globalPrefs = { ...(data.settings.uiPreferences.global || {}) };

	// Hydrate installer-configured keys from native host before first push
	// so cold JS defaults never clobber config.json values.
	let hydratedOk = await isNativePrefsHydrated();
	if (!hydratedOk) {
		const nativeSettings = await nativeLink.getUiPreferences().catch(() => null);
		if (nativeSettings?.success && nativeSettings.preferences) {
			const np = nativeSettings.preferences;
			const hydratedUpdates = {};
			for (const key of NATIVE_HYDRATED_KEYS) {
				if (
					!Object.hasOwn(updatedGlobalPrefs, key) &&
					Object.hasOwn(np, key) &&
					np[key] !== undefined
				) {
					globalPrefs[key] = np[key];
					hydratedUpdates[key] = np[key];
				}
			}
			if (Object.keys(hydratedUpdates).length > 0) {
				const runLocked = (fn) =>
					typeof storage.withLock === "function" ? storage.withLock(fn) : fn();
				await runLocked(async () => {
					const freshData = await storage.get();
					freshData.settings.uiPreferences.global = {
						...freshData.settings.uiPreferences.global,
						...hydratedUpdates,
					};
					await storage.set(freshData);
				});
			}
			await markNativePrefsHydrated();
			hydratedOk = true;
		}
	}

	// Sync all global keys that are not UI-exclusive. If initial native hydration failed,
	// omit unedited NATIVE_HYDRATED_KEYS so cold defaults cannot overwrite config.json.
	for (const key in globalPrefs) {
		if (!Object.hasOwn(globalPrefs, key) || UI_ONLY_KEYS.includes(key)) {
			continue;
		}
		if (!hydratedOk && NATIVE_HYDRATED_KEYS.includes(key) && !Object.hasOwn(updatedGlobalPrefs, key)) {
			continue;
		}
		syncPrefs[key] = globalPrefs[key];
	}

	if (Object.keys(syncPrefs).length > 0) await nativeLink.setUiPreferences(syncPrefs);
}
