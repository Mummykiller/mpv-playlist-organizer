// popup/popup_youtube.js
// Isolated YouTube Tools UI controller ("extension within the extension").

const GROUP_CONTAINER_MAP = {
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

const GROUP_FALLBACK_TITLES = {
	"yt-frame-removal-settings": "Feed & Card Filtering",
	"yt-distraction-settings": "Page Layout & Anti-Distraction",
	"yt-video-player-settings": "Video Player & Playback",
	"yt-thumbnail-title-settings": "Thumbnails, Titles & Links",
	"yt-playlist-manager-settings": "Watch Later / Library",
	"yt-shadow-resume-settings": "Shadow Resume",
};

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_THUMBNAIL_HOSTS = new Set(["i.ytimg.com", "i9.ytimg.com"]);
const ALLOWED_AVATAR_HOSTS = new Set(["yt3.ggpht.com", "yt3.googleusercontent.com"]);
const MAX_THUMBNAIL_URL_LEN = 256;
const DEFAULT_CHANNEL_FILTER_CATEGORIES = [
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
const VALID_CHANNEL_FILTER_IDS = new Set(DEFAULT_CHANNEL_FILTER_CATEGORIES.map((c) => c.id));

function isYouTubeUrl(urlStr) {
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

function formatTime(seconds) {
	const num = Number(seconds);
	if (!Number.isFinite(num)) return "0:00";
	const total = Math.max(0, Math.floor(num));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const pad = (n) => String(n).padStart(2, "0");
	return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function isAllowedYouTubeThumbnailUrl(url) {
	if (typeof url !== "string" || !url || url.length > MAX_THUMBNAIL_URL_LEN) return false;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:") return false;
		if (parsed.username || parsed.password || parsed.port) return false;
		return ALLOWED_THUMBNAIL_HOSTS.has(parsed.hostname.toLowerCase());
	} catch {
		return false;
	}
}

function isAllowedChannelAvatarUrl(url) {
	if (typeof url !== "string" || !url || url.length > MAX_THUMBNAIL_URL_LEN) return false;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:") return false;
		if (parsed.username || parsed.password || parsed.port) return false;
		return ALLOWED_AVATAR_HOSTS.has(parsed.hostname.toLowerCase());
	} catch {
		return false;
	}
}

const MAX_CHANNEL_RULES = 500;
const MAX_SHADOW_RESUME_ENTRIES = 200;
const MAX_SHADOW_COMPLETED_ENTRIES = 200;
const VALID_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function parseFiniteNumber(raw) {
	if (typeof raw === "number") return Number.isFinite(raw) ? raw : Number.NaN;
	if (typeof raw === "string" && raw.trim() !== "") {
		const n = Number(raw);
		return Number.isFinite(n) ? n : Number.NaN;
	}
	return Number.NaN;
}

function normalizeChannelRulesMap(raw) {
	const out = {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
	let count = 0;
	for (const [k, rule] of Object.entries(raw)) {
		if (count >= MAX_CHANNEL_RULES) break;
		if (FORBIDDEN_KEYS.has(k) || !rule || typeof rule !== "object" || Array.isArray(rule)) continue;
		const exemptFilters = [
			...new Set(
				(Array.isArray(rule.exemptFilters) ? rule.exemptFilters : [])
					.map((f) => String(f || "").trim().toLowerCase())
					.filter((f) => VALID_CHANNEL_FILTER_IDS.has(f))
			),
		];
		if (exemptFilters.length === 0) continue;
		const key = String(rule.key || k).trim().slice(0, 128);
		if (!key || FORBIDDEN_KEYS.has(key)) continue;
		out[key] = {
			key,
			channelId: typeof rule.channelId === "string" ? rule.channelId.trim().slice(0, 128) : "",
			handle: typeof rule.handle === "string" ? rule.handle.trim().toLowerCase().slice(0, 128) : "",
			name: typeof rule.name === "string" ? rule.name.trim().slice(0, 128) : key,
			exemptFilters,
			source: rule.source === "subscription" ? "subscription" : "manual",
			updatedAt: Number(rule.updatedAt) || 0,
		};
		count++;
	}
	return out;
}

function normalizeSubscribedData(raw) {
	if (!raw || typeof raw !== "object") return { syncedAt: 0, channels: [] };
	const syncedAt = Number(raw.syncedAt) || 0;
	const rawList = Array.isArray(raw.channels) ? raw.channels : [];
	const channels = [];
	const seen = new Set();
	for (const ch of rawList) {
		if (!ch || typeof ch !== "object" || Array.isArray(ch)) continue;
		const channelId = typeof ch.channelId === "string" ? ch.channelId.trim() : "";
		const handle = typeof ch.handle === "string" ? ch.handle.trim().toLowerCase() : "";
		const name = typeof ch.name === "string" ? ch.name.trim() : "";
		const key = String(ch.key || channelId || handle || (name ? `name:${name.toLowerCase()}` : "")).trim();
		if (!key || FORBIDDEN_KEYS.has(key) || seen.has(key)) continue;
		seen.add(key);
		channels.push({
			key,
			channelId,
			handle,
			name: name || handle || channelId || key,
			avatar: isAllowedChannelAvatarUrl(ch.avatar) ? ch.avatar : "",
		});
	}
	return { syncedAt, channels };
}

function parseManualChannelInput(rawInput) {
	const cleaned = String(rawInput || "").replace(/\s+/g, " ").trim();
	if (!cleaned) return null;
	const handleMatch = cleaned.match(/@[A-Za-z0-9._-]+/);
	const idMatch = cleaned.match(/\bUC[A-Za-z0-9_-]{10,40}\b/);
	const handle = handleMatch ? handleMatch[0].toLowerCase() : "";
	const channelId = idMatch ? idMatch[0] : "";
	const name =
		handle && cleaned.toLowerCase() === handle
			? handle
			: channelId && cleaned === channelId
				? channelId
				: cleaned.replace(/^https?:\/\/(www\.)?youtube\.com\/?/i, "").trim() || handle || channelId;
	const key = channelId || handle || `name:${name.toLowerCase()}`;
	if (!key || FORBIDDEN_KEYS.has(key)) return null;
	return {
		key,
		channelId,
		handle,
		name: name.slice(0, 160),
	};
}

function normalizeLibraryEntries(rawLibrary) {
	if (!rawLibrary) return [];
	if (Array.isArray(rawLibrary)) {
		return rawLibrary
			.filter((item) => {
				if (!item || typeof item !== "object" || Array.isArray(item)) return false;
				const vid = String(item.id || item.videoId || "");
				return Boolean(vid) && !FORBIDDEN_KEYS.has(vid);
			})
			.map((item) => ({ ...item, id: String(item.id || item.videoId) }));
	}
	if (typeof rawLibrary === "object") {
		return Object.entries(rawLibrary)
			.filter(([key, item]) => {
				if (FORBIDDEN_KEYS.has(key)) return false;
				if (!item || typeof item !== "object" || Array.isArray(item)) return false;
				const vid = String(item.id || item.videoId || key);
				return Boolean(vid) && !FORBIDDEN_KEYS.has(vid);
			})
			.map(([key, item]) => ({ ...item, id: String(item.id || item.videoId || key) }));
	}
	return [];
}

function normalizeQualities(rawQualities) {
	if (!Array.isArray(rawQualities)) return [];
	return rawQualities.map((q) => {
		if (q && typeof q === "object") {
			const value = String(q.value ?? q.id ?? q.label ?? "");
			const label = String(q.label ?? q.name ?? value);
			return { value, label };
		}
		return { value: String(q), label: String(q) };
	});
}

function buildNormalizedGroup(groupId, rawGroup, rawItems) {
	const containerId =
		rawGroup?.containerId ||
		GROUP_CONTAINER_MAP[groupId] ||
		"yt-video-player-settings";
	const title =
		rawGroup?.title ||
		rawGroup?.label ||
		GROUP_FALLBACK_TITLES[containerId] ||
		"";
	const masterKey = rawGroup?.masterKey || null;
	const items = [...rawItems];
	if (masterKey && !items.some((it) => (it.key || it.id) === masterKey)) {
		items.unshift({
			key: masterKey,
			label: `Enable ${title || groupId}`,
			type: "toggle",
			isMaster: true,
		});
	}
	return {
		groupId,
		containerId,
		title,
		masterKey,
		items,
	};
}

function normalizeSchemaGroups(schema) {
	if (!schema) return [];
	if (Array.isArray(schema)) {
		return schema.map((group) => {
			const groupId = group.id || group.key || "";
			const rawItems = Array.isArray(group.controls)
				? group.controls
				: Array.isArray(group.items)
					? group.items
					: Array.isArray(group.settings)
						? group.settings
						: [];
			return buildNormalizedGroup(groupId, group, rawItems);
		});
	}
	if (typeof schema === "object") {
		return Object.entries(schema).map(([key, group]) => {
			if (Array.isArray(group)) {
				const containerId = GROUP_CONTAINER_MAP[key] || "yt-video-player-settings";
				return {
					groupId: key,
					containerId,
					title: GROUP_FALLBACK_TITLES[containerId] || key,
					masterKey: null,
					items: [...group],
				};
			}
			const groupId = group?.id || group?.key || key;
			const containerId =
				group?.containerId ||
				GROUP_CONTAINER_MAP[groupId] ||
				GROUP_CONTAINER_MAP[key] ||
				"yt-video-player-settings";
			const rawItems = Array.isArray(group?.controls)
				? group.controls
				: Array.isArray(group?.items)
					? group.items
					: Array.isArray(group?.settings)
						? group.settings
						: [];
			return buildNormalizedGroup(
				groupId,
				{
					...group,
					containerId,
					title: group?.title || group?.label || GROUP_FALLBACK_TITLES[containerId] || key,
				},
				rawItems
			);
		});
	}
	return [];
}

/**
 * Creates and initializes the YouTube Tools popup manager.
 * @param {object} ctx
 * @param {(text: string, isError?: boolean) => void} [ctx.showStatus]
 * @param {() => void} [ctx.onHideMpvView]
 * @param {() => void} [ctx.onRestoreMpvView]
 */
export function createYouTubeToolsManager(ctx = {}) {
	const { showStatus, onHideMpvView, onRestoreMpvView } = ctx;

	const tabButtons = document.querySelectorAll("#popup-extension-tabs .ext-tab-btn");
	const statusDot = document.getElementById("yt-tools-status-dot");
	const ytToolsView = document.getElementById("youtube-tools-view");
	const miniView = document.getElementById("mini-controller-view");
	const folderView = document.getElementById("folder-management-view");

	const masterEnableCheckbox = document.getElementById("yt-tools-master-enable");
	const peekHiddenBtn = document.getElementById("yt-peek-hidden-btn");
	const disabledNotice = document.getElementById("yt-tools-disabled-notice");
	const subviewButtons = document.querySelectorAll(".yt-subview-btn");
	const libraryPanel = document.getElementById("yt-tools-library-panel");
	const libraryListEl = document.getElementById("yt-library-list");
	const libraryEmptyEl = document.getElementById("yt-library-empty");
	let doneFolderEl = document.getElementById("yt-library-done-folder");
	if (!doneFolderEl && libraryPanel) {
		doneFolderEl = document.createElement("div");
		doneFolderEl.id = "yt-library-done-folder";
		doneFolderEl.className = "yt-done-folder";
		doneFolderEl.style.display = "none";
		libraryPanel.appendChild(doneFolderEl);
	}
	const settingsPanel = document.getElementById("yt-tools-settings-panel");
	const channelsPanel = document.getElementById("yt-tools-channels-panel");
	const channelsTabBtn = document.getElementById("yt-subview-tab-channels");
	const syncSubsBtn = document.getElementById("yt-sync-subs-btn");
	const syncSubsMetaEl = document.getElementById("yt-sync-subs-meta");
	const manualChannelInput = document.getElementById("yt-channel-manual-input");
	const manualChannelAddBtn = document.getElementById("yt-channel-manual-add-btn");
	const channelSearchInput = document.getElementById("yt-channel-search-input");
	const channelFilterPills = document.querySelectorAll(".yt-channel-filter-pill");
	const channelsListEl = document.getElementById("yt-channels-list");
	const channelsEmptyEl = document.getElementById("yt-channels-empty");

	let activeExtTab = "mpv";
	let activeSubview = "library";
	let currentEnabled = false;
	let currentPeekHidden = false;
	let currentSettings = {};
	let currentLibraryRaw = null;
	let currentShadowResumeRaw = null;
	let currentShadowResumeCounts = { active: 0, completed: 0 };
	let shadowResumeStorageSeq = 0;
	let shadowResumeCountEl = null;
	let shadowResumeClearCompletedBtn = null;
	let shadowResumeClearBtn = null;
	let recentShadowSummaryEl = null;
	let recentShadowListEl = null;
	let currentChannelRules = {};
	let currentSubscribed = { syncedAt: 0, channels: [] };
	let channelSearchQuery = "";
	let channelListFilter = "all";
	const CHANNELS_PAGE_SIZE = 50;
	let channelsVisibleLimit = CHANNELS_PAGE_SIZE;
	let channelRulesWriteQueue = Promise.resolve();
	const inFlightChannelRulesSigs = new Map();
	let pendingChannelRulesWrites = 0;
	let inFlightChannelRulesCleanupTimer = null;
	let channelRulesWriteSeq = 0;
	let isSyncingSubscriptions = false;
	let renderedControls = [];
	let collapsedUpdaters = [];
	let doneFolderExpanded = false;
	const ACTIVE_PAGE_SIZE = 50;
	let activeVisibleLimit = ACTIVE_PAGE_SIZE;
	const DONE_PAGE_SIZE = 50;
	let doneVisibleLimit = DONE_PAGE_SIZE;
	let lastActiveEntries = [];
	let lastDoneEntries = [];
	let clearAllConfirmTimer = null;
	let userSwitchedExtTab = false;
	let pendingSettingWrites = 0;
	const inFlightSettingsSigs = new Map();
	let inFlightSigCleanupTimer = null;
	let settingsWriteQueue = Promise.resolve();
	let libraryWriteQueue = Promise.resolve();
	const selectedDoneIds = new Set();
	const pendingTextFlushes = new Set();
	let flushListenersBound = false;

	function flushPendingTextWrites() {
		for (const flushFn of [...pendingTextFlushes]) {
			flushFn();
		}
	}

	function getMergedSettings(stored) {
		const defaults =
			globalThis.SHINKU_YT_DEFAULTS && typeof globalThis.SHINKU_YT_DEFAULTS === "object"
				? globalThis.SHINKU_YT_DEFAULTS
				: {};
		const merged = {};
		const src = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
		for (const cat of new Set([...Object.keys(defaults), ...Object.keys(src)])) {
			if (FORBIDDEN_KEYS.has(cat)) continue;
			const defVal = defaults[cat];
			const rawSrcVal = Object.prototype.hasOwnProperty.call(src, cat) ? src[cat] : undefined;
			const srcVal = rawSrcVal && typeof rawSrcVal === "object" && !Array.isArray(rawSrcVal) ? rawSrcVal : null;
			if (defVal && typeof defVal === "object" && !Array.isArray(defVal)) {
				const catObj = { ...defVal };
				if (srcVal) {
					for (const key of Object.keys(srcVal)) {
						if (FORBIDDEN_KEYS.has(key)) continue;
						if (srcVal[key] !== undefined) {
							catObj[key] = srcVal[key];
						}
					}
				}
				if (
					cat === "video-player-settings" &&
					Object.prototype.hasOwnProperty.call(catObj, "Video-settings")
				) {
					if (srcVal?.["video-settings"] === undefined) {
						catObj["video-settings"] = catObj["Video-settings"];
					}
					delete catObj["Video-settings"];
				}
				merged[cat] = catObj;
			} else if (srcVal) {
				const cleanCat = {};
				for (const key of Object.keys(srcVal)) {
					if (FORBIDDEN_KEYS.has(key)) continue;
					if (srcVal[key] !== undefined) {
						cleanCat[key] = srcVal[key];
					}
				}
				merged[cat] = cleanCat;
			} else {
				merged[cat] = rawSrcVal !== undefined ? rawSrcVal : defVal;
			}
		}
		return merged;
	}

	function setSelectValueSafe(selectEl, groupId, key, rawVal) {
		const options = Array.from(selectEl.options || []);
		if (options.length === 0) return;
		const strVal = rawVal !== undefined && rawVal !== null ? String(rawVal) : "";
		if (options.some((opt) => opt.value === strVal)) {
			selectEl.value = strVal;
			return;
		}
		const defaultVal =
			groupId && globalThis.SHINKU_YT_DEFAULTS?.[groupId]?.[key] !== undefined
				? String(globalThis.SHINKU_YT_DEFAULTS[groupId][key])
				: "";
		if (defaultVal && options.some((opt) => opt.value === defaultVal)) {
			selectEl.value = defaultVal;
		} else {
			selectEl.value = options[0].value;
		}
	}

	function getSettingValue(groupId, key) {
		if (groupId && currentSettings[groupId] && typeof currentSettings[groupId] === "object") {
			return currentSettings[groupId][key];
		}
		return currentSettings[key];
	}

	function updateEnabledUI(enabled) {
		currentEnabled = Boolean(enabled);
		if (masterEnableCheckbox) {
			masterEnableCheckbox.checked = currentEnabled;
		}
		if (statusDot) {
			statusDot.classList.toggle("enabled", currentEnabled);
			statusDot.title = currentEnabled ? "YouTube Tools Enabled" : "YouTube Tools Disabled";
		}
		if (disabledNotice) {
			disabledNotice.style.display = currentEnabled ? "none" : "block";
		}
		updatePeekHiddenUI();
	}

	function updatePeekHiddenUI() {
		if (!peekHiddenBtn) return;
		const active = Boolean(currentEnabled && currentPeekHidden);
		peekHiddenBtn.disabled = !currentEnabled;
		peekHiddenBtn.classList.toggle("active", active);
		peekHiddenBtn.setAttribute("aria-pressed", String(active));
		peekHiddenBtn.textContent = active ? "Peek Hidden: ON" : "Peek Hidden";
	}

	function resetPopupScrollTop() {
		const scrollable =
			document.getElementById("scrollable-content") ||
			document.scrollingElement ||
			document.body;
		if (scrollable) {
			scrollable.scrollTop = 0;
		}
	}

	function switchExtTab(tab, { persist = true, skipRestoreIfAlreadyMpv = false } = {}) {
		if (tab !== "mpv" && tab !== "yt") return;
		const prevTab = activeExtTab;
		activeExtTab = tab;

		if (persist && chrome?.storage?.local?.set) {
			chrome.storage.local
				.set({ popupActiveExtTab: tab })
				.catch((err) => console.debug("[YT Tools] Failed to save popupActiveExtTab:", err));
		}

		tabButtons.forEach((btn) => {
			const isActive = btn.dataset.extTab === tab;
			btn.classList.toggle("active", isActive);
			btn.setAttribute("aria-selected", String(isActive));
			btn.tabIndex = isActive ? 0 : -1;
		});

		const setupBanner = document.getElementById("native-host-setup-banner");
		if (setupBanner) {
			setupBanner.classList.toggle("hidden-by-yt-tab", tab === "yt");
		}

		if (tab === "yt") {
			if (typeof onHideMpvView === "function") {
				onHideMpvView();
			} else {
				if (miniView) miniView.style.display = "none";
				if (folderView) folderView.style.display = "none";
			}
			if (ytToolsView) ytToolsView.style.display = "flex";
		} else {
			if (ytToolsView) ytToolsView.style.display = "none";
			if (!(skipRestoreIfAlreadyMpv && prevTab === "mpv") && typeof onRestoreMpvView === "function") {
				onRestoreMpvView();
			}
		}
		resetPopupScrollTop();
	}

	function switchSubview(subview, { persist = true } = {}) {
		if (subview !== "library" && subview !== "channels" && subview !== "settings") return;
		activeSubview = subview;

		if (persist && chrome?.storage?.local?.set) {
			chrome.storage.local
				.set({ popupYtSubview: subview })
				.catch((err) => console.debug("[YT Tools] Failed to save popupYtSubview:", err));
		}

		subviewButtons.forEach((btn) => {
			const isActive = btn.dataset.ytSubview === subview;
			btn.classList.toggle("active", isActive);
			btn.setAttribute("aria-selected", String(isActive));
			btn.tabIndex = isActive ? 0 : -1;
		});

		if (libraryPanel) libraryPanel.style.display = subview === "library" ? "block" : "none";
		if (channelsPanel) channelsPanel.style.display = subview === "channels" ? "flex" : "none";
		if (settingsPanel) settingsPanel.style.display = subview === "settings" ? "flex" : "none";
		resetPopupScrollTop();
	}

	function removeLibraryItems(videoIds, successMessage, triggerBtn = null) {
		const idSet = new Set(
			Array.from(videoIds, (id) => String(id)).filter((id) => id && !FORBIDDEN_KEYS.has(id))
		);
		if (idSet.size === 0) return Promise.resolve();

		const wasDisabled = triggerBtn ? triggerBtn.disabled : false;
		if (triggerBtn) {
			triggerBtn.disabled = true;
		}

		const nextTask = libraryWriteQueue.then(async () => {
			try {
				const response = await chrome.runtime.sendMessage({
					action: "shinku_yt_library_mutate",
					op: "delete",
					videoIds: [...idSet],
				});
				if (!response || response.success === false) {
					throw new Error(response?.error || "Failed to remove video from YouTube Library.");
				}
				for (const id of idSet) {
					selectedDoneIds.delete(id);
				}
				const removedCount =
					typeof response.removedCount === "number" && Number.isFinite(response.removedCount)
						? response.removedCount
						: idSet.size;
				const msg =
					typeof successMessage === "function"
						? successMessage(removedCount)
						: successMessage || `Removed ${removedCount} video${removedCount === 1 ? "" : "s"} from YouTube Library.`;
				showStatus?.(msg);
			} catch (err) {
				showStatus?.(`Failed to remove video: ${err.message}`, true);
			} finally {
				if (triggerBtn) {
					triggerBtn.disabled = wasDisabled;
				}
			}
		});
		libraryWriteQueue = nextTask.catch(() => {});
		return nextTask;
	}

	async function removeLibraryItem(videoId, triggerBtn = null) {
		return removeLibraryItems(
			[videoId],
			(count) =>
				count === 1
					? "Removed video from YouTube Library."
					: `Removed ${count} video${count === 1 ? "" : "s"} from YouTube Library.`,
			triggerBtn
		);
	}

	function openYouTubeVideo(videoId, currentTime) {
		const numTime = Number(currentTime);
		const t = Number.isFinite(numTime) ? Math.max(0, Math.floor(numTime)) : 0;
		const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&t=${t}s`;
		if (chrome?.tabs?.create) {
			chrome.tabs.create({ url });
		} else {
			window.open(url, "_blank", "noopener,noreferrer");
		}
	}

	function createLibraryCard(item, { selectable = false, onSelectionChange = null } = {}) {
		const videoId = item.id;
		const title = String(item.title || `YouTube Video (${videoId})`);
		const uploader = String(item.uploader || item.channel || item.author || "Unknown channel");
		const currentTime = Math.max(0, Number(item.currentTime) || 0);
		const duration = Math.max(0, Number(item.duration) || 0);
		const pct = item.done
			? 100
			: duration > 0
				? Math.min(100, Math.max(0, (currentTime / duration) * 100))
				: Math.min(100, Math.max(0, Number(item.progress) || 0));

		const card = document.createElement("div");
		card.className = item.done ? "yt-library-card yt-done-card" : "yt-library-card";
		card.title = item.done ? "Open video from start" : "Open video at saved timestamp";

		if (selectable) {
			const checkbox = document.createElement("input");
			checkbox.type = "checkbox";
			checkbox.className = "yt-done-select-checkbox";
			checkbox.checked = selectedDoneIds.has(videoId);
			checkbox.setAttribute("aria-label", `Select ${title}`);
			checkbox.addEventListener("click", (e) => {
				e.stopPropagation();
			});
			checkbox.addEventListener("change", () => {
				if (checkbox.checked) {
					selectedDoneIds.add(videoId);
				} else {
					selectedDoneIds.delete(videoId);
				}
				onSelectionChange?.();
			});
			card.appendChild(checkbox);
		}

		const thumbWrap = document.createElement("div");
		thumbWrap.className = "yt-lib-thumb-wrap";
		const thumbUrl = isAllowedYouTubeThumbnailUrl(item.thumbnail)
			? item.thumbnail
			: `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/mqdefault.jpg`;
		const img = document.createElement("img");
		img.className = "yt-lib-thumb";
		img.src = thumbUrl;
		img.alt = "";
		img.loading = "lazy";
		thumbWrap.appendChild(img);

		const info = document.createElement("div");
		info.className = "yt-lib-info";

		const titleEl = document.createElement("div");
		titleEl.className = "yt-lib-title";
		titleEl.textContent = title;

		const uploaderEl = document.createElement("div");
		uploaderEl.className = "yt-lib-uploader";
		uploaderEl.textContent = uploader;

		const metaRow = document.createElement("div");
		metaRow.className = "yt-lib-meta";
		const timeEl = document.createElement("span");
		timeEl.className = "yt-lib-time";
		timeEl.textContent =
			duration > 0 ? `${formatTime(currentTime)} / ${formatTime(duration)}` : formatTime(currentTime);
		metaRow.appendChild(timeEl);

		const progressTrack = document.createElement("div");
		progressTrack.className = "yt-lib-progress-track";
		const progressFill = document.createElement("div");
		progressFill.className = "yt-lib-progress-fill";
		progressFill.style.width = `${pct.toFixed(1)}%`;
		progressTrack.appendChild(progressFill);

		info.append(titleEl, uploaderEl, metaRow, progressTrack);

		const cardMain = document.createElement("div");
		cardMain.className = "yt-library-card-main";
		cardMain.setAttribute("role", "button");
		cardMain.tabIndex = 0;
		cardMain.setAttribute(
			"aria-label",
			item.done ? `Open ${title} from start` : `Open ${title} at saved timestamp`
		);
		cardMain.style.display = "flex";
		cardMain.style.alignItems = "center";
		cardMain.style.gap = "10px";
		cardMain.style.flex = "1";
		cardMain.style.minWidth = "0";
		cardMain.style.cursor = "pointer";
		const openCardVideo = () => openYouTubeVideo(videoId, item.done ? 0 : currentTime);
		cardMain.addEventListener("click", openCardVideo);
		cardMain.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				openCardVideo();
			}
		});
		cardMain.append(thumbWrap, info);

		const removeBtn = document.createElement("button");
		removeBtn.type = "button";
		removeBtn.className = "yt-lib-remove-btn";
		removeBtn.title = "Remove from library";
		removeBtn.setAttribute("aria-label", `Remove ${title} from library`);
		removeBtn.textContent = "×";
		removeBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			removeLibraryItem(videoId, removeBtn);
		});

		card.append(cardMain, removeBtn);
		return card;
	}

	function renderDoneFolder(doneEntries) {
		if (!doneFolderEl) return;
		if (clearAllConfirmTimer !== null) {
			clearTimeout(clearAllConfirmTimer);
			clearAllConfirmTimer = null;
		}
		doneFolderEl.replaceChildren();

		if (doneEntries.length === 0) {
			doneFolderEl.style.display = "none";
			return;
		}

		doneFolderEl.style.display = "flex";

		const headerBtn = document.createElement("button");
		headerBtn.type = "button";
		headerBtn.className = "yt-done-folder-header";
		headerBtn.setAttribute("aria-expanded", String(doneFolderExpanded));

		const titleWrap = document.createElement("span");
		titleWrap.className = "yt-done-folder-title-wrap";

		const chevron = document.createElement("span");
		chevron.className = "yt-done-folder-chevron";
		chevron.textContent = doneFolderExpanded ? "▾" : "▸";

		const label = document.createElement("span");
		label.textContent = "Done";

		titleWrap.append(chevron, label);

		const countBadge = document.createElement("span");
		countBadge.className = "yt-done-folder-count";
		countBadge.textContent = String(doneEntries.length);

		headerBtn.append(titleWrap, countBadge);
		headerBtn.addEventListener("click", () => {
			doneFolderExpanded = !doneFolderExpanded;
			renderDoneFolder(lastDoneEntries);
		});

		doneFolderEl.appendChild(headerBtn);

		if (!doneFolderExpanded) {
			return;
		}

		const toolbar = document.createElement("div");
		toolbar.className = "yt-done-folder-toolbar";

		const selectAllLabel = document.createElement("label");
		selectAllLabel.className = "yt-done-select-all-label";
		const selectAllCb = document.createElement("input");
		selectAllCb.type = "checkbox";
		selectAllCb.id = "yt-done-select-all";
		const selectAllText = document.createElement("span");
		selectAllText.textContent = "Select all";
		selectAllLabel.append(selectAllCb, selectAllText);

		const actionsWrap = document.createElement("div");
		actionsWrap.className = "yt-done-folder-actions";

		const clearSelectedBtn = document.createElement("button");
		clearSelectedBtn.type = "button";
		clearSelectedBtn.id = "yt-done-clear-selected";
		clearSelectedBtn.className = "yt-done-action-btn";

		const clearAllBtn = document.createElement("button");
		clearAllBtn.type = "button";
		clearAllBtn.id = "yt-done-clear-all";
		clearAllBtn.className = "yt-done-action-btn";
		clearAllBtn.textContent = "Clear Folder";

		function syncDoneToolbarState() {
			const selectedCount = doneEntries.filter((it) => selectedDoneIds.has(it.id)).length;
			selectAllCb.checked = selectedCount > 0 && selectedCount === doneEntries.length;
			selectAllCb.indeterminate = selectedCount > 0 && selectedCount < doneEntries.length;
			clearSelectedBtn.disabled = selectedCount === 0;
			clearSelectedBtn.textContent =
				selectedCount > 0 ? `Clear Selected (${selectedCount})` : "Clear Selected";
		}

		const visibleDoneEntries = doneEntries.slice(0, doneVisibleLimit);

		selectAllCb.addEventListener("change", () => {
			if (selectAllCb.checked) {
				for (const it of doneEntries) {
					selectedDoneIds.add(it.id);
				}
			} else {
				for (const it of doneEntries) {
					selectedDoneIds.delete(it.id);
				}
			}
			const checkboxes = listEl.querySelectorAll(".yt-done-select-checkbox");
			checkboxes.forEach((cb, idx) => {
				if (visibleDoneEntries[idx]) {
					cb.checked = selectedDoneIds.has(visibleDoneEntries[idx].id);
				}
			});
			syncDoneToolbarState();
		});

		clearSelectedBtn.addEventListener("click", () => {
			const toRemove = doneEntries.filter((it) => selectedDoneIds.has(it.id)).map((it) => it.id);
			removeLibraryItems(
				toRemove,
				(count) => `Cleared ${count} selected video${count === 1 ? "" : "s"} from Done.`,
				clearSelectedBtn
			).finally(() => {
				if (clearSelectedBtn.isConnected) {
					syncDoneToolbarState();
				}
			});
		});

		let clearAllArmed = false;
		clearAllBtn.addEventListener("click", () => {
			if (!clearAllArmed) {
				clearAllArmed = true;
				clearAllBtn.textContent = "Confirm Clear?";
				clearAllBtn.classList.add("is-confirming");
				if (clearAllConfirmTimer !== null) {
					clearTimeout(clearAllConfirmTimer);
				}
				clearAllConfirmTimer = setTimeout(() => {
					clearAllConfirmTimer = null;
					clearAllArmed = false;
					clearAllBtn.textContent = "Clear Folder";
					clearAllBtn.classList.remove("is-confirming");
				}, 4000);
				return;
			}
			if (clearAllConfirmTimer !== null) {
				clearTimeout(clearAllConfirmTimer);
				clearAllConfirmTimer = null;
			}
			clearAllArmed = false;
			clearAllBtn.textContent = "Clear Folder";
			clearAllBtn.classList.remove("is-confirming");
			const toRemove = doneEntries.map((it) => it.id);
			removeLibraryItems(
				toRemove,
				(count) => `Cleared all ${count} video${count === 1 ? "" : "s"} from Done.`,
				clearAllBtn
			);
		});

		actionsWrap.append(clearSelectedBtn, clearAllBtn);
		toolbar.append(selectAllLabel, actionsWrap);
		doneFolderEl.appendChild(toolbar);

		const listEl = document.createElement("div");
		listEl.className = "yt-done-folder-list";
		for (const item of visibleDoneEntries) {
			listEl.appendChild(
				createLibraryCard(item, {
					selectable: true,
					onSelectionChange: syncDoneToolbarState,
				})
			);
		}
		const remaining = doneEntries.length - visibleDoneEntries.length;
		if (remaining > 0) {
			const showMoreBtn = document.createElement("button");
			showMoreBtn.type = "button";
			showMoreBtn.className = "yt-done-action-btn yt-library-show-more-btn";
			showMoreBtn.textContent = `Show more (${remaining} remaining)`;
			showMoreBtn.addEventListener("click", () => {
				doneVisibleLimit += DONE_PAGE_SIZE;
				renderDoneFolder(lastDoneEntries);
			});
			listEl.appendChild(showMoreBtn);
		}
		doneFolderEl.appendChild(listEl);
		syncDoneToolbarState();
	}

	function renderActiveCards(activeEntries, doneCount) {
		if (!libraryListEl || !libraryEmptyEl) return;
		libraryListEl.replaceChildren();

		if (activeEntries.length === 0) {
			libraryListEl.style.display = "none";
			libraryEmptyEl.style.display = doneCount === 0 ? "block" : "none";
			return;
		}

		libraryListEl.style.display = "flex";
		libraryEmptyEl.style.display = "none";

		const visibleEntries = activeEntries.slice(0, activeVisibleLimit);
		for (const item of visibleEntries) {
			libraryListEl.appendChild(createLibraryCard(item));
		}

		const remaining = activeEntries.length - visibleEntries.length;
		if (remaining > 0) {
			const showMoreBtn = document.createElement("button");
			showMoreBtn.type = "button";
			showMoreBtn.className = "yt-done-action-btn yt-library-show-more-btn";
			showMoreBtn.textContent = `Show more (${remaining} remaining)`;
			showMoreBtn.addEventListener("click", () => {
				activeVisibleLimit += ACTIVE_PAGE_SIZE;
				renderActiveCards(lastActiveEntries, lastDoneEntries.length);
			});
			libraryListEl.appendChild(showMoreBtn);
		}
	}

	function renderLibrary(rawLibrary) {
		currentLibraryRaw = rawLibrary;
		if (!libraryListEl || !libraryEmptyEl) return;

		const entries = normalizeLibraryEntries(rawLibrary);
		const activeEntries = entries.filter((item) => !item.done);
		const doneEntries = entries.filter((item) => Boolean(item.done));

		activeEntries.sort((a, b) => {
			const ta = Number(a.updatedAt || a.lastWatched || a.timestamp || 0);
			const tb = Number(b.updatedAt || b.lastWatched || b.timestamp || 0);
			return tb - ta;
		});

		doneEntries.sort((a, b) => {
			const ta = Number(a.doneAt || a.updatedAt || a.lastWatched || a.timestamp || 0);
			const tb = Number(b.doneAt || b.updatedAt || b.lastWatched || b.timestamp || 0);
			return tb - ta;
		});

		const doneIdSet = new Set(doneEntries.map((it) => it.id));
		for (const id of [...selectedDoneIds]) {
			if (!doneIdSet.has(id)) {
				selectedDoneIds.delete(id);
			}
		}

		lastActiveEntries = activeEntries;
		lastDoneEntries = doneEntries;

		renderActiveCards(activeEntries, doneEntries.length);
		renderDoneFolder(doneEntries);
	}

	function getChannelFilterCategories() {
		const raw = globalThis.SHINKU_YT_CHANNEL_FILTER_CATEGORIES;
		if (Array.isArray(raw) && raw.length > 0) {
			return raw;
		}
		return DEFAULT_CHANNEL_FILTER_CATEGORIES;
	}

	function saveChannelRules(nextRules) {
		const prevRules = currentChannelRules;
		const normalized = normalizeChannelRulesMap(nextRules);
		currentChannelRules = normalized;
		renderChannelsPanel();

		const mySeq = ++channelRulesWriteSeq;
		const snapshot =
			typeof structuredClone === "function"
				? structuredClone(normalized)
				: JSON.parse(JSON.stringify(normalized));
		const sig = JSON.stringify(snapshot);
		pendingChannelRulesWrites++;

		const nextWrite = channelRulesWriteQueue.then(async () => {
			if (inFlightChannelRulesCleanupTimer !== null) {
				clearTimeout(inFlightChannelRulesCleanupTimer);
				inFlightChannelRulesCleanupTimer = null;
			}
			inFlightChannelRulesSigs.set(sig, (inFlightChannelRulesSigs.get(sig) || 0) + 1);
			try {
				await chrome.storage.local.set({ shinkuChannelFilterRules: snapshot });
			} catch (err) {
				const rem = inFlightChannelRulesSigs.get(sig) || 0;
				if (rem <= 1) inFlightChannelRulesSigs.delete(sig);
				else inFlightChannelRulesSigs.set(sig, rem - 1);
				if (mySeq === channelRulesWriteSeq) {
					currentChannelRules = prevRules;
					renderChannelsPanel();
				}
				showStatus?.(`Failed to save channel filter rules: ${err.message}`, true);
			} finally {
				pendingChannelRulesWrites = Math.max(0, pendingChannelRulesWrites - 1);
				if (pendingChannelRulesWrites === 0 && inFlightChannelRulesSigs.size > 0) {
					inFlightChannelRulesCleanupTimer = setTimeout(() => {
						inFlightChannelRulesCleanupTimer = null;
						if (pendingChannelRulesWrites === 0) {
							inFlightChannelRulesSigs.clear();
						}
					}, 2000);
				}
			}
		});
		channelRulesWriteQueue = nextWrite.catch(() => {});
		return nextWrite;
	}

	function findMatchingRuleKey(row) {
		if (Object.prototype.hasOwnProperty.call(currentChannelRules, row.key)) {
			return row.key;
		}
		const lowerId = (row.channelId || "").toLowerCase();
		const lowerHandle = (row.handle || "").toLowerCase();
		const lowerName = (row.name || "").toLowerCase();
		for (const [k, rule] of Object.entries(currentChannelRules)) {
			if (lowerId && rule.channelId && rule.channelId.toLowerCase() === lowerId) return k;
			if (lowerHandle && rule.handle && rule.handle.toLowerCase() === lowerHandle) return k;
			if (lowerName && rule.name && rule.name.toLowerCase() === lowerName) return k;
		}
		return null;
	}

	function getMergedChannelRows() {
		const rows = [];
		const matchedRuleKeys = new Set();

		for (const sub of currentSubscribed.channels) {
			const ruleKey = findMatchingRuleKey(sub);
			if (ruleKey) matchedRuleKeys.add(ruleKey);
			rows.push({
				key: ruleKey || sub.key,
				channelId: sub.channelId || (ruleKey ? currentChannelRules[ruleKey].channelId : ""),
				handle: sub.handle || (ruleKey ? currentChannelRules[ruleKey].handle : ""),
				name: sub.name || (ruleKey ? currentChannelRules[ruleKey].name : sub.key),
				avatar: sub.avatar || "",
				isSubscribed: true,
				rule: ruleKey ? currentChannelRules[ruleKey] : null,
			});
		}

		for (const [k, rule] of Object.entries(currentChannelRules)) {
			if (matchedRuleKeys.has(k)) continue;
			rows.push({
				key: k,
				channelId: rule.channelId || "",
				handle: rule.handle || "",
				name: rule.name || rule.handle || rule.channelId || k,
				avatar: "",
				isSubscribed: false,
				rule,
			});
		}

		rows.sort((a, b) => {
			const aProt = a.rule ? 1 : 0;
			const bProt = b.rule ? 1 : 0;
			if (aProt !== bProt) return bProt - aProt;
			return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
		});

		return rows;
	}

	function setChannelProtection(row, enabled, customFilters = null) {
		const nextRules = { ...currentChannelRules };
		const existingKey = findMatchingRuleKey(row) || row.key;
		if (!enabled) {
			delete nextRules[existingKey];
			saveChannelRules(nextRules);
			return;
		}
		const filters =
			Array.isArray(customFilters) && customFilters.length > 0 ? customFilters : ["all"];
		nextRules[existingKey] = {
			key: existingKey,
			channelId: row.channelId || "",
			handle: row.handle || "",
			name: row.name || row.handle || row.channelId || existingKey,
			exemptFilters: filters,
			source: row.isSubscribed ? "subscription" : "manual",
			updatedAt: Date.now(),
		};
		saveChannelRules(nextRules);
	}

	function toggleChannelFilterChip(row, categoryId) {
		const existingKey = findMatchingRuleKey(row) || row.key;
		const existingRule = currentChannelRules[existingKey];
		if (!existingRule) {
			setChannelProtection(row, true, [categoryId]);
			return;
		}
		const current = Array.isArray(existingRule.exemptFilters) ? existingRule.exemptFilters : ["all"];
		let nextFilters;
		if (categoryId === "all") {
			nextFilters = ["all"];
		} else if (current.includes("all")) {
			// Switching from "All" to a specific filter selects that filter to start customizing
			nextFilters = [categoryId];
		} else if (current.includes(categoryId)) {
			nextFilters = current.filter((id) => id !== categoryId);
			if (nextFilters.length === 0) {
				setChannelProtection(row, false);
				return;
			}
		} else {
			nextFilters = [...current, categoryId];
		}
		setChannelProtection(row, true, nextFilters);
	}

	function updateChannelsTabBadge() {
		const protectedCount = Object.keys(currentChannelRules).length;
		if (channelsTabBtn) {
			channelsTabBtn.textContent = protectedCount > 0 ? `Channels (${protectedCount})` : "Channels";
		}
		const subCount = currentSubscribed.channels.length;
		channelFilterPills.forEach((pill) => {
			const mode = pill.dataset.channelFilter;
			if (mode === "protected") {
				pill.textContent = `Protected (${protectedCount})`;
			} else if (mode === "subscribed") {
				pill.textContent = `Subscribed (${subCount})`;
			} else if (mode === "all") {
				pill.textContent = "All";
			}
			pill.classList.toggle("active", mode === channelListFilter);
		});
		if (syncSubsMetaEl) {
			if (currentSubscribed.syncedAt > 0) {
				const count = currentSubscribed.channels.length;
				syncSubsMetaEl.textContent = `${count} subscription${count === 1 ? "" : "s"} synced`;
			} else {
				syncSubsMetaEl.textContent = "Not synced yet";
			}
		}
	}

	function renderChannelsPanel() {
		updateChannelsTabBadge();
		if (!channelsListEl || !channelsEmptyEl) return;
		channelsListEl.replaceChildren();

		const allRows = getMergedChannelRows();
		const q = channelSearchQuery.trim().toLowerCase();
		const filtered = allRows.filter((row) => {
			if (channelListFilter === "protected" && !row.rule) return false;
			if (channelListFilter === "subscribed" && !row.isSubscribed) return false;
			if (q) {
				const hay = `${row.name} ${row.handle} ${row.channelId}`.toLowerCase();
				if (!hay.includes(q)) return false;
			}
			return true;
		});

		if (filtered.length === 0) {
			channelsListEl.style.display = "none";
			channelsEmptyEl.style.display = "block";
			if (allRows.length > 0) {
				channelsEmptyEl.textContent =
					channelListFilter === "protected"
						? "No filter-proofed channels yet. Switch to All or Subscribed to protect channels."
						: "No channels match your search.";
			} else {
				channelsEmptyEl.textContent =
					"No channels yet. Click Sync Subscriptions with a YouTube tab open, or add a @handle or channel name above.";
			}
			return;
		}

		channelsListEl.style.display = "flex";
		channelsEmptyEl.style.display = "none";

		const categories = getChannelFilterCategories();
		const visibleRows = filtered.slice(0, channelsVisibleLimit);

		for (const row of visibleRows) {
			const isProtected = Boolean(row.rule);
			const card = document.createElement("div");
			card.className = isProtected ? "yt-channel-card is-protected" : "yt-channel-card";

			const topRow = document.createElement("div");
			topRow.className = "yt-channel-card-top";

			const info = document.createElement("div");
			info.className = "yt-channel-info";

			const nameEl = document.createElement("div");
			nameEl.className = "yt-channel-name";
			nameEl.textContent = row.name;

			const subMeta = document.createElement("div");
			subMeta.className = "yt-channel-submeta";
			const parts = [];
			if (row.handle && row.handle.toLowerCase() !== row.name.toLowerCase()) {
				parts.push(row.handle);
			}
			parts.push(row.isSubscribed ? "Subscribed" : "Manual");
			subMeta.textContent = parts.join(" · ");

			info.append(nameEl, subMeta);

			const actions = document.createElement("div");
			actions.className = "yt-channel-actions";

			const switchLabel = document.createElement("label");
			switchLabel.className = "yt-toggle-switch yt-channel-toggle";
			switchLabel.title = isProtected ? "Disable filter-proofing" : "Enable filter-proofing";
			const toggleInput = document.createElement("input");
			toggleInput.type = "checkbox";
			toggleInput.checked = isProtected;
			toggleInput.setAttribute("aria-label", `Filter-proof ${row.name}`);
			toggleInput.addEventListener("change", () => {
				setChannelProtection(row, toggleInput.checked);
			});
			const slider = document.createElement("span");
			slider.className = "yt-toggle-slider";
			switchLabel.append(toggleInput, slider);
			actions.appendChild(switchLabel);

			if (!row.isSubscribed) {
				const removeBtn = document.createElement("button");
				removeBtn.type = "button";
				removeBtn.className = "yt-lib-remove-btn";
				removeBtn.title = "Remove manual channel";
				removeBtn.setAttribute("aria-label", `Remove ${row.name}`);
				removeBtn.textContent = "×";
				removeBtn.addEventListener("click", () => {
					setChannelProtection(row, false);
				});
				actions.appendChild(removeBtn);
			}

			topRow.append(info, actions);
			card.appendChild(topRow);

			if (isProtected) {
				const chipsWrap = document.createElement("div");
				chipsWrap.className = "yt-channel-chips";
				const activeSet = new Set(row.rule.exemptFilters || ["all"]);
				const isAll = activeSet.has("all");

				for (const cat of categories) {
					const chip = document.createElement("button");
					chip.type = "button";
					const isActive = cat.id === "all" ? isAll : !isAll && activeSet.has(cat.id);
					chip.className = isActive ? "yt-channel-chip active" : "yt-channel-chip";
					chip.textContent = cat.label;
					chip.setAttribute("aria-pressed", String(isActive));
					chip.addEventListener("click", () => {
						toggleChannelFilterChip(row, cat.id);
					});
					chipsWrap.appendChild(chip);
				}
				card.appendChild(chipsWrap);
			}

			channelsListEl.appendChild(card);
		}

		const remaining = filtered.length - visibleRows.length;
		if (remaining > 0) {
			const showMoreBtn = document.createElement("button");
			showMoreBtn.type = "button";
			showMoreBtn.className = "yt-done-action-btn yt-library-show-more-btn";
			showMoreBtn.textContent = `Show more (${remaining} remaining)`;
			showMoreBtn.addEventListener("click", () => {
				channelsVisibleLimit += CHANNELS_PAGE_SIZE;
				renderChannelsPanel();
			});
			channelsListEl.appendChild(showMoreBtn);
		}
	}

	async function triggerSyncSubscriptions() {
		if (isSyncingSubscriptions) return;
		isSyncingSubscriptions = true;
		if (syncSubsBtn) {
			syncSubsBtn.disabled = true;
			syncSubsBtn.textContent = "Syncing...";
		}
		try {
			const resp = await chrome.runtime.sendMessage({
				action: "shinku_yt_sync_subscriptions",
			});
			if (!resp) {
				showStatus?.(
					"Sync failed: no response from background service worker (try reloading the extension).",
					true
				);
			} else if (resp.success === false) {
				const stagePrefix = resp.stage ? `[${resp.stage}] ` : "";
				showStatus?.(
					resp.error
						? `${stagePrefix}${resp.error}`
						: `${stagePrefix}Failed to sync YouTube subscriptions.`,
					true
				);
			} else if (resp.count === 0) {
				showStatus?.("No subscriptions found. Make sure you are signed into YouTube.", true);
			} else {
				showStatus?.(
					`Synced ${resp.count} YouTube subscription${resp.count === 1 ? "" : "s"}.`
				);
			}
		} catch (err) {
			showStatus?.(`Failed to sync subscriptions: ${err?.message || String(err)}`, true);
		} finally {
			isSyncingSubscriptions = false;
			if (syncSubsBtn) {
				syncSubsBtn.disabled = false;
				syncSubsBtn.textContent = "Sync Subscriptions";
			}
		}
	}

	function handleAddManualChannel() {
		if (!manualChannelInput) return;
		const parsed = parseManualChannelInput(manualChannelInput.value);
		if (!parsed) {
			showStatus?.("Enter a @handle or channel name.", true);
			return;
		}
		manualChannelInput.value = "";
		setChannelProtection(
			{
				...parsed,
				isSubscribed: false,
			},
			true,
			["all"]
		);
		showStatus?.(`Filter-proofed ${parsed.name}.`);
	}

	function saveSetting(groupId, key, value) {
		const hadPrevious = groupId
			? Object.prototype.hasOwnProperty.call(currentSettings[groupId] || {}, key)
			: Object.prototype.hasOwnProperty.call(currentSettings, key);
		const prevValue = groupId ? currentSettings[groupId]?.[key] : currentSettings[key];

		if (groupId) {
			const prevGroup =
				currentSettings[groupId] && typeof currentSettings[groupId] === "object"
					? currentSettings[groupId]
					: {};
			currentSettings = {
				...currentSettings,
				[groupId]: { ...prevGroup, [key]: value },
			};
			if (groupId === "shadow-resume-settings") {
				currentShadowResumeCounts = countShadowResumeEntries(currentShadowResumeRaw, currentSettings);
				updateShadowResumeFooterUI();
			}
		} else {
			currentSettings = { ...currentSettings, [key]: value };
		}

		const decrementInFlightSig = (targetSig) => {
			const remaining = inFlightSettingsSigs.get(targetSig) || 0;
			if (remaining <= 1) inFlightSettingsSigs.delete(targetSig);
			else inFlightSettingsSigs.set(targetSig, remaining - 1);
		};

		const performWrite = async () => {
			const snapshotToWrite =
				typeof structuredClone === "function"
					? structuredClone(currentSettings)
					: JSON.parse(JSON.stringify(currentSettings));
			const sig = JSON.stringify(snapshotToWrite);
			if (inFlightSigCleanupTimer !== null) {
				clearTimeout(inFlightSigCleanupTimer);
				inFlightSigCleanupTimer = null;
			}
			inFlightSettingsSigs.set(sig, (inFlightSettingsSigs.get(sig) || 0) + 1);
			try {
				await chrome.storage.local.set({ shinkuExtensionSettings: snapshotToWrite });
			} catch (err) {
				decrementInFlightSig(sig);
				if (groupId && currentSettings[groupId]?.[key] === value) {
					const rolledGroup = { ...currentSettings[groupId] };
					if (hadPrevious) rolledGroup[key] = prevValue;
					else delete rolledGroup[key];
					currentSettings = { ...currentSettings, [groupId]: rolledGroup };
					syncSettingsUI();
				} else if (!groupId && currentSettings[key] === value) {
					const rolled = { ...currentSettings };
					if (hadPrevious) rolled[key] = prevValue;
					else delete rolled[key];
					currentSettings = rolled;
					syncSettingsUI();
				}
				showStatus?.(`Failed to save YouTube setting: ${err.message}`, true);
			} finally {
				pendingSettingWrites = Math.max(0, pendingSettingWrites - 1);
				if (pendingSettingWrites === 0 && inFlightSettingsSigs.size > 0) {
					inFlightSigCleanupTimer = setTimeout(() => {
						inFlightSigCleanupTimer = null;
						if (pendingSettingWrites === 0) {
							inFlightSettingsSigs.clear();
						}
					}, 2000);
				}
			}
		};

		const shouldRunImmediately = pendingSettingWrites === 0;
		pendingSettingWrites++;
		const nextWrite = shouldRunImmediately
			? performWrite()
			: settingsWriteQueue.then(performWrite);
		settingsWriteQueue = nextWrite.catch(() => {});
		return nextWrite;
	}

	function countShadowResumeEntries(raw, settings = currentSettings) {
		const counts = { active: 0, completed: 0 };
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return counts;
		const cfg = settings?.["shadow-resume-settings"] || {};
		const parsedRetention = parseFiniteNumber(cfg["shadow-resume-retention-days"]);
		const retentionDays = Number.isFinite(parsedRetention) ? Math.min(90, Math.max(1, parsedRetention)) : 7;
		const parsedCompletedRetention = parseFiniteNumber(cfg["shadow-resume-completed-retention-days"]);
		const completedRetentionDays = Number.isFinite(parsedCompletedRetention)
			? Math.min(30, Math.max(0, parsedCompletedRetention))
			: 3;
		const now = Date.now();
		const activeCutoffMs = now - retentionDays * 86400 * 1000;
		const completedCutoffMs = now - completedRetentionDays * 86400 * 1000;

		for (const [k, item] of Object.entries(raw)) {
			if (
				FORBIDDEN_KEYS.has(k) ||
				!VALID_VIDEO_ID_RE.test(k) ||
				!item ||
				typeof item !== "object" ||
				Array.isArray(item)
			) {
				continue;
			}
			const time = Number(item.time);
			const duration = Number(item.duration);
			const updatedAt = Number(item.updatedAt);
			if (
				!Number.isFinite(time) ||
				time < 0 ||
				!Number.isFinite(duration) ||
				duration < 0 ||
				!Number.isFinite(updatedAt) ||
				updatedAt <= 0
			) {
				continue;
			}
			if (item.completed === true) {
				if (completedRetentionDays <= 0) continue;
				const completedAt =
					Number.isFinite(Number(item.completedAt)) && Number(item.completedAt) > 0
						? Number(item.completedAt)
						: updatedAt;
				if (completedAt < completedCutoffMs) continue;
				counts.completed = Math.min(MAX_SHADOW_COMPLETED_ENTRIES, counts.completed + 1);
			} else {
				if (updatedAt < activeCutoffMs) continue;
				counts.active = Math.min(MAX_SHADOW_RESUME_ENTRIES, counts.active + 1);
			}
		}
		return counts;
	}

	function getRecentActiveShadowEntries(raw, settings = currentSettings, limit = 10) {
		const entries = [];
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return entries;
		const cfg = settings?.["shadow-resume-settings"] || {};
		const parsedRetention = parseFiniteNumber(cfg["shadow-resume-retention-days"]);
		const retentionDays = Number.isFinite(parsedRetention) ? Math.min(90, Math.max(1, parsedRetention)) : 7;
		const activeCutoffMs = Date.now() - retentionDays * 86400 * 1000;

		for (const [k, item] of Object.entries(raw)) {
			if (
				FORBIDDEN_KEYS.has(k) ||
				!VALID_VIDEO_ID_RE.test(k) ||
				!item ||
				typeof item !== "object" ||
				Array.isArray(item) ||
				item.completed === true
			) {
				continue;
			}
			const time = Math.floor(Number(item.time));
			const duration = Math.floor(Number(item.duration));
			const updatedAt = Number(item.updatedAt);
			if (
				!Number.isFinite(time) ||
				time < 0 ||
				!Number.isFinite(duration) ||
				duration <= 0 ||
				!Number.isFinite(updatedAt) ||
				updatedAt <= 0 ||
				updatedAt < activeCutoffMs
			) {
				continue;
			}
			const videoId = VALID_VIDEO_ID_RE.test(String(item.videoId || "")) ? String(item.videoId) : k;
			const title =
				typeof item.title === "string"
					? item.title.replace(/\s+/g, " ").trim().slice(0, 120)
					: "";
			entries.push({ videoId, title, time, duration, updatedAt });
		}

		entries.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
		return entries.slice(0, limit);
	}

	function getLibraryEntryById(videoId) {
		if (!videoId || !currentLibraryRaw) return null;
		if (Array.isArray(currentLibraryRaw)) {
			return currentLibraryRaw.find((item) => item && (item.videoId === videoId || item.id === videoId)) || null;
		}
		if (typeof currentLibraryRaw === "object" && Object.prototype.hasOwnProperty.call(currentLibraryRaw, videoId)) {
			const item = currentLibraryRaw[videoId];
			return item && typeof item === "object" ? item : null;
		}
		return null;
	}

	function renderRecentShadowDrawer() {
		if (!recentShadowSummaryEl || !recentShadowListEl) return;
		const recent = getRecentActiveShadowEntries(currentShadowResumeRaw, currentSettings, 10);
		recentShadowSummaryEl.textContent = `Recent Shadow (${currentShadowResumeCounts.active})`;
		recentShadowListEl.replaceChildren();

		if (recent.length === 0) {
			const emptyEl = document.createElement("div");
			emptyEl.className = "yt-recent-shadow-empty";
			emptyEl.textContent = "No active shadow resume entries.";
			recentShadowListEl.appendChild(emptyEl);
			return;
		}

		for (const entry of recent) {
			const row = document.createElement("div");
			row.className = "yt-recent-shadow-row";

			const meta = document.createElement("div");
			meta.className = "yt-recent-shadow-meta";

			const titleEl = document.createElement("div");
			titleEl.className = "yt-recent-shadow-title";
			const displayTitle = entry.title || entry.videoId;
			titleEl.textContent = displayTitle;
			titleEl.title = displayTitle;

			const timeEl = document.createElement("div");
			timeEl.className = "yt-recent-shadow-time";
			timeEl.textContent = `${formatTime(entry.time)} / ${formatTime(entry.duration)}`;

			meta.append(titleEl, timeEl);

			const actions = document.createElement("div");
			actions.className = "yt-recent-shadow-actions";

			const openBtn = document.createElement("button");
			openBtn.type = "button";
			openBtn.className = "yt-recent-shadow-btn yt-recent-shadow-open-btn";
			openBtn.textContent = `Open at ${formatTime(entry.time)}`;
			openBtn.addEventListener("click", () => {
				openYouTubeVideo(entry.videoId, entry.time);
			});

			const existingLib = getLibraryEntryById(entry.videoId);
			const existingLibTime = Number(existingLib?.currentTime) || 0;
			const alreadyUpToDateInLib = Boolean(
				existingLib && (existingLib.done === true || existingLibTime >= entry.time)
			);

			const promoteBtn = document.createElement("button");
			promoteBtn.type = "button";
			promoteBtn.className = "yt-recent-shadow-btn yt-recent-shadow-promote-btn";
			if (alreadyUpToDateInLib) {
				promoteBtn.textContent = "In Library";
				promoteBtn.disabled = true;
				promoteBtn.title = "Already saved in Library";
			} else {
				promoteBtn.textContent = existingLib ? "Update Library" : "Promote to Library";
			}
			promoteBtn.addEventListener("click", async () => {
				promoteBtn.disabled = true;
				try {
					const resp = await chrome.runtime.sendMessage({
						action: "shinku_yt_library_mutate",
						op: "save",
						promote: true,
						videoId: entry.videoId,
						entry: {
							id: entry.videoId,
							videoId: entry.videoId,
							title: entry.title || `YouTube Video (${entry.videoId})`,
							url: `https://www.youtube.com/watch?v=${encodeURIComponent(entry.videoId)}`,
							thumbnail: `https://i.ytimg.com/vi/${encodeURIComponent(entry.videoId)}/mqdefault.jpg`,
							currentTime: entry.time,
							duration: entry.duration,
							done: false,
							doneAt: null,
							updatedAt: Date.now(),
						},
					});
					if (!resp || resp.success === false) {
						showStatus?.(resp?.error || "Failed to promote shadow entry to Library.", true);
						promoteBtn.disabled = false;
					} else {
						promoteBtn.textContent = "In Library";
						promoteBtn.disabled = true;
						showStatus?.(existingLib ? "Updated Library timestamp." : "Promoted to Library.");
					}
				} catch (err) {
					showStatus?.(`Failed to promote to Library: ${err.message}`, true);
					promoteBtn.disabled = false;
				}
			});

			actions.append(openBtn, promoteBtn);
			row.append(meta, actions);
			recentShadowListEl.appendChild(row);
		}
	}

	function updateShadowResumeFooterUI() {
		if (shadowResumeCountEl) {
			shadowResumeCountEl.textContent = `In-progress: ${currentShadowResumeCounts.active} · Completed: ${currentShadowResumeCounts.completed}`;
		}
		if (shadowResumeClearCompletedBtn) {
			shadowResumeClearCompletedBtn.disabled = currentShadowResumeCounts.completed === 0;
		}
		if (shadowResumeClearBtn) {
			shadowResumeClearBtn.disabled =
				currentShadowResumeCounts.active + currentShadowResumeCounts.completed === 0;
		}
		renderRecentShadowDrawer();
	}

	function renderSettings() {
		const groups = normalizeSchemaGroups(globalThis.SHINKU_YT_UI_SCHEMA);
		const qualities = normalizeQualities(globalThis.SHINKU_YT_QUALITIES);
		renderedControls = [];
		collapsedUpdaters = [];

		// Clear all group containers
		if (settingsPanel) {
			settingsPanel.querySelectorAll(".yt-settings-group").forEach((el) => el.replaceChildren());
		} else {
			for (const id of [
				"yt-frame-removal-settings",
				"yt-distraction-settings",
				"yt-video-player-settings",
				"yt-thumbnail-title-settings",
				"yt-playlist-manager-settings",
				"yt-shadow-resume-settings",
			]) {
				const el = document.getElementById(id);
				if (el) el.replaceChildren();
			}
		}

		for (const group of groups) {
			let container = document.getElementById(group.containerId);
			if (!container && settingsPanel && group.containerId) {
				container = document.createElement("div");
				container.id = group.containerId;
				container.className = "yt-settings-group";
				settingsPanel.appendChild(container);
			}
			if (!container) continue;

			let masterKey = group.masterKey;
			if (!masterKey) {
				const explicitMaster = group.items.find((it) => it && (it.isMaster || it.master));
				if (explicitMaster) masterKey = explicitMaster.key || explicitMaster.id;
			}

			const header = document.createElement("div");
			header.className = "yt-settings-group-header";

			const collapseBtn = document.createElement("button");
			collapseBtn.type = "button";
			collapseBtn.className = "yt-settings-collapse-btn";

			const chevron = document.createElement("span");
			chevron.className = "yt-settings-chevron";

			const titleSpan = document.createElement("span");
			titleSpan.className = "yt-settings-title";
			titleSpan.textContent = group.title || GROUP_FALLBACK_TITLES[group.containerId] || "Settings";

			const disabledPill = document.createElement("span");
			disabledPill.className = "yt-settings-disabled-pill";
			disabledPill.textContent = "Disabled";

			collapseBtn.append(chevron, titleSpan, disabledPill);
			header.appendChild(collapseBtn);

			const childrenContainer = document.createElement("div");
			childrenContainer.className = "yt-settings-children";
			const groupChildControls = [];

			let prevEnabled = masterKey ? Boolean(getSettingValue(group.groupId, masterKey)) : true;
			let isMinimized = masterKey ? !prevEnabled : false;

			const applyGroupVisualState = () => {
				const isEnabled = masterKey ? Boolean(getSettingValue(group.groupId, masterKey)) : true;
				if (masterKey && isEnabled !== prevEnabled) {
					isMinimized = !isEnabled;
					prevEnabled = isEnabled;
				}
				container.classList.toggle("is-disabled", !isEnabled);
				container.classList.toggle("is-collapsed", isMinimized);
				disabledPill.style.display = isEnabled ? "none" : "inline-flex";
				childrenContainer.classList.toggle("collapsed", isMinimized);
				chevron.textContent = isMinimized ? "▸" : "▾";
				collapseBtn.setAttribute("aria-expanded", String(!isMinimized));
				for (const childCtrl of groupChildControls) {
					childCtrl.disabled = !isEnabled;
				}
			};

			collapseBtn.addEventListener("click", () => {
				isMinimized = !isMinimized;
				applyGroupVisualState();
			});

			if (masterKey) {
				const switchLabel = document.createElement("label");
				switchLabel.className = "yt-toggle-switch yt-group-master-switch";
				switchLabel.title = `Enable or disable ${titleSpan.textContent}`;
				switchLabel.addEventListener("click", (e) => e.stopPropagation());

				const masterCheckbox = document.createElement("input");
				masterCheckbox.type = "checkbox";
				masterCheckbox.id = `yt-setting-${masterKey}`;
				masterCheckbox.checked = Boolean(getSettingValue(group.groupId, masterKey));
				masterCheckbox.setAttribute("aria-label", `Enable ${titleSpan.textContent}`);

				const slider = document.createElement("span");
				slider.className = "yt-toggle-slider";

				masterCheckbox.addEventListener("change", () => {
					const nextEnabled = masterCheckbox.checked;
					saveSetting(group.groupId, masterKey, nextEnabled);
					prevEnabled = nextEnabled;
					isMinimized = !nextEnabled;
					applyGroupVisualState();
				});

				switchLabel.append(masterCheckbox, slider);
				header.appendChild(switchLabel);
				renderedControls.push({
					groupId: group.groupId,
					key: masterKey,
					type: "checkbox",
					controlEl: masterCheckbox,
				});
			}

			container.appendChild(header);
			collapsedUpdaters.push(applyGroupVisualState);

			for (const item of group.items) {
				if (!item || typeof item !== "object") continue;
				const key = item.key || item.id || item.settingKey;
				if (!key) continue;
				const isStandaloneMode = !document.getElementById("popup-extension-tabs");
				if (item.mainExtensionOnly && isStandaloneMode) continue;

				const isMasterItem = Boolean(item.isMaster || item.master || key === masterKey);
				if (isMasterItem) continue;

				const row = document.createElement("div");
				row.className = "yt-setting-row";

				const labelWrap = document.createElement("label");
				labelWrap.className = "yt-setting-label";
				const inputId = `yt-setting-${key}`;
				labelWrap.htmlFor = inputId;
				labelWrap.textContent = String(item.label || item.title || item.name || key);

				if (item.description || item.tooltip) {
					const desc = document.createElement("span");
					desc.className = "yt-setting-desc";
					desc.textContent = String(item.description || item.tooltip);
					labelWrap.appendChild(desc);
				}

				const type = String(item.type || "checkbox").toLowerCase();
				let controlEl;

				if (type === "select" || type === "quality") {
					const select = document.createElement("select");
					select.id = inputId;
					select.className = "yt-setting-select";
					const opts =
						Array.isArray(item.options) && item.options.length > 0
							? normalizeQualities(item.options)
							: qualities;
					for (const opt of opts) {
						const optionEl = document.createElement("option");
						optionEl.value = opt.value;
						optionEl.textContent = opt.label;
						select.appendChild(optionEl);
					}
					const currentVal = getSettingValue(group.groupId, key);
					setSelectValueSafe(select, group.groupId, key, currentVal);
					select.addEventListener("change", () => saveSetting(group.groupId, key, select.value));
					controlEl = select;
				} else if (type === "number" || type === "range") {
					const input = document.createElement("input");
					input.type = "number";
					input.id = inputId;
					input.className = "yt-setting-number";
					if (item.min !== undefined) input.min = String(item.min);
					if (item.max !== undefined) input.max = String(item.max);
					if (item.step !== undefined) input.step = String(item.step);
					const currentVal = getSettingValue(group.groupId, key);
					input.value = currentVal !== undefined ? String(currentVal) : "";
					input.addEventListener("input", () => {
						const trimmed = input.value.trim();
						if (trimmed === "") return;
						const num = Number(trimmed);
						if (!Number.isFinite(num)) return;
						if (item.min !== undefined && Number.isFinite(Number(item.min)) && num < Number(item.min)) {
							return;
						}
						if (item.max !== undefined && Number.isFinite(Number(item.max)) && num > Number(item.max)) {
							return;
						}
						const prevVal = getSettingValue(group.groupId, key);
						if (prevVal === undefined || num !== Number(prevVal)) {
							saveSetting(group.groupId, key, num);
						}
					});
					input.addEventListener("change", () => {
						const trimmed = input.value.trim();
						if (trimmed === "") {
							const prevVal = getSettingValue(group.groupId, key);
							input.value = prevVal !== undefined ? String(prevVal) : "";
							return;
						}
						let num = Number(trimmed);
						if (!Number.isFinite(num)) {
							const prevVal = getSettingValue(group.groupId, key);
							input.value = prevVal !== undefined ? String(prevVal) : "";
							return;
						}
						if (item.min !== undefined && Number.isFinite(Number(item.min))) {
							num = Math.max(Number(item.min), num);
						}
						if (item.max !== undefined && Number.isFinite(Number(item.max))) {
							num = Math.min(Number(item.max), num);
						}
						input.value = String(num);
						saveSetting(group.groupId, key, num);
					});
					controlEl = input;
				} else if (type === "text") {
					const input = document.createElement("input");
					input.type = "text";
					input.id = inputId;
					input.className = "yt-setting-text";
					if (item.placeholder) input.placeholder = String(item.placeholder);
					const currentVal = getSettingValue(group.groupId, key);
					input.value = currentVal !== undefined ? String(currentVal) : "";
					let textDebounceTimer = null;
					const flushTextInput = () => {
						if (textDebounceTimer !== null) {
							clearTimeout(textDebounceTimer);
							textDebounceTimer = null;
							pendingTextFlushes.delete(flushTextInput);
							saveSetting(group.groupId, key, input.value);
						}
					};
					input.addEventListener("input", () => {
						if (textDebounceTimer !== null) {
							clearTimeout(textDebounceTimer);
						}
						pendingTextFlushes.add(flushTextInput);
						textDebounceTimer = setTimeout(() => {
							textDebounceTimer = null;
							pendingTextFlushes.delete(flushTextInput);
							saveSetting(group.groupId, key, input.value);
						}, 200);
					});
					input.addEventListener("change", () => {
						if (textDebounceTimer !== null) {
							clearTimeout(textDebounceTimer);
							textDebounceTimer = null;
						}
						pendingTextFlushes.delete(flushTextInput);
						saveSetting(group.groupId, key, input.value);
					});
					controlEl = input;
				} else {
					const checkbox = document.createElement("input");
					checkbox.type = "checkbox";
					checkbox.id = inputId;
					checkbox.className = "yt-setting-checkbox";
					checkbox.checked = Boolean(getSettingValue(group.groupId, key));
					checkbox.addEventListener("change", () => {
						saveSetting(group.groupId, key, checkbox.checked);
					});
					controlEl = checkbox;
				}

				renderedControls.push({ groupId: group.groupId, key, type, controlEl });
				groupChildControls.push(controlEl);
				row.append(labelWrap, controlEl);
				childrenContainer.appendChild(row);
			}

			if (group.groupId === "shadow-resume-settings") {
				const footerRow = document.createElement("div");
				footerRow.className = "yt-setting-row yt-shadow-resume-footer";

				const countSpan = document.createElement("span");
				countSpan.id = "yt-shadow-resume-count";
				countSpan.className = "yt-shadow-resume-count";
				shadowResumeCountEl = countSpan;

				const actionsWrap = document.createElement("div");
				actionsWrap.className = "yt-shadow-resume-actions";

				const clearCompletedBtn = document.createElement("button");
				clearCompletedBtn.type = "button";
				clearCompletedBtn.id = "yt-shadow-resume-clear-completed-btn";
				clearCompletedBtn.className = "yt-done-action-btn yt-shadow-resume-clear-btn";
				clearCompletedBtn.textContent = "Clear Completed";
				clearCompletedBtn.addEventListener("click", async () => {
					clearCompletedBtn.disabled = true;
					const seqBefore = shadowResumeStorageSeq;
					try {
						const resp = await chrome.runtime.sendMessage({
							action: "shinku_yt_shadow_resume_mutate",
							op: "clear_completed",
						});
						if (!resp || resp.success === false) {
							showStatus?.(resp?.error || "Failed to clear completed shadow entries.", true);
						} else {
							if (shadowResumeStorageSeq === seqBefore) {
								if (currentShadowResumeRaw && typeof currentShadowResumeRaw === "object") {
									const nextRaw = {};
									for (const [k, item] of Object.entries(currentShadowResumeRaw)) {
										if (item && typeof item === "object" && item.completed !== true) {
											nextRaw[k] = item;
										}
									}
									currentShadowResumeRaw = nextRaw;
								}
								currentShadowResumeCounts = countShadowResumeEntries(currentShadowResumeRaw, currentSettings);
							}
							updateShadowResumeFooterUI();
							showStatus?.("Cleared completed shadow entries.");
						}
					} catch (err) {
						showStatus?.(`Failed to clear completed shadow entries: ${err.message}`, true);
					} finally {
						updateShadowResumeFooterUI();
					}
				});
				shadowResumeClearCompletedBtn = clearCompletedBtn;

				const clearBtn = document.createElement("button");
				clearBtn.type = "button";
				clearBtn.id = "yt-shadow-resume-clear-btn";
				clearBtn.className = "yt-done-action-btn yt-shadow-resume-clear-btn";
				clearBtn.textContent = "Clear Shadow History";
				clearBtn.addEventListener("click", async () => {
					clearBtn.disabled = true;
					const seqBefore = shadowResumeStorageSeq;
					try {
						const resp = await chrome.runtime.sendMessage({
							action: "shinku_yt_shadow_resume_mutate",
							op: "clear",
						});
						if (!resp || resp.success === false) {
							showStatus?.(resp?.error || "Failed to clear shadow resume history.", true);
						} else {
							if (shadowResumeStorageSeq === seqBefore) {
								currentShadowResumeRaw = {};
								currentShadowResumeCounts = { active: 0, completed: 0 };
							}
							updateShadowResumeFooterUI();
							showStatus?.("Cleared shadow resume history.");
						}
					} catch (err) {
						showStatus?.(`Failed to clear shadow resume history: ${err.message}`, true);
					} finally {
						updateShadowResumeFooterUI();
					}
				});
				shadowResumeClearBtn = clearBtn;

				actionsWrap.append(clearCompletedBtn, clearBtn);
				footerRow.append(countSpan, actionsWrap);
				childrenContainer.appendChild(footerRow);

				const drawer = document.createElement("details");
				drawer.id = "yt-recent-shadow-drawer";
				drawer.className = "yt-recent-shadow-drawer";

				const summary = document.createElement("summary");
				summary.id = "yt-recent-shadow-summary";
				summary.className = "yt-recent-shadow-summary";
				recentShadowSummaryEl = summary;

				const listEl = document.createElement("div");
				listEl.id = "yt-recent-shadow-list";
				listEl.className = "yt-recent-shadow-list";
				recentShadowListEl = listEl;

				drawer.append(summary, listEl);
				childrenContainer.appendChild(drawer);
				updateShadowResumeFooterUI();
			}

			container.appendChild(childrenContainer);
			applyGroupVisualState();
		}
	}

	function syncSettingsUI() {
		if (renderedControls.length === 0) {
			renderSettings();
			return;
		}
		for (const { groupId, key, type, controlEl } of renderedControls) {
			if (document.activeElement === controlEl) continue;
			const val = getSettingValue(groupId, key);
			if (type === "select" || type === "quality") {
				setSelectValueSafe(controlEl, groupId, key, val);
			} else if (type === "number" || type === "range" || type === "text") {
				controlEl.value = val !== undefined ? String(val) : "";
			} else {
				controlEl.checked = Boolean(val);
			}
		}
		for (const updateCollapsedState of collapsedUpdaters) {
			updateCollapsedState();
		}
		currentShadowResumeCounts = countShadowResumeEntries(currentShadowResumeRaw, currentSettings);
		updateShadowResumeFooterUI();
	}

	async function initialize() {
		if (!flushListenersBound) {
			flushListenersBound = true;
			window.addEventListener("pagehide", flushPendingTextWrites);
			document.addEventListener("visibilitychange", () => {
				if (document.visibilityState === "hidden") {
					flushPendingTextWrites();
				}
			});
		}
		const bindTablistKeydown = (buttons, onSelect) => {
			const list = Array.from(buttons);
			if (list.length === 0) return;
			list.forEach((btn, idx) => {
				btn.addEventListener("keydown", (e) => {
					let targetIdx = -1;
					if (e.key === "ArrowRight") {
						targetIdx = (idx + 1) % list.length;
					} else if (e.key === "ArrowLeft") {
						targetIdx = (idx - 1 + list.length) % list.length;
					} else if (e.key === "Home") {
						targetIdx = 0;
					} else if (e.key === "End") {
						targetIdx = list.length - 1;
					} else {
						return;
					}
					e.preventDefault();
					const targetBtn = list[targetIdx];
					onSelect(targetBtn);
					targetBtn.focus();
				});
			});
		};

		tabButtons.forEach((btn) => {
			btn.tabIndex = btn.classList.contains("active") ? 0 : -1;
			btn.addEventListener("click", () => {
				userSwitchedExtTab = true;
				switchExtTab(btn.dataset.extTab);
			});
		});
		bindTablistKeydown(tabButtons, (targetBtn) => {
			userSwitchedExtTab = true;
			switchExtTab(targetBtn.dataset.extTab);
		});

		subviewButtons.forEach((btn) => {
			btn.tabIndex = btn.classList.contains("active") ? 0 : -1;
			btn.addEventListener("click", () => switchSubview(btn.dataset.ytSubview));
		});
		bindTablistKeydown(subviewButtons, (targetBtn) => {
			switchSubview(targetBtn.dataset.ytSubview);
		});

		if (masterEnableCheckbox) {
			masterEnableCheckbox.addEventListener("change", async () => {
				const prevEnabled = currentEnabled;
				const enabled = masterEnableCheckbox.checked;
				updateEnabledUI(enabled);
				try {
					const response = await chrome.runtime.sendMessage({
						action: "set_yt_tools_enabled",
						enabled,
					});
					if (!response || response.success === false) {
						updateEnabledUI(prevEnabled);
						showStatus?.(response?.error || "Failed to toggle YouTube Tools.", true);
					} else {
						showStatus?.(enabled ? "YouTube Tools enabled." : "YouTube Tools disabled.");
					}
				} catch (err) {
					updateEnabledUI(prevEnabled);
					showStatus?.(`Failed to toggle YouTube Tools: ${err.message}`, true);
				}
			});
		}

		if (syncSubsBtn) {
			syncSubsBtn.addEventListener("click", () => {
				triggerSyncSubscriptions();
			});
		}
		if (manualChannelAddBtn) {
			manualChannelAddBtn.addEventListener("click", () => {
				handleAddManualChannel();
			});
		}
		if (manualChannelInput) {
			manualChannelInput.addEventListener("keydown", (e) => {
				if (e.key === "Enter") {
					e.preventDefault();
					handleAddManualChannel();
				}
			});
		}
		if (channelSearchInput) {
			channelSearchInput.addEventListener("input", () => {
				channelSearchQuery = channelSearchInput.value || "";
				channelsVisibleLimit = CHANNELS_PAGE_SIZE;
				renderChannelsPanel();
			});
		}
		channelFilterPills.forEach((pill) => {
			pill.addEventListener("click", () => {
				const nextFilter = pill.dataset.channelFilter;
				if (nextFilter === "all" || nextFilter === "protected" || nextFilter === "subscribed") {
					channelListFilter = nextFilter;
					channelsVisibleLimit = CHANNELS_PAGE_SIZE;
					renderChannelsPanel();
				}
			});
		});

		if (peekHiddenBtn) {
			peekHiddenBtn.addEventListener("click", async () => {
				if (!currentEnabled) return;
				const next = !currentPeekHidden;
				currentPeekHidden = next;
				updatePeekHiddenUI();
				try {
					await chrome.storage.local.set({ shinkuPeekHidden: next });
				} catch (err) {
					currentPeekHidden = !next;
					updatePeekHiddenUI();
					showStatus?.(`Failed to toggle Peek Hidden: ${err.message}`, true);
				}
			});
		}

		chrome.storage.onChanged.addListener((changes, areaName) => {
			if (areaName !== "local") return;
			if (changes.shinkuYtToolsEnabled) {
				updateEnabledUI(Boolean(changes.shinkuYtToolsEnabled.newValue));
			}
			if (changes.shinkuPeekHidden) {
				currentPeekHidden = Boolean(changes.shinkuPeekHidden.newValue);
				updatePeekHiddenUI();
			}
			if (changes.shinkuLibrary) {
				renderLibrary(changes.shinkuLibrary.newValue);
				renderRecentShadowDrawer();
			}
			if (changes.shinkuShadowResume) {
				shadowResumeStorageSeq++;
				currentShadowResumeRaw = changes.shinkuShadowResume.newValue;
				currentShadowResumeCounts = countShadowResumeEntries(currentShadowResumeRaw, currentSettings);
				updateShadowResumeFooterUI();
			}
			if (changes.shinkuSubscribedChannels) {
				currentSubscribed = normalizeSubscribedData(changes.shinkuSubscribedChannels.newValue);
				renderChannelsPanel();
			}
			if (changes.shinkuChannelFilterRules) {
				const incomingSig = JSON.stringify(changes.shinkuChannelFilterRules.newValue);
				const count = inFlightChannelRulesSigs.get(incomingSig) || 0;
				if (count > 0) {
					if (count === 1) inFlightChannelRulesSigs.delete(incomingSig);
					else inFlightChannelRulesSigs.set(incomingSig, count - 1);
				} else {
					currentChannelRules = normalizeChannelRulesMap(changes.shinkuChannelFilterRules.newValue);
					renderChannelsPanel();
				}
			}
			if (changes.shinkuExtensionSettings) {
				const incomingSig = JSON.stringify(changes.shinkuExtensionSettings.newValue);
				const count = inFlightSettingsSigs.get(incomingSig) || 0;
				if (count > 0) {
					if (count === 1) inFlightSettingsSigs.delete(incomingSig);
					else inFlightSettingsSigs.set(incomingSig, count - 1);
				} else {
					currentSettings = getMergedSettings(changes.shinkuExtensionSettings.newValue);
					syncSettingsUI();
				}
			}
		});

		try {
			const stored = await chrome.storage.local.get([
				"shinkuYtToolsEnabled",
				"shinkuPeekHidden",
				"shinkuExtensionSettings",
				"shinkuLibrary",
				"shinkuShadowResume",
				"shinkuChannelFilterRules",
				"shinkuSubscribedChannels",
				"popupActiveExtTab",
				"popupYtSubview",
			]);
			currentPeekHidden = Boolean(stored.shinkuPeekHidden);
			updateEnabledUI(Boolean(stored.shinkuYtToolsEnabled));
			currentSettings = getMergedSettings(stored.shinkuExtensionSettings);
			currentShadowResumeRaw = stored.shinkuShadowResume;
			currentShadowResumeCounts = countShadowResumeEntries(currentShadowResumeRaw, currentSettings);
			currentChannelRules = normalizeChannelRulesMap(stored.shinkuChannelFilterRules);
			currentSubscribed = normalizeSubscribedData(stored.shinkuSubscribedChannels);
			renderLibrary(stored.shinkuLibrary);
			renderChannelsPanel();
			renderSettings();
			if (
				stored.popupYtSubview === "library" ||
				stored.popupYtSubview === "channels" ||
				stored.popupYtSubview === "settings"
			) {
				switchSubview(stored.popupYtSubview, { persist: false });
			}

			const isStandaloneMode = !document.getElementById("popup-extension-tabs");
			const isDominantActive =
				!isStandaloneMode &&
				Boolean(stored.shinkuYtToolsEnabled) &&
				Boolean(getSettingValue("playlist-manager", "playlist-manager")) &&
				Boolean(getSettingValue("playlist-manager", "yt-dominant-on-youtube")) &&
				Boolean(chrome?.tabs?.query);

			if (isDominantActive) {
				let targetTab = stored.popupActiveExtTab === "yt" ? "yt" : "mpv";
				try {
					const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
					const activeUrl = tabs?.[0]?.url || "";
					targetTab = isYouTubeUrl(activeUrl) ? "yt" : "mpv";
				} catch (tabErr) {
					console.debug("[YT Tools] Active tab dominant check skipped:", tabErr);
				}
				if (!userSwitchedExtTab) {
					switchExtTab(targetTab, { persist: false, skipRestoreIfAlreadyMpv: true });
				}
			} else if (!userSwitchedExtTab) {
				if (stored.popupActiveExtTab === "yt") {
					switchExtTab("yt", { persist: false });
				} else if (stored.popupActiveExtTab === "mpv") {
					switchExtTab("mpv", { persist: false, skipRestoreIfAlreadyMpv: true });
				}
			}
		} catch (err) {
			showStatus?.(`Failed to load YouTube Tools state: ${err.message}`, true);
		}
	}

	return {
		initialize,
		switchExtTab,
		switchSubview,
		flushPendingTextWrites,
		getActiveExtTab: () => activeExtTab,
	};
}
