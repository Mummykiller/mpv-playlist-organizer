// background/handlers/import_export.js

import { sanitizeString, promptUserConfirmation, normalizeKeys } from "../../utils/commUtils.module.js";
import { SECURITY_LIMITS } from "../../utils/security.module.js";
import { nativeLink } from "../../utils/nativeLink.js";
import { createHandler } from "../handler_factory.js";
import { processPlaylist } from "../../utils/item_processor.js";
import { UI_ONLY_KEYS } from "./ui_state.js";
import { setYtToolsEnabled } from "../yt_tools_service.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_FOLDER_ID_LENGTH = SECURITY_LIMITS.MAX_FOLDER_NAME_LENGTH;
const MAX_YT_LIBRARY_ENTRIES = 1000;
const VALID_YT_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function isValidYtLibraryThumbnail(val) {
	if (typeof val !== "string" || !val || val.length > 256) return false;
	try {
		const parsed = new URL(val);
		if (parsed.protocol !== "https:") return false;
		const host = parsed.hostname.toLowerCase();
		return host === "i.ytimg.com" || host === "i9.ytimg.com";
	} catch {
		return false;
	}
}

function isValidYtLibraryUrl(val) {
	if (typeof val !== "string" || !val || val.length > 512) return false;
	try {
		const parsed = new URL(val);
		if (parsed.protocol !== "https:") return false;
		const host = parsed.hostname.toLowerCase();
		return (
			host === "youtube.com" ||
			host === "www.youtube.com" ||
			host === "m.youtube.com" ||
			host === "youtu.be"
		);
	} catch {
		return false;
	}
}

function sanitizeYtLibraryEntry(vid, rawEntry) {
	if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return null;
	const clean = {};
	for (const key in rawEntry) {
		if (!Object.hasOwn(rawEntry, key) || isForbiddenKey(key)) continue;
		if (key === "thumbnail") {
			if (isValidYtLibraryThumbnail(rawEntry.thumbnail)) {
				clean.thumbnail = rawEntry.thumbnail;
			}
			continue;
		}
		if (key === "url") {
			if (isValidYtLibraryUrl(rawEntry.url)) {
				clean.url = rawEntry.url;
			}
			continue;
		}
		clean[key] = rawEntry[key];
	}
	clean.id = vid;
	clean.videoId = vid;
	return clean;
}

function capYtLibraryEntries(libraryObj) {
	const entries = Object.entries(libraryObj);
	if (entries.length <= MAX_YT_LIBRARY_ENTRIES) return libraryObj;
	// Evict oldest done entries first, then oldest updatedAt
	entries.sort(([, a], [, b]) => {
		const aDone = a?.done ? 0 : 1;
		const bDone = b?.done ? 0 : 1;
		if (aDone !== bDone) return aDone - bDone;
		const aTs = typeof a?.updatedAt === "number" ? a.updatedAt : 0;
		const bTs = typeof b?.updatedAt === "number" ? b.updatedAt : 0;
		return aTs - bTs;
	});
	const kept = entries.slice(entries.length - MAX_YT_LIBRARY_ENTRIES);
	const capped = {};
	for (const [k, v] of kept) {
		capped[k] = v;
	}
	return capped;
}

function isForbiddenKey(key) {
	return typeof key !== "string" || FORBIDDEN_KEYS.has(key);
}

function sanitizeFolderKey(rawKey) {
	if (typeof rawKey !== "string") return "";
	const trimmed = sanitizeString(rawKey, true).slice(0, MAX_FOLDER_ID_LENGTH).trim();
	if (!trimmed || isForbiddenKey(trimmed)) return "";
	return trimmed;
}

export const handleImportFromFile = createHandler(async ({ request, storage }) => {
	const filename = request.filename;
	const options = request.options || {
		preserveTitle: true,
		preserveLastPlayed: true,
	};

	if (!filename) return { success: false, error: "No filename provided." };

	const response = await nativeLink.call("import_from_file", {
		filename,
	});
	
	if (!response.success) return response;
	
	// Support both 'data' and 'result' keys from native host
	const rawFileData = response.data !== undefined ? response.data : response.result;
	
	if (rawFileData === undefined || rawFileData === null || rawFileData === "") {
		return { success: false, error: "Imported file data is empty or missing." };
	}

	const baseFolderName = sanitizeFolderKey(filename.replace(/\.json$/i, ""));
	if (!baseFolderName) return { success: false, error: "Invalid filename." };

	let importedData;
	try {
		importedData = typeof rawFileData === "string" ? JSON.parse(rawFileData) : rawFileData;
	} catch (e) {
		return { success: false, error: `Failed to parse import file: ${e.message}` };
	}

	if (!importedData) return { success: false, error: "Imported data is null or invalid." };

	// --- Settings Restoration Check ---
	if (importedData && importedData.type === "mpv_playlist_organizer_settings") {
		const message = `The file '${filename}' appears to be a settings backup. Restore your preferences?`;
		const confirmed = await promptUserConfirmation(message);
		if (!confirmed) return { success: true, message: "Settings restore cancelled." };
		return await _importSettingsLogic(importedData, storage);
	}

	const foldersToImport = Object.create(null);
	const processorOptions = {
		preserveTitle: options.preserveTitle,
		preserveResumeTime: options.preserveLastPlayed
	};

	// --- Detection: Single Folder or Full Backup? ---
	if (Array.isArray(importedData)) {
		const normalizedItems = normalizeKeys(importedData);
		foldersToImport[baseFolderName] = {
			playlist: processPlaylist(normalizedItems, processorOptions),
		};
	} else if (importedData && Array.isArray(importedData.playlist)) {
		const normalizedFolder = normalizeKeys(importedData);
		const folder = { playlist: processPlaylist(normalizedFolder.playlist, processorOptions) };
		if (options.preserveLastPlayed && normalizedFolder.lastPlayedId) {
			if (folder.playlist.some((i) => i.id === normalizedFolder.lastPlayedId)) {
				folder.lastPlayedId = normalizedFolder.lastPlayedId;
			}
		}
		foldersToImport[baseFolderName] = folder;
	} else if (typeof importedData === "object" && importedData !== null) {
		const source =
			importedData.folders && typeof importedData.folders === "object" && !Array.isArray(importedData.folders)
				? importedData.folders
				: importedData;
		for (const key in source) {
			if (!Object.hasOwn(source, key) || isForbiddenKey(key)) continue;
			const sanitizedKey = sanitizeFolderKey(key);
			if (!sanitizedKey) continue;
			const rawFolderContent = source[key];
			if (rawFolderContent && Array.isArray(rawFolderContent.playlist)) {
				const folderContent = normalizeKeys(rawFolderContent);
				const folder = { playlist: processPlaylist(folderContent.playlist, processorOptions) };
				if (options.preserveLastPlayed && folderContent.lastPlayedId) {
					if (folder.playlist.some((i) => i.id === folderContent.lastPlayedId)) {
						folder.lastPlayedId = folderContent.lastPlayedId;
					}
				}
				foldersToImport[sanitizedKey] = folder;
			}
		}
	}

	if (Object.keys(foldersToImport).length === 0) {
		return { success: true, message: `Import file was empty or incompatible.` };
	}

	const importedCount = await storage.withLock(async () => {
		const data = await storage.get();
		if (!data.folderOrder) data.folderOrder = Object.keys(data.folders);

		let count = 0;
		for (const [folderId, folderData] of Object.entries(foldersToImport)) {
			if (isForbiddenKey(folderId)) continue;
			let finalId = folderId.slice(0, MAX_FOLDER_ID_LENGTH);
			let counter = 1;
			while (Object.hasOwn(data.folders, finalId)) {
				const suffix = ` (${counter})`;
				finalId = `${folderId.slice(0, MAX_FOLDER_ID_LENGTH - suffix.length)}${suffix}`;
				counter++;
			}
			data.folders[finalId] = folderData;
			data.folderOrder.push(finalId);
			count++;
		}

		await storage.set(data);
		return count;
	});

	return {
		success: true,
		message: `Successfully imported ${importedCount} folder(s).`,
	};
}, {
	manualPersistence: true,
	syncToNative: true,
	broadcastFolders: true,
	broadcastPreferences: true,
	updateMenus: true
});

async function _importSettingsLogic(importedData, storageInstance) {
	const importedSettings = importedData.settings;
	const excludeKeys = ["lastUsedFolderId", "anilist_cache", "anilistCache"];

	const { restoredSettingsCount, syncPrefs } = await storageInstance.withLock(async () => {
		const localData = await storageInstance.get();
		let count = 0;
		if (importedSettings && typeof importedSettings === "object" && !Array.isArray(importedSettings)) {
			for (const key in importedSettings) {
				if (!Object.hasOwn(importedSettings, key) || isForbiddenKey(key) || excludeKeys.includes(key)) {
					continue;
				}

				if (key === "ui_preferences" || key === "uiPreferences") {
					// Deep merge for uiPreferences to preserve domains and positions if they were missing in backup
					const importedPrefs = importedSettings[key];
					if (!importedPrefs || typeof importedPrefs !== "object" || Array.isArray(importedPrefs)) {
						continue;
					}
					const localPrefs = localData.settings.uiPreferences || { global: {}, domains: {} };

					// Restore global prefs but preserve existing keys if not present in backup
					if (importedPrefs.global && typeof importedPrefs.global === "object" && !Array.isArray(importedPrefs.global)) {
						const mergedGlobal = { ...(localPrefs.global || {}) };
						for (const gKey in importedPrefs.global) {
							if (Object.hasOwn(importedPrefs.global, gKey) && !isForbiddenKey(gKey)) {
								mergedGlobal[gKey] = importedPrefs.global[gKey];
							}
						}
						localPrefs.global = mergedGlobal;
					}

					// Restore domains - merge them instead of overwriting
					if (importedPrefs.domains && typeof importedPrefs.domains === "object" && !Array.isArray(importedPrefs.domains)) {
						const mergedDomains = { ...(localPrefs.domains || {}) };
						for (const domainKey in importedPrefs.domains) {
							if (!Object.hasOwn(importedPrefs.domains, domainKey) || isForbiddenKey(domainKey)) {
								continue;
							}
							const domainVal = importedPrefs.domains[domainKey];
							if (domainVal && typeof domainVal === "object" && !Array.isArray(domainVal)) {
								const safeDomainVal = {};
								for (const propKey in domainVal) {
									if (Object.hasOwn(domainVal, propKey) && !isForbiddenKey(propKey)) {
										safeDomainVal[propKey] = domainVal[propKey];
									}
								}
								mergedDomains[domainKey] = safeDomainVal;
							}
						}
						localPrefs.domains = mergedDomains;
					}
					
					localData.settings.uiPreferences = localPrefs;
					count++;
				} else {
					localData.settings[key] = importedSettings[key];
					count++;
				}
			}
		}

		await storageInstance.set(localData);

		const prefsToSync = {};
		const globalPrefs = localData.settings.uiPreferences?.global || {};
		for (const key in globalPrefs) {
			if (!UI_ONLY_KEYS.includes(key) && globalPrefs[key] !== undefined) {
				prefsToSync[key] = globalPrefs[key];
			}
		}
		return { restoredSettingsCount: count, syncPrefs: prefsToSync };
	});

	let restoredCount = restoredSettingsCount;

	// Restore YouTube Tools backup if included
	const ytBackup = importedData.youtubeTools || importedData.youtube_tools;
	if (ytBackup && typeof ytBackup === "object" && typeof chrome !== "undefined" && chrome?.storage?.local) {
		try {
			const existingYt = await chrome.storage.local.get(["shinkuExtensionSettings", "shinkuLibrary"]);
			const toWrite = {};
			if (ytBackup.settings && typeof ytBackup.settings === "object" && !Array.isArray(ytBackup.settings)) {
				const prevSettings =
					existingYt.shinkuExtensionSettings && typeof existingYt.shinkuExtensionSettings === "object"
						? existingYt.shinkuExtensionSettings
						: {};
				const mergedSettings = { ...prevSettings };
				for (const cat in ytBackup.settings) {
					if (!Object.hasOwn(ytBackup.settings, cat) || isForbiddenKey(cat)) continue;
					const vals = ytBackup.settings[cat];
					if (vals && typeof vals === "object" && !Array.isArray(vals)) {
						const safeVals = { ...(prevSettings[cat] || {}) };
						for (const propKey in vals) {
							if (Object.hasOwn(vals, propKey) && !isForbiddenKey(propKey)) {
								safeVals[propKey] = vals[propKey];
							}
						}
						mergedSettings[cat] = safeVals;
					}
				}
				toWrite.shinkuExtensionSettings = mergedSettings;
			}
			if (ytBackup.library && typeof ytBackup.library === "object" && !Array.isArray(ytBackup.library)) {
				const prevLib =
					existingYt.shinkuLibrary && typeof existingYt.shinkuLibrary === "object" && !Array.isArray(existingYt.shinkuLibrary)
						? existingYt.shinkuLibrary
						: {};
				const mergedLib = {};
				for (const vid in prevLib) {
					if (!Object.hasOwn(prevLib, vid) || isForbiddenKey(vid) || !VALID_YT_VIDEO_ID_RE.test(vid)) continue;
					const sanitizedPrev = sanitizeYtLibraryEntry(vid, prevLib[vid]);
					if (sanitizedPrev) mergedLib[vid] = sanitizedPrev;
				}
				for (const vid in ytBackup.library) {
					if (!Object.hasOwn(ytBackup.library, vid) || isForbiddenKey(vid) || !VALID_YT_VIDEO_ID_RE.test(vid)) continue;
					const sanitized = sanitizeYtLibraryEntry(vid, ytBackup.library[vid]);
					if (sanitized) {
						mergedLib[vid] = sanitized;
					}
				}
				toWrite.shinkuLibrary = capYtLibraryEntries(mergedLib);
			}
			if (Object.keys(toWrite).length > 0) {
				await chrome.storage.local.set(toWrite);
				restoredCount++;
			}
			if (typeof ytBackup.enabled === "boolean") {
				await setYtToolsEnabled(ytBackup.enabled);
			}
		} catch (ytErr) {
			console.debug("[ImportExport] Failed to restore YouTube Tools data:", ytErr?.message || ytErr);
		}
	}

	// Sync to native host
	try {
		if (Object.keys(syncPrefs).length > 0) {
			await nativeLink.setUiPreferences(syncPrefs);
		}
	} catch (err) {
		console.debug("[ImportExport] Failed to sync UI prefs to native host:", err);
	}

	return { 
		success: true, 
		message: `Restored ${restoredCount} settings groups.`
	};
}

export const handleExportSettings = createHandler(async ({ data, request }) => {
	const filename = request.filename || "mpv_settings_backup";
	const filteredSettings = JSON.parse(JSON.stringify(data.settings));

	if (filteredSettings.uiPreferences?.global) {
		const global = filteredSettings.uiPreferences.global;
		// We only remove dynamic status info, but keep positions and modes for a better restore experience
		[
			"dependencyStatus",
		].forEach((key) => delete global[key]);
	}
	
	// Keep domains in export so they aren't lost on restore
	// delete filteredSettings.ui_preferences.domains; 

	let youtubeTools = null;
	if (typeof chrome !== "undefined" && chrome?.storage?.local?.get) {
		try {
			const ytStored = await chrome.storage.local.get([
				"shinkuYtToolsEnabled",
				"shinkuExtensionSettings",
				"shinkuLibrary",
			]);
			youtubeTools = {
				enabled: Boolean(ytStored.shinkuYtToolsEnabled),
				settings: ytStored.shinkuExtensionSettings || {},
				library: ytStored.shinkuLibrary || {},
			};
		} catch (ytErr) {
			console.debug("[ImportExport] Failed to read YT Tools data for export:", ytErr?.message || ytErr);
		}
	}

	const exportData = {
		type: "mpv_playlist_organizer_settings",
		version: chrome.runtime.getManifest().version,
		timestamp: new Date().toISOString(),
		settings: filteredSettings,
		...(youtubeTools ? { youtubeTools } : {}),
	};

	return nativeLink.call("export_playlists", {
		data: exportData,
		filename,
		subfolder: "settings",
	});
}, {
	manualPersistence: true,
});

export const handleExportAllPlaylistsSeparately = createHandler(async ({ data, request }) => {
	const options = request.options || { preserveTitle: true, preserveLastPlayed: true };
	const filteredFolders = JSON.parse(JSON.stringify(data.folders));

	for (const folderId in filteredFolders) {
		const folder = filteredFolders[folderId];
		folder.playlist = processPlaylist(folder.playlist, {
			preserveTitle: options.preserveTitle,
			preserveResumeTime: options.preserveLastPlayed
		});
		if (!options.preserveLastPlayed) delete folder.lastPlayedId;
	}

	return nativeLink.call("export_all_playlists_separately", {
		data: filteredFolders,
		customNames: options.customNames || {},
	});
}, {
	manualPersistence: true,
});

export const handleExportFolderPlaylist = createHandler(async ({ data, request }) => {
	const { filename, folderId } = request;
	if (!filename || !folderId) return { success: false, error: "Missing filename or folderId." };

	const folder = data.folders[folderId];
	if (!folder || !folder.playlist) return { success: false, error: `Folder empty.` };

	const options = request.options || { preserveTitle: true, preserveLastPlayed: true };
	const folderToExport = {
		...JSON.parse(JSON.stringify(folder)),
		playlist: processPlaylist(folder.playlist, {
			preserveTitle: options.preserveTitle,
			preserveResumeTime: options.preserveLastPlayed
		})
	};
	if (!options.preserveLastPlayed) delete folderToExport.lastPlayedId;

	return nativeLink.call("export_playlists", {
		data: folderToExport,
		filename: filename,
	});
}, {
	manualPersistence: true,
});

export async function handleListImportFiles() {
	return nativeLink.call("list_import_files");
}

export async function handleOpenExportFolder() {
	return nativeLink.call("open_export_folder");
}