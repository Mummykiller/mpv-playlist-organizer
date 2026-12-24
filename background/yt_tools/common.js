/**
 * Shared constants, logger hook, URL/ID validators, serial queue factory,
 * tab-access verification, and single-tab script injector for YouTube Tools.
 *
 * Kept free of main-extension imports so standalone export can copy it verbatim.
 */

export const YT_TOOLS_MATCHES = [
	"https://www.youtube.com/*",
	"https://m.youtube.com/*",
	"https://youtube.com/*",
];

export const YT_ISOLATED_FILES = [
	"yt-tools/yt_defaults.js",
	"yt-tools/yt_diag.js",
	"yt-tools/yt_bridge_data.js",
	"yt-tools/yt_bridge_transport.js",
	"yt-tools/yt_bridge.js",
];

export const YT_MAIN_FILES = [
	"yt-tools/yt_diag.js",
	"yt-tools/yt_core.js",
	"yt-tools/yt_shadow_resume.js",
	"yt-tools/yt_player.js",
	"yt-tools/yt_feed_filter.js",
	"yt-tools/yt_hover_guard.js",
	"yt-tools/yt_thumbnails.js",
	"yt-tools/yt_subscriptions.js",
	"yt-tools/yt_content.js",
];

export const ALLOWED_YT_HOSTS = new Set(["www.youtube.com", "m.youtube.com", "youtube.com"]);
const ALLOWED_YT_VIDEO_HOSTS = new Set(["www.youtube.com", "m.youtube.com", "youtube.com", "youtu.be"]);
export const ALLOWED_THUMBNAIL_HOSTS = new Set(["i.ytimg.com", "i9.ytimg.com"]);
export const ALLOWED_CHANNEL_AVATAR_HOSTS = new Set(["yt3.ggpht.com", "yt3.googleusercontent.com"]);

export const MAX_LIBRARY_ENTRIES = 1000;
export const MAX_SHADOW_RESUME_ENTRIES = 200;
export const MAX_SHADOW_COMPLETED_ENTRIES = 200;
export const DEFAULT_SHADOW_RETENTION_DAYS = 7;
export const DEFAULT_SHADOW_COMPLETED_RETENTION_DAYS = 3;
export const MAX_THUMBNAIL_URL_LEN = 256;
export const MAX_VIDEO_URL_LEN = 512;
export const MAX_CHANNEL_AVATAR_URL_LEN = 256;

export const YT_BRIDGE_SCRIPT_ID = "shinku-yt-bridge";
export const YT_MAIN_SCRIPT_ID = "shinku-yt-main";
export const YT_LIBRARY_MENU_ID = "shinku-yt-save-library";

export const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const VALID_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

let _logger = console;

export function setYtToolsLogger(l) {
	_logger = l || console;
}

export function getYtToolsLogger() {
	return _logger;
}

export function createSerialQueue() {
	let queue = Promise.resolve();
	return function enqueue(taskFn) {
		const next = queue.then(taskFn);
		queue = next.catch((e) => {
			getYtToolsLogger().debug(`[YT Tools] Serialized task rejected: ${e?.message || e}`);
		});
		return next;
	};
}

export function isValidVideoId(id) {
	return typeof id === "string" && VALID_VIDEO_ID_RE.test(id) && !FORBIDDEN_KEYS.has(id);
}

export function isAllowedHttpsUrl(value, allowedHosts, maxLen) {
	if (typeof value !== "string" || !value || value.length > maxLen) return false;
	try {
		const parsed = new URL(value);
		if (parsed.protocol !== "https:") return false;
		if (parsed.username || parsed.password || parsed.port) return false;
		return allowedHosts.has(parsed.hostname.toLowerCase());
	} catch (_err) {
		return false;
	}
}

export function isAllowedYouTubeThumbnailUrl(value) {
	return isAllowedHttpsUrl(value, ALLOWED_THUMBNAIL_HOSTS, MAX_THUMBNAIL_URL_LEN);
}

export function isAllowedYouTubeVideoUrl(value) {
	return isAllowedHttpsUrl(value, ALLOWED_YT_VIDEO_HOSTS, MAX_VIDEO_URL_LEN);
}

export function isAllowedChannelAvatarUrl(value) {
	return isAllowedHttpsUrl(value, ALLOWED_CHANNEL_AVATAR_HOSTS, MAX_CHANNEL_AVATAR_URL_LEN);
}

export function isYouTubeUrl(urlStr) {
	if (!urlStr || typeof urlStr !== "string") return false;
	try {
		const parsed = new URL(urlStr);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
		const host = parsed.hostname.toLowerCase();
		return ALLOWED_YT_HOSTS.has(host);
	} catch (_err) {
		return false;
	}
}

/**
 * Extracts a YouTube video ID from standard watch, shorts, live, embed, or youtu.be URLs.
 * @param {string} urlStr
 * @returns {string|null}
 */
export function extractYouTubeVideoId(urlStr) {
	if (!urlStr || typeof urlStr !== "string") return null;
	try {
		const url = new URL(urlStr);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		const host = url.hostname.toLowerCase();
		let candidate = null;
		if (host === "youtu.be") {
			const parts = url.pathname.slice(1).split("/").filter(Boolean);
			if (parts[0] === "watch") {
				candidate = url.searchParams.get("v");
			} else {
				candidate = parts[0] || null;
			}
		} else if (host === "youtube.com" || host.endsWith(".youtube.com")) {
			const v = url.searchParams.get("v");
			if (v) {
				candidate = v;
			} else {
				const parts = url.pathname.split("/").filter(Boolean);
				if (parts.length >= 2 && ["shorts", "live", "embed"].includes(parts[0])) {
					candidate = parts[1];
				}
			}
		}
		return isValidVideoId(candidate) ? candidate : null;
	} catch (_err) {
		return null;
	}
}

export function parseFiniteNumber(raw) {
	if (typeof raw === "number") return Number.isFinite(raw) ? raw : Number.NaN;
	if (typeof raw === "string" && raw.trim() !== "") {
		const n = Number(raw);
		return Number.isFinite(n) ? n : Number.NaN;
	}
	return Number.NaN;
}

export async function verifyTabMutationAccess(sender) {
	if (!sender?.tab) return { allowed: true };
	const senderUrl = sender.url || sender.tab.url || "";
	if (!isYouTubeUrl(senderUrl)) {
		return { allowed: false, error: "Unauthorized origin or YouTube Tools disabled" };
	}
	const { shinkuYtToolsEnabled } = await chrome.storage.local.get("shinkuYtToolsEnabled");
	if (shinkuYtToolsEnabled !== true) {
		return { allowed: false, error: "Unauthorized origin or YouTube Tools disabled" };
	}
	return { allowed: true };
}

export async function injectYtToolsIntoSingleTab(tabId) {
	if (!chrome?.scripting?.executeScript || !tabId) return false;
	const logger = getYtToolsLogger();
	try {
		await chrome.scripting.executeScript({
			target: { tabId },
			files: YT_ISOLATED_FILES,
			world: "ISOLATED",
		});
		await chrome.scripting.executeScript({
			target: { tabId },
			files: YT_MAIN_FILES,
			world: "MAIN",
		});
		return true;
	} catch (e) {
		logger.debug(`[YT Tools] Inject into tab ${tabId} failed: ${e?.message}`);
		return false;
	}
}
