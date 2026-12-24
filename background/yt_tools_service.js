/**
 * Manages the optional, isolated "Shinku's YouTube Tools" sub-extension.
 * Disabled by default; dynamically registers/unregisters MAIN & ISOLATED
 * content scripts via chrome.scripting without modifying manifest.json.
 *
 * Thin environment adapter + public barrel over `background/yt_tools/*`.
 */

import { logger } from "../utils/SystemLogger.module.js";
import { configureActionIcon } from "./yt_tools/action_icon.js";
import { setYtToolsLogger } from "./yt_tools/common.js";

const IS_STANDALONE_BUILD = false;

const MPV_ACTION_ICONS = {
	16: "images/icon16.png",
	32: "images/icon32.png",
	48: "images/icon48.png",
	128: "images/icon128.png",
};

const YT_ACTION_ICONS = {
	16: "yt-tools/icons/icon16.png",
	32: "yt-tools/icons/icon32.png",
	48: "yt-tools/icons/icon48.png",
	128: "yt-tools/icons/icon128.png",
};

function getActionTitle(isDominant) {
	const titleEntry = {
		title: isDominant ? "Shinku's YouTube Tools" : "MPV Playlist Organizer",
	};
	return titleEntry.title;
}

setYtToolsLogger(logger);
configureActionIcon({
	isStandaloneBuild: IS_STANDALONE_BUILD,
	ytActionIcons: YT_ACTION_ICONS,
	mpvActionIcons: MPV_ACTION_ICONS,
	getTitle: getActionTitle,
});

export {
	YT_LIBRARY_MENU_ID,
	isAllowedYouTubeThumbnailUrl,
	isAllowedYouTubeVideoUrl,
	extractYouTubeVideoId,
} from "./yt_tools/common.js";
export {
	syncTabActionIcon,
	initYtToolsActionIconSync,
} from "./yt_tools/action_icon.js";
export {
	syncYtToolsRegistration,
	setYtToolsEnabled,
} from "./yt_tools/registration.js";
export {
	pickSanitizedLibraryEntryFields,
	enforceLibraryEntryCap,
	handleYtLibraryMutation,
	handleSaveYouTubeLinkToLibrary,
} from "./yt_tools/library.js";
export {
	sanitizeSubscribedChannels,
	sanitizeChannelFilterRules,
	handleSyncYouTubeSubscriptions,
	handleChannelRuleMutation,
} from "./yt_tools/channels.js";
export {
	normalizeAndPruneShadowResumeMap,
	handleShadowResumeMutation,
} from "./yt_tools/shadow_resume.js";
export {
	SHINKU_DIAGNOSTIC_LOG_KEY,
	recordDiagnostic,
	getDiagnosticLog,
	clearDiagnosticLog,
	handleDiagnosticLogMessage,
	summarizeDiagnosticLog,
} from "./yt_tools/diagnostics.js";
