// popup/youtube_helpers.js
// Shared constants and pure utilities for YouTube Tools popup modules.

export const GROUP_CONTAINER_MAP = {
	videoPlayer: "yt-video-player-settings",
	"video-player": "yt-video-player-settings",
	"video-player-settings": "yt-video-player-settings",
	"yt-video-player-settings": "yt-video-player-settings",
	frameRemoval: "yt-frame-removal-settings",
	"frame-removal": "yt-frame-removal-settings",
	"frame-removal-settings": "yt-frame-removal-settings",
	"yt-frame-removal-settings": "yt-frame-removal-settings",
	distractionSettings: "yt-distraction-settings",
	"distraction-settings": "yt-distraction-settings",
	"yt-distraction-settings": "yt-distraction-settings",
	thumbnailTitleSettings: "yt-thumbnail-title-settings",
	"thumbnail-title-settings": "yt-thumbnail-title-settings",
	"yt-thumbnail-title-settings": "yt-thumbnail-title-settings",
	playlistManager: "yt-playlist-manager-settings",
	"playlist-manager": "yt-playlist-manager-settings",
	"yt-playlist-manager-settings": "yt-playlist-manager-settings",
	shadowResumeSettings: "yt-shadow-resume-settings",
	"shadow-resume-settings": "yt-shadow-resume-settings",
	"yt-shadow-resume-settings": "yt-shadow-resume-settings",
};

export const GROUP_FALLBACK_TITLES = {
	"yt-frame-removal-settings": "Feed & Card Filtering",
	"yt-distraction-settings": "Page Layout & Anti-Distraction",
	"yt-video-player-settings": "Video Player & Playback",
	"yt-thumbnail-title-settings": "Thumbnails, Titles & Links",
	"yt-playlist-manager-settings": "Watch Later / Library",
	"yt-shadow-resume-settings": "Shadow Resume",
};

export const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const ALLOWED_THUMBNAIL_HOSTS = new Set(["i.ytimg.com", "i9.ytimg.com"]);
export const ALLOWED_AVATAR_HOSTS = new Set(["yt3.ggpht.com", "yt3.googleusercontent.com"]);
export const MAX_THUMBNAIL_URL_LEN = 256;
export const DEFAULT_CHANNEL_FILTER_CATEGORIES = [
	{ id: "all", label: "All" },
	{ id: "live", label: "Live" },
	{ id: "streamed", label: "Streamed" },
	{ id: "upcoming", label: "Upcoming" },
	{ id: "shorts", label: "Shorts" },
	{ id: "members", label: "Members" },
	{ id: "watched", label: "Watched" },
	{ id: "posts", label: "Posts" },
	{ id: "mixes", label: "Mixes" },
	{ id: "duration", label: "Duration" },
	{ id: "keyword", label: "Keywords" },
];
export const VALID_CHANNEL_FILTER_IDS = new Set(DEFAULT_CHANNEL_FILTER_CATEGORIES.map((c) => c.id));
export const MAX_CHANNEL_RULES = 500;
export const MAX_SHADOW_RESUME_ENTRIES = 200;
export const MAX_SHADOW_COMPLETED_ENTRIES = 200;
export const VALID_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function isYouTubeUrl(urlStr) {
	if (!urlStr || typeof urlStr !== "string") return false;
	try {
		const parsed = new URL(urlStr);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
		const host = parsed.hostname.toLowerCase();
		return host === "youtube.com" || host === "www.youtube.com" || host === "m.youtube.com";
	} catch {
		return false;
	}
}

export function formatTime(seconds) {
	const num = Number(seconds);
	if (!Number.isFinite(num)) return "0:00";
	const total = Math.max(0, Math.floor(num));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const pad = (n) => String(n).padStart(2, "0");
	return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function isAllowedHttpsUrl(url, allowedHosts, maxLen = MAX_THUMBNAIL_URL_LEN) {
	if (typeof url !== "string" || !url || url.length > maxLen) return false;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:") return false;
		if (parsed.username || parsed.password || parsed.port) return false;
		return allowedHosts.has(parsed.hostname.toLowerCase());
	} catch {
		return false;
	}
}

export function isAllowedYouTubeThumbnailUrl(url) {
	return isAllowedHttpsUrl(url, ALLOWED_THUMBNAIL_HOSTS, MAX_THUMBNAIL_URL_LEN);
}

export function isAllowedChannelAvatarUrl(url) {
	return isAllowedHttpsUrl(url, ALLOWED_AVATAR_HOSTS, MAX_THUMBNAIL_URL_LEN);
}

export function parseFiniteNumber(raw) {
	if (typeof raw === "number") return Number.isFinite(raw) ? raw : Number.NaN;
	if (typeof raw === "string" && raw.trim() !== "") {
		const n = Number(raw);
		return Number.isFinite(n) ? n : Number.NaN;
	}
	return Number.NaN;
}

export function cloneSnapshot(value) {
	return typeof structuredClone === "function"
		? structuredClone(value)
		: JSON.parse(JSON.stringify(value));
}

export function createEchoSuppressionTracker(cleanupDelayMs = 2000) {
	const inFlightSigs = new Map();
	let pendingWrites = 0;
	let cleanupTimer = null;

	function clearCleanupTimer() {
		if (cleanupTimer !== null) {
			clearTimeout(cleanupTimer);
			cleanupTimer = null;
		}
	}

	function beginPending() {
		pendingWrites++;
	}

	function track(sig) {
		clearCleanupTimer();
		inFlightSigs.set(sig, (inFlightSigs.get(sig) || 0) + 1);
	}

	function untrack(sig) {
		const remaining = inFlightSigs.get(sig) || 0;
		if (remaining <= 1) {
			inFlightSigs.delete(sig);
		} else {
			inFlightSigs.set(sig, remaining - 1);
		}
	}

	function endPending() {
		pendingWrites = Math.max(0, pendingWrites - 1);
		if (pendingWrites === 0 && inFlightSigs.size > 0) {
			clearCleanupTimer();
			cleanupTimer = setTimeout(() => {
				cleanupTimer = null;
				if (pendingWrites === 0) {
					inFlightSigs.clear();
				}
			}, cleanupDelayMs);
		}
	}

	function consume(rawValue) {
		const sig = JSON.stringify(rawValue);
		const count = inFlightSigs.get(sig) || 0;
		if (count <= 0) return false;
		if (count === 1) {
			inFlightSigs.delete(sig);
		} else {
			inFlightSigs.set(sig, count - 1);
		}
		return true;
	}

	function getPendingCount() {
		return pendingWrites;
	}

	return {
		beginPending,
		track,
		untrack,
		endPending,
		consume,
		getPendingCount,
	};
}

export function openYouTubeVideo(videoId, currentTime) {
	const numTime = Number(currentTime);
	const t = Number.isFinite(numTime) ? Math.max(0, Math.floor(numTime)) : 0;
	const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&t=${t}s`;
	if (chrome?.tabs?.create) {
		chrome.tabs.create({ url });
	} else {
		window.open(url, "_blank", "noopener,noreferrer");
	}
}

export function createShowMoreButton(remaining, onClick) {
	const showMoreBtn = document.createElement("button");
	showMoreBtn.type = "button";
	showMoreBtn.className = "yt-done-action-btn yt-library-show-more-btn";
	showMoreBtn.textContent = `Show more (${remaining} remaining)`;
	showMoreBtn.addEventListener("click", onClick);
	return showMoreBtn;
}
