/**
 * Dynamic content script registration & live-tab injection for YouTube Tools.
 */

import { syncAllTabActionIcons } from "./action_icon.js";
import {
	YT_BRIDGE_SCRIPT_ID,
	YT_ISOLATED_FILES,
	YT_MAIN_FILES,
	YT_MAIN_SCRIPT_ID,
	YT_TOOLS_MATCHES,
	createSerialQueue,
	getYtToolsLogger,
	injectYtToolsIntoSingleTab,
} from "./common.js";

const enqueueRegistration = createSerialQueue();

async function injectIntoOpenMatchingTabs() {
	if (!chrome?.tabs?.query || !chrome?.scripting?.executeScript) {
		return;
	}
	try {
		const tabs = await chrome.tabs.query({ url: YT_TOOLS_MATCHES });
		for (const tab of tabs) {
			if (!tab.id) continue;
			await injectYtToolsIntoSingleTab(tab.id);
		}
	} catch (e) {
		getYtToolsLogger().debug(`[YT Tools] Live tab injection skipped: ${e?.message}`);
	}
}

async function _performSyncYtToolsRegistration() {
	if (!chrome?.scripting?.registerContentScripts) {
		return false;
	}
	const logger = getYtToolsLogger();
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
				js: YT_ISOLATED_FILES,
				runAt: "document_start",
				world: "ISOLATED",
				persistAcrossSessions: true,
			},
			{
				id: YT_MAIN_SCRIPT_ID,
				matches: YT_TOOLS_MATCHES,
				js: YT_MAIN_FILES,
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

/**
 * Registers or unregisters the YouTube Tools dynamic content scripts
 * based on `shinkuYtToolsEnabled` in chrome.storage.local.
 * Serialized to prevent concurrent enable/disable races.
 * @returns {Promise<boolean>} Current enabled state
 */
export function syncYtToolsRegistration() {
	return enqueueRegistration(() => _performSyncYtToolsRegistration());
}

/**
 * Enables or disables YouTube Tools, updates script registration, and
 * injects into already-open matching tabs when enabled.
 * @param {boolean} enabled
 * @returns {Promise<{success: boolean, enabled: boolean}>}
 */
export function setYtToolsEnabled(enabled) {
	const flag = Boolean(enabled);
	return enqueueRegistration(async () => {
		await chrome.storage.local.set({ shinkuYtToolsEnabled: flag });
		await _performSyncYtToolsRegistration();
		return { success: true, enabled: flag };
	});
}
