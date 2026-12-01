// background/handlers/folder_management.js

import { sanitizeString } from "../../utils/commUtils.module.js";
import { SECURITY_LIMITS } from "../../utils/security.module.js";
import { createHandler } from "../handler_factory.js";
import { broadcastPlaylistState } from "../ui_broadcaster.js";

const FORBIDDEN_FOLDER_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const MAX_FOLDER_NAME_LENGTH = SECURITY_LIMITS.MAX_FOLDER_NAME_LENGTH;

export const handleCreateFolder = createHandler(async (context) => {
	const { request, data } = context;
	let { folderId } = request;
	if (!folderId || typeof folderId !== "string") {
		return { success: false, error: "No folder name provided." };
	}

	folderId = sanitizeString(folderId, true);
	if (!folderId || FORBIDDEN_FOLDER_NAMES.has(folderId)) {
		return { success: false, error: "Invalid folder name after sanitization." };
	}
	if (folderId.length > MAX_FOLDER_NAME_LENGTH) {
		return {
			success: false,
			error: `Folder name exceeds ${MAX_FOLDER_NAME_LENGTH} characters.`,
		};
	}

	if (Object.hasOwn(data.folders, folderId)) {
		return { success: false, error: "Folder already exists." };
	}

	context.folderId = folderId;
	data.folders[folderId] = { playlist: [] };
	if (!data.folderOrder) data.folderOrder = Object.keys(data.folders);
	if (!data.folderOrder.includes(folderId)) data.folderOrder.push(folderId);

	// Ensure the UI stays on the newly created folder
	data.settings.lastUsedFolderId = folderId;

	return { success: true, folderId };
}, {
	broadcastFolders: true,
	updateMenus: true,
	syncToNative: true
});

export const handleGetAllFolderIds = createHandler(async ({ data }) => {
	return {
		success: true,
		folderIds: data.folderOrder || Object.keys(data.folders),
		lastUsedFolderId: data.settings.lastUsedFolderId,
	};
}, {
	manualPersistence: true,
});

export const handleRemoveFolder = createHandler(async (context) => {
	const { request, data } = context;
	const { folderId } = request;
	if (!folderId || typeof folderId !== "string") {
		return { success: false, error: "No folder ID provided." };
	}

	if (!Object.hasOwn(data.folders, folderId)) {
		return { success: false, error: "Folder not found." };
	}

	const wasActive = data.settings.lastUsedFolderId === folderId;

	delete data.folders[folderId];
	if (data.folderOrder) {
		data.folderOrder = data.folderOrder.filter((id) => id !== folderId);
	}
	if (chrome.storage?.local?.remove) {
		await chrome.storage.local.remove(`mpv_folder_data_${folderId}`);
	}

	// Ensure at least one folder exists
	if (Object.keys(data.folders).length === 0) {
		const defaultId = "Playlist 1";
		data.folders[defaultId] = { playlist: [] };
		data.folderOrder = [defaultId];
		data.settings.lastUsedFolderId = defaultId;
	} else if (wasActive) {
		data.settings.lastUsedFolderId = data.folderOrder && data.folderOrder.length > 0
			? data.folderOrder[0]
			: Object.keys(data.folders)[0];
	}

	// Clear context.folderId so createHandler performs a full storage save & full native sync
	context.folderId = null;
	return { success: true, folderChanged: wasActive, newFolderId: data.settings.lastUsedFolderId };
}, {
	broadcastFolders: true,
	updateMenus: true,
	syncToNative: true,
	onSuccess: async (result) => {
		if (result.folderChanged) {
			await broadcastPlaylistState(result.newFolderId, null, "last_folder_changed");
		}
	}
});

export const handleRenameFolder = createHandler(async (context) => {
	const { request, data } = context;
	const { oldFolderId, newFolderId } = request;
	const oldId = oldFolderId || request.oldId;
	let newId = newFolderId || request.newId;

	if (!oldId || !newId || typeof oldId !== "string" || typeof newId !== "string") {
		return { success: false, error: "Missing folder IDs." };
	}

	newId = sanitizeString(newId, true);
	if (!newId || FORBIDDEN_FOLDER_NAMES.has(newId)) {
		return { success: false, error: "Invalid new folder name." };
	}
	if (newId.length > MAX_FOLDER_NAME_LENGTH) {
		return {
			success: false,
			error: `Folder name exceeds ${MAX_FOLDER_NAME_LENGTH} characters.`,
		};
	}

	if (!Object.hasOwn(data.folders, oldId)) {
		return { success: false, error: "Folder not found." };
	}
	if (Object.hasOwn(data.folders, newId)) {
		return { success: false, error: "New folder name already exists." };
	}

	data.folders[newId] = data.folders[oldId];
	delete data.folders[oldId];
	if (chrome.storage?.local?.remove) {
		await chrome.storage.local.remove(`mpv_folder_data_${oldId}`);
	}

	if (data.folderOrder) {
		const index = data.folderOrder.indexOf(oldId);
		if (index !== -1) data.folderOrder[index] = newId;
	}

	if (data.settings.lastUsedFolderId === oldId) {
		data.settings.lastUsedFolderId = newId;
	}

	context.folderId = null;
	return { success: true, folderId: newId, message: `Folder renamed to "${newId}".` };
}, {
	broadcastFolders: true,
	updateMenus: true,
	syncToNative: true
});

export const handleSetFolderOrder = createHandler(async ({ request, data }) => {
	const { order } = request;
	if (!order) return { success: false, error: "No order provided." };

	data.folderOrder = order;
	return { success: true };
}, {
	broadcastFolders: true,
	updateMenus: true,
	syncToNative: true
});
