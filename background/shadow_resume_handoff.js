/**
 * Shadow Resume -> MPV handoff helper (main extension only).
 *
 * When sending a YouTube /watch URL to mpv, if the item has no explicit ?t=/#t=
 * timestamp and its current resumeTime is < 10s, falls back to the active
 * (non-completed, non-expired) shinkuShadowResume timestamp for that video ID,
 * yielding to shinkuLibrary if an active library bookmark already owns resume.
 */

const ALLOWED_YT_WATCH_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com"]);
const VALID_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SHADOW_MAX_START_SECONDS = 10;
const SHADOW_MIN_RECORD_SECONDS = 15;
const DEFAULT_RETENTION_DAYS = 7;
const DEFAULT_COMPLETE_PERCENT = 95;
const DEFAULT_COMPLETE_REMAINING_SECONDS = 20;

function parseFiniteNumber(raw) {
	if (typeof raw === "number") return Number.isFinite(raw) ? raw : Number.NaN;
	if (typeof raw === "string" && raw.trim() !== "") {
		const n = Number(raw);
		return Number.isFinite(n) ? n : Number.NaN;
	}
	return Number.NaN;
}

export function extractYouTubeWatchVideoId(urlStr) {
	if (typeof urlStr !== "string" || !urlStr) return null;
	try {
		const parsed = new URL(urlStr);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
		if (!ALLOWED_YT_WATCH_HOSTS.has(parsed.hostname.toLowerCase())) return null;
		if (parsed.pathname !== "/watch") return null;
		const v = parsed.searchParams.get("v") || "";
		if (!VALID_VIDEO_ID_RE.test(v) || FORBIDDEN_KEYS.has(v)) return null;
		return v;
	} catch (_err) {
		return null;
	}
}

export function hasExplicitYouTubeTimestamp(urlStr) {
	if (typeof urlStr !== "string" || !urlStr) return false;
	try {
		const parsed = new URL(urlStr);
		const tParam = parsed.searchParams.get("t");
		const startParam = parsed.searchParams.get("start");
		if ((tParam !== null && tParam.trim() !== "") || (startParam !== null && startParam.trim() !== "")) {
			return true;
		}
		const hash = (parsed.hash || "").replace(/^#/, "");
		if (hash && /(?:^|&)t=[^&]+/i.test(hash)) {
			return true;
		}
		return false;
	} catch (_err) {
		return false;
	}
}

function isQualifyingYouTubeWatchItem(urlItem) {
	if (!urlItem || typeof urlItem !== "object" || typeof urlItem.url !== "string") {
		return false;
	}
	const videoId = extractYouTubeWatchVideoId(urlItem.url);
	if (!videoId) return false;
	if (hasExplicitYouTubeTimestamp(urlItem.url)) return false;
	const existingTime = parseFiniteNumber(urlItem.resumeTime ?? urlItem.resume_time);
	if (Number.isFinite(existingTime) && existingTime >= SHADOW_MAX_START_SECONDS) {
		return false;
	}
	return true;
}

export function resolveShadowResumeTimestamp(urlItem, snapshot, now = Date.now()) {
	if (!isQualifyingYouTubeWatchItem(urlItem)) return null;
	if (!snapshot || typeof snapshot !== "object") return null;
	if (snapshot.shinkuYtToolsEnabled !== true) return null;

	const settings = snapshot.shinkuExtensionSettings || {};
	const shadowCfg = settings["shadow-resume-settings"] || {};
	if (shadowCfg["shadow-resume-master"] === false) return null;

	const videoId = extractYouTubeWatchVideoId(urlItem.url);
	if (!videoId) return null;

	// Yield to shinkuLibrary if an active library bookmark already owns resume
	const playerCfg = settings["video-player-settings"] || {};
	const libraryResumeEnabled =
		playerCfg["video-settings"] !== false && playerCfg["force-seek-to-saved"] !== false;
	const libEntry =
		snapshot.shinkuLibrary &&
		typeof snapshot.shinkuLibrary === "object" &&
		Object.prototype.hasOwnProperty.call(snapshot.shinkuLibrary, videoId)
			? snapshot.shinkuLibrary[videoId]
			: null;
	if (
		libraryResumeEnabled &&
		libEntry &&
		typeof libEntry === "object" &&
		!libEntry.done &&
		Number.isFinite(Number(libEntry.currentTime)) &&
		Number(libEntry.currentTime) > 1
	) {
		return null;
	}

	const shadowMap = snapshot.shinkuShadowResume;
	if (
		!shadowMap ||
		typeof shadowMap !== "object" ||
		Array.isArray(shadowMap) ||
		!Object.prototype.hasOwnProperty.call(shadowMap, videoId)
	) {
		return null;
	}

	const entry = shadowMap[videoId];
	if (!entry || typeof entry !== "object" || entry.completed === true) {
		return null;
	}

	const parsedRetention = parseFiniteNumber(shadowCfg["shadow-resume-retention-days"]);
	const retentionDays = Number.isFinite(parsedRetention)
		? Math.min(90, Math.max(1, parsedRetention))
		: DEFAULT_RETENTION_DAYS;
	const updatedAt = Number(entry.updatedAt) || 0;
	if (updatedAt <= 0 || now - updatedAt > retentionDays * 86400 * 1000) {
		return null;
	}

	const savedTime = Math.floor(Number(entry.time));
	const duration = Math.floor(Number(entry.duration));
	if (!Number.isFinite(savedTime) || savedTime < SHADOW_MAX_START_SECONDS) {
		return null;
	}

	if (Number.isFinite(duration) && duration > 0) {
		const parsedPct = parseFiniteNumber(shadowCfg["shadow-resume-complete-percent"]);
		const completePercent = Number.isFinite(parsedPct)
			? Math.min(100, Math.max(50, parsedPct))
			: DEFAULT_COMPLETE_PERCENT;
		const parsedRem = parseFiniteNumber(shadowCfg["shadow-resume-complete-remaining-sec"]);
		const completeRemainingSec = Number.isFinite(parsedRem)
			? Math.min(600, Math.max(0, parsedRem))
			: DEFAULT_COMPLETE_REMAINING_SECONDS;
		const pct = (savedTime / duration) * 100;
		const remaining = duration - savedTime;
		const reachedPercent = pct >= completePercent;
		const reachedRemaining =
			completeRemainingSec > 0 &&
			duration > completeRemainingSec &&
			savedTime >= SHADOW_MIN_RECORD_SECONDS &&
			remaining <= completeRemainingSec;
		if (reachedPercent || reachedRemaining) {
			return null;
		}
	}

	return savedTime;
}

async function loadShadowResumeSnapshot() {
	if (typeof chrome === "undefined" || !chrome?.storage?.local?.get) {
		return null;
	}
	try {
		return await chrome.storage.local.get([
			"shinkuYtToolsEnabled",
			"shinkuExtensionSettings",
			"shinkuShadowResume",
			"shinkuLibrary",
		]);
	} catch (_err) {
		return null;
	}
}

export async function applyShadowResumeHandoffToItem(urlItem, snapshot = null) {
	if (!isQualifyingYouTubeWatchItem(urlItem)) {
		return urlItem;
	}
	const resolvedSnapshot = snapshot || (await loadShadowResumeSnapshot());
	if (!resolvedSnapshot) {
		return urlItem;
	}
	const fallbackTime = resolveShadowResumeTimestamp(urlItem, resolvedSnapshot);
	if (fallbackTime === null) {
		return urlItem;
	}
	return {
		...urlItem,
		resumeTime: fallbackTime,
	};
}

export async function applyShadowResumeHandoffToItems(items, snapshot = null) {
	if (!Array.isArray(items) || items.length === 0) {
		return items;
	}
	if (!items.some((item) => isQualifyingYouTubeWatchItem(item))) {
		return items;
	}
	const resolvedSnapshot = snapshot || (await loadShadowResumeSnapshot());
	if (!resolvedSnapshot) {
		return items;
	}
	return items.map((item) => {
		const fallbackTime = resolveShadowResumeTimestamp(item, resolvedSnapshot);
		if (fallbackTime === null) return item;
		return {
			...item,
			resumeTime: fallbackTime,
		};
	});
}
