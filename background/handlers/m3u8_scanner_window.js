// background/handlers/m3u8_scanner_window.js

import { broadcastLog } from "../messaging.js";

const ACTIVE_SCANNER_WINDOWS_KEY = "m3u8_active_scanner_windows";
export const SCANNER_CLEANUP_ALARM_PREFIX = "scanner-window-cleanup-";

export const getSessionStorage = () => {
	if (typeof chrome !== "undefined" && chrome?.storage?.session) {
		return chrome.storage.session;
	}
	return chrome?.storage?.local || null;
};

export async function registerActiveScannerWindow(windowId, tabId, timeoutInSeconds) {
	if (!windowId || !tabId) return;
	const store = getSessionStorage();
	const expiresAt = Date.now() + Math.max((timeoutInSeconds || 60) + 15, 30) * 1000;
	if (store) {
		try {
			const res = await store.get(ACTIVE_SCANNER_WINDOWS_KEY);
			const active =
				res?.[ACTIVE_SCANNER_WINDOWS_KEY] && typeof res[ACTIVE_SCANNER_WINDOWS_KEY] === "object"
					? { ...res[ACTIVE_SCANNER_WINDOWS_KEY] }
					: {};
			active[String(tabId)] = { windowId, tabId, expiresAt };
			await store.set({ [ACTIVE_SCANNER_WINDOWS_KEY]: active });
		} catch (e) {
			console.debug("[Scanner] Failed to persist active scanner window:", e?.message || e);
		}
	}
	if (typeof chrome !== "undefined" && chrome?.alarms?.create) {
		try {
			chrome.alarms.create(`${SCANNER_CLEANUP_ALARM_PREFIX}${tabId}`, { when: expiresAt });
		} catch (e) {
			console.debug("[Scanner] Failed to create scanner cleanup alarm:", e?.message || e);
		}
	}
}

export async function unregisterActiveScannerWindow(tabId) {
	if (!tabId) return;
	const store = getSessionStorage();
	if (store) {
		try {
			const res = await store.get(ACTIVE_SCANNER_WINDOWS_KEY);
			const active = res?.[ACTIVE_SCANNER_WINDOWS_KEY];
			if (active && typeof active === "object" && Object.hasOwn(active, String(tabId))) {
				const next = { ...active };
				delete next[String(tabId)];
				await store.set({ [ACTIVE_SCANNER_WINDOWS_KEY]: next });
			}
		} catch (e) {
			console.debug("[Scanner] Failed to clear active scanner window:", e?.message || e);
		}
	}
	if (typeof chrome !== "undefined" && chrome?.alarms?.clear) {
		try {
			chrome.alarms.clear(`${SCANNER_CLEANUP_ALARM_PREFIX}${tabId}`);
		} catch (e) {
			console.debug("[Scanner] Failed to clear scanner cleanup alarm:", e?.message || e);
		}
	}
}

export async function handleScannerCleanupAlarm(alarmName) {
	if (typeof alarmName !== "string" || !alarmName.startsWith(SCANNER_CLEANUP_ALARM_PREFIX)) {
		return;
	}
	const tabIdKey = alarmName.slice(SCANNER_CLEANUP_ALARM_PREFIX.length);
	const store = getSessionStorage();
	if (!store) return;
	try {
		const res = await store.get(ACTIVE_SCANNER_WINDOWS_KEY);
		const active = res?.[ACTIVE_SCANNER_WINDOWS_KEY];
		const entry = active && typeof active === "object" ? active[tabIdKey] : null;
		if (entry?.windowId && chrome?.windows?.remove) {
			await chrome.windows.remove(entry.windowId).catch(() => {});
		}
		if (active && typeof active === "object" && Object.hasOwn(active, tabIdKey)) {
			const next = { ...active };
			delete next[tabIdKey];
			await store.set({ [ACTIVE_SCANNER_WINDOWS_KEY]: next });
		}
	} catch (e) {
		console.debug("[Scanner] Cleanup alarm handler failed:", e?.message || e);
	}
}

export async function cleanupOrphanedScannerWindows(store, hasLiveWaiter) {
	const now = Date.now();
	const closedWindowIds = new Set();

	// 1. Close expired or orphaned scanner windows tracked in session storage
	if (store) {
		try {
			const res = await store.get(ACTIVE_SCANNER_WINDOWS_KEY);
			const active = res?.[ACTIVE_SCANNER_WINDOWS_KEY];
			if (active && typeof active === "object") {
				const remaining = {};
				let changed = false;
				for (const [tabKey, entry] of Object.entries(active)) {
					if (!entry || typeof entry !== "object") {
						changed = true;
						continue;
					}
					const live = Boolean(hasLiveWaiter(entry.tabId));
					const isExpired = typeof entry.expiresAt === "number" && now >= entry.expiresAt;
					if (!live || isExpired) {
						if (entry.windowId && chrome?.windows?.remove) {
							chrome.windows.remove(entry.windowId).catch(() => {});
							closedWindowIds.add(entry.windowId);
						}
						if (chrome?.alarms?.clear) {
							chrome.alarms.clear(`${SCANNER_CLEANUP_ALARM_PREFIX}${tabKey}`);
						}
						changed = true;
					} else {
						remaining[tabKey] = entry;
					}
				}
				if (changed) {
					await store.set({ [ACTIVE_SCANNER_WINDOWS_KEY]: remaining });
				}
			}
		} catch (e) {
			console.debug("[Scanner] Failed to clean tracked scanner windows:", e?.message || e);
		}
	}

	// 2. Sweep any remaining orphaned ?mpv_playlist_scanner=true popup windows
	if (typeof chrome !== "undefined" && chrome?.windows?.getAll && chrome?.windows?.remove) {
		try {
			const windows = await chrome.windows.getAll({ populate: true, windowTypes: ["popup"] });
			if (Array.isArray(windows)) {
				for (const win of windows) {
					if (!win?.id || closedWindowIds.has(win.id) || !Array.isArray(win.tabs)) continue;
					const hasOrphanScannerTab = win.tabs.some(
						(t) =>
							typeof t?.url === "string" &&
							t.url.includes("mpv_playlist_scanner=true") &&
							!hasLiveWaiter(t.id),
					);
					if (hasOrphanScannerTab) {
						chrome.windows.remove(win.id).catch(() => {});
					}
				}
			}
		} catch (e) {
			console.debug("[Scanner] Failed to sweep orphaned scanner popups:", e?.message || e);
		}
	}
}

/**
 * Creates a new popup window for the user to interact with to trigger stream detection.
 * @param {string} url The URL to open in the new window.
 * @returns {Promise<chrome.tabs.Tab>} A promise that resolves with the tab object of the new window.
 */
export async function createScannerWindow(url) {
	let finalUrl = url;
	try {
		const scannerUrl = new URL(url);
		scannerUrl.searchParams.set("mpv_playlist_scanner", "true");
		finalUrl = scannerUrl.toString();
	} catch {
		console.warn(`Could not parse URL to add scanner parameter: ${url}`);
	}

	const newWindow = await chrome.windows.create({
		url: finalUrl,
		type: "popup",
		width: 1024,
		height: 768,
	});

	if (!newWindow?.tabs?.length) {
		throw new Error("Failed to create scanner window.");
	}

	broadcastLog({
		text: `[Scanner]: A scanner window has been opened. Please manually start the video in that window to capture the stream.`,
		type: "info",
	});

	return newWindow.tabs[0];
}

/**
 * Switches focus back to the user's original tab and window after scanning is complete.
 * @param {chrome.tabs.Tab} originalTab The tab object to return focus to.
 */
export async function focusOriginalTab(originalTab) {
	if (!originalTab) return;
	try {
		if (originalTab.windowId) {
			// Verify window still exists
			const win = await new Promise((resolve) => {
				chrome.windows.get(originalTab.windowId, (win) => {
					if (chrome.runtime.lastError) resolve(null);
					else resolve(win);
				});
			});
			if (win) {
				await chrome.windows
					.update(originalTab.windowId, { focused: true })
					.catch(() => {});
			}
		}
		if (originalTab.id) {
			// Verify tab still exists
			const tab = await new Promise((resolve) => {
				chrome.tabs.get(originalTab.id, (tab) => {
					if (chrome.runtime.lastError) resolve(null);
					else resolve(tab);
				});
			});
			if (tab) {
				await chrome.tabs
					.update(originalTab.id, { active: true })
					.catch(() => {});
			}
		}
	} catch (e) {
		console.debug("[Scanner] Focus restoration failed:", e?.message || e);
	}
}
