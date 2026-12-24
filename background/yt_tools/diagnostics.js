/**
 * Bounded Browser Error & Warning Aggregator.
 *
 * Stores deduplicated, sanitized extension diagnostics in `chrome.storage.local`
 * under `shinkuDiagnosticLog` (max 150 unique entries, 14-day TTL).
 *
 * Kept free of main-extension imports so `yt-tools-standalone/` can copy it verbatim.
 */

import { createSerialQueue } from "./common.js";

export const SHINKU_DIAGNOSTIC_LOG_KEY = "shinkuDiagnosticLog";
export const DIAGNOSTIC_SCHEMA_VERSION = 1;
export const MAX_DIAGNOSTIC_ENTRIES = 150;
export const DIAGNOSTIC_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export const MAX_CONTEXT_LEN = 48;
export const MAX_AREA_LEN = 64;
export const MAX_MESSAGE_LEN = 300;
export const MAX_STACK_LEN = 500;
export const MAX_URL_PATH_LEN = 160;

const RATE_WINDOW_MS = 10_000;
const MAX_EVENTS_PER_WINDOW = 30;
const PER_KEY_COOLDOWN_MS = 1_500;

const EXTENSION_SCRIPT_MARKERS = [
	"mpv-playlist-organizer", "yt_diag.js", "yt_core.js", "yt_content.js", "yt_player.js",
	"yt_feed_filter.js", "yt_hover_guard.js", "yt_thumbnails.js", "yt_subscriptions.js",
	"yt_shadow_resume.js", "yt_bridge.js", "yt_bridge_data.js", "yt_bridge_transport.js",
	"yt_defaults.js", "SHINKU_YT_", "MpvController", "ControllerView", "ControllerActions",
	"SystemLogger", "background/yt_tools", "popup_youtube.js",
];

const THIRD_PARTY_NOISE_PATTERNS = [
	/\/s\/player\//i, /desktop_polymer/i, /googlesyndication/i, /doubleclick\.net/i,
	/googletagmanager/i, /google-analytics/i, /^script error\.?$/i, /resizeobserver loop/i,
];

const SECRET_PARAM_RE =
	/([?&;,\s])(token|auth|authorization|cookie|cookies|session|session_id|sig|signature|key|api_key|apikey|access_token|refresh_token|password|passwd|secret|sid|sapisid|hsid|ssid)=([^&#\s;,]+)/gi;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const URL_WITH_QUERY_RE = /\b(https?:\/\/[^\s?#]+)\?[^\s#)]+/gi;
const HOME_PATH_RE = /(?:\/home\/[^/\s]+|\/Users\/[^/\s]+|[A-Za-z]:\\Users\\[^\\\s]+)/g;

const enqueueDiagnosticWrite = createSerialQueue();
let _isRecordingSync = false;
let _rateWindowStart = 0;
let _rateWindowCount = 0;
const _recentKeyTimestamps = new Map();

export function normalizeLevel(level) {
	const raw = String(level || "warn").toLowerCase().trim();
	return raw === "error" || raw === "fatal" || raw === "critical" ? "error" : "warn";
}

export function sanitizeText(raw, maxLen = MAX_MESSAGE_LEN) {
	if (raw === null || raw === undefined) return "";
	let text = String(raw)
		.replace(URL_WITH_QUERY_RE, "$1")
		.replace(SECRET_PARAM_RE, "$1$2=<redacted>")
		.replace(BEARER_RE, "$1 <redacted>")
		.replace(HOME_PATH_RE, "<HOME>")
		.replace(/\r\n?/g, "\n");
	text = maxLen <= MAX_MESSAGE_LEN
		? text.replace(/\s+/g, " ").trim()
		: text.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 6).join("\n");
	return text.length > maxLen ? text.slice(0, Math.max(0, maxLen - 1)) + "…" : text;
}

export function sanitizeUrlPath(rawUrl) {
	if (!rawUrl || typeof rawUrl !== "string") return "";
	const trimmed = rawUrl.trim();
	if (!trimmed) return "";
	try {
		const parsed = new URL(trimmed);
		const proto = parsed.protocol.toLowerCase();
		if (proto === "chrome-extension:" || proto === "moz-extension:") {
			return sanitizeText(`ext:${parsed.pathname || "/"}`, MAX_URL_PATH_LEN);
		}
		if (proto === "http:" || proto === "https:") {
			const host = parsed.hostname.toLowerCase();
			const path = parsed.pathname || "/";
			return sanitizeText(`${host}${path}`, MAX_URL_PATH_LEN);
		}
		return sanitizeText(parsed.pathname || proto, MAX_URL_PATH_LEN);
	} catch (_err) {
		const noQuery = trimmed.split("?")[0].split("#")[0];
		return sanitizeText(noQuery, MAX_URL_PATH_LEN);
	}
}

export function isExtensionOwnedError({
	filename = "", stack = "", message = "", extensionId = "", isExtensionPage = false,
} = {}) {
	const msgStr = String(message || "").trim();
	const fileStr = String(filename || "");
	const stackStr = String(stack || "");
	const combined = `${fileStr}\n${stackStr}`;
	if (msgStr && THIRD_PARTY_NOISE_PATTERNS.some((re) => re.test(msgStr))) return false;
	if (!combined.trim()) {
		return Boolean(isExtensionPage && msgStr);
	}
	if (extensionId && combined.includes(`chrome-extension://${extensionId}`)) return true;
	if (EXTENSION_SCRIPT_MARKERS.some((marker) => combined.includes(marker))) return true;
	if (THIRD_PARTY_NOISE_PATTERNS.some((re) => re.test(combined))) return false;
	return Boolean(isExtensionPage && (fileStr.startsWith("chrome-extension://") || stackStr.includes("chrome-extension://")));
}

function hashFingerprint(input) {
	let hash = 2166136261;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return `d_${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export function normalizeMessageForFingerprint(message) {
	return sanitizeText(message, 180)
		.toLowerCase()
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
		.replace(/\b\d{4,}\b/g, "<num>")
		.replace(/:\d+:\d+/g, ":<loc>")
		.trim();
}

export function computeDiagnosticId({ context, area, message, code }) {
	const ctx = sanitizeText(context || "unknown", MAX_CONTEXT_LEN).toLowerCase();
	const ar = sanitizeText(area || "general", MAX_AREA_LEN).toLowerCase();
	const keyPart = code
		? sanitizeText(code, 64).toLowerCase()
		: normalizeMessageForFingerprint(message || "");
	return hashFingerprint(`${ctx}|${ar}|${keyPart}`);
}

export function sanitizeDiagnosticEntry(raw, now = Date.now()) {
	if (!raw || typeof raw !== "object") return null;
	const message = sanitizeText(raw.message || raw.error || "", MAX_MESSAGE_LEN);
	if (!message) return null;

	const level = normalizeLevel(raw.level);
	const context = sanitizeText(raw.context || "extension", MAX_CONTEXT_LEN) || "extension";
	const area = sanitizeText(raw.area || "general", MAX_AREA_LEN) || "general";
	const stackSnippet = sanitizeText(raw.stackSnippet ?? raw.stack ?? "", MAX_STACK_LEN);
	const urlPath = sanitizeUrlPath(raw.urlPath ?? raw.url ?? "");

	const firstSeen = Number.isFinite(Number(raw.firstSeen)) && Number(raw.firstSeen) > 0
		? Math.floor(Number(raw.firstSeen))
		: now;
	const lastSeen = Number.isFinite(Number(raw.lastSeen)) && Number(raw.lastSeen) > 0
		? Math.floor(Number(raw.lastSeen))
		: now;
	const count = Number.isFinite(Number(raw.count)) && Number(raw.count) >= 1
		? Math.floor(Number(raw.count))
		: 1;
	const id = typeof raw.id === "string" && /^d_[0-9a-f]{8}$/.test(raw.id)
		? raw.id
		: computeDiagnosticId({ context, area, message, code: raw.code });

	return { id, level, context, area, message, stackSnippet, urlPath, firstSeen, lastSeen, count };
}

export function normalizeAndPruneLog(rawLog, now = Date.now()) {
	const rawEntries = Array.isArray(rawLog)
		? rawLog
		: Array.isArray(rawLog?.entries)
			? rawLog.entries
			: [];
	const cutoff = now - DIAGNOSTIC_TTL_MS;
	const byId = new Map();

	for (const item of rawEntries) {
		const clean = sanitizeDiagnosticEntry(item, now);
		if (!clean) continue;
		if (clean.lastSeen < cutoff) continue;

		const existing = byId.get(clean.id);
		if (existing) {
			existing.count += clean.count;
			existing.firstSeen = Math.min(existing.firstSeen, clean.firstSeen);
			existing.lastSeen = Math.max(existing.lastSeen, clean.lastSeen);
			if (!existing.stackSnippet && clean.stackSnippet) existing.stackSnippet = clean.stackSnippet;
			if (!existing.urlPath && clean.urlPath) existing.urlPath = clean.urlPath;
			if (clean.level === "error") existing.level = "error";
		} else {
			byId.set(clean.id, clean);
		}
	}

	const entries = Array.from(byId.values()).sort((a, b) => b.lastSeen - a.lastSeen);
	if (entries.length > MAX_DIAGNOSTIC_ENTRIES) {
		entries.length = MAX_DIAGNOSTIC_ENTRIES;
	}
	return entries;
}

export function upsertDiagnosticEntry(rawLog, rawEntry, now = Date.now()) {
	const clean = sanitizeDiagnosticEntry(rawEntry, now);
	const entries = normalizeAndPruneLog(rawLog, now);
	if (!clean) return entries;

	const idx = entries.findIndex((e) => e.id === clean.id);
	if (idx >= 0) {
		const existing = entries[idx];
		existing.count += 1;
		existing.lastSeen = Math.max(existing.lastSeen, now);
		if (clean.level === "error") existing.level = "error";
		if (clean.stackSnippet && !existing.stackSnippet) {
			existing.stackSnippet = clean.stackSnippet;
		}
		if (clean.urlPath) {
			existing.urlPath = clean.urlPath;
		}
		entries.sort((a, b) => b.lastSeen - a.lastSeen);
	} else {
		clean.firstSeen = now;
		clean.lastSeen = now;
		clean.count = 1;
		entries.unshift(clean);
		if (entries.length > MAX_DIAGNOSTIC_ENTRIES) {
			entries.length = MAX_DIAGNOSTIC_ENTRIES;
		}
	}
	return entries;
}

export function summarizeDiagnosticLog(rawLog, now = Date.now()) {
	const entries = normalizeAndPruneLog(rawLog, now);
	let errorCount = 0;
	let warningCount = 0;
	let totalOccurrences = 0;

	for (const entry of entries) {
		totalOccurrences += entry.count;
		if (entry.level === "error") {
			errorCount += 1;
		} else {
			warningCount += 1;
		}
	}

	return {
		schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
		exportedAt: new Date(now).toISOString(),
		counts: { errors: errorCount, warnings: warningCount, unique: entries.length, totalOccurrences },
		entries,
	};
}

export function resetDiagnosticRateLimiter() {
	_rateWindowStart = 0;
	_rateWindowCount = 0;
	_recentKeyTimestamps.clear();
}

function shouldRateLimitInbound(entry, now) {
	if (now - _rateWindowStart > RATE_WINDOW_MS) {
		_rateWindowStart = now;
		_rateWindowCount = 0;
	}
	_rateWindowCount += 1;
	if (_rateWindowCount > MAX_EVENTS_PER_WINDOW) {
		return true;
	}

	const key = computeDiagnosticId(entry);
	const prev = _recentKeyTimestamps.get(key);
	if (prev !== undefined && now - prev < PER_KEY_COOLDOWN_MS) {
		return true;
	}
	if (_recentKeyTimestamps.size > 200) {
		for (const [k, ts] of _recentKeyTimestamps.entries()) {
			if (now - ts > RATE_WINDOW_MS) _recentKeyTimestamps.delete(k);
		}
	}
	_recentKeyTimestamps.set(key, now);
	return false;
}

function resolveStorageArea(storageArea) {
	if (storageArea) return storageArea;
	if (typeof chrome !== "undefined" && chrome?.storage?.local) {
		return chrome.storage.local;
	}
	return null;
}

export async function recordDiagnostic(rawEntry, options = {}) {
	if (_isRecordingSync) return null;
	_isRecordingSync = true;
	try {
		const storage = resolveStorageArea(options.storageArea);
		if (!storage || typeof storage.get !== "function" || typeof storage.set !== "function") {
			return null;
		}
		const now = Number.isFinite(options.now) ? options.now : Date.now();
		if (!options.bypassRateLimit && shouldRateLimitInbound(rawEntry || {}, now)) {
			return null;
		}
		const snapshotEntry = sanitizeDiagnosticEntry(rawEntry, now);
		if (!snapshotEntry) return null;

		return await enqueueDiagnosticWrite(async () => {
			try {
				const stored = await storage.get(SHINKU_DIAGNOSTIC_LOG_KEY);
				const nextEntries = upsertDiagnosticEntry(stored?.[SHINKU_DIAGNOSTIC_LOG_KEY], snapshotEntry, now);
				const payload = {
					schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
					updatedAt: now,
					entries: nextEntries,
				};
				await storage.set({ [SHINKU_DIAGNOSTIC_LOG_KEY]: payload });
				if (typeof options.onUpdated === "function") {
					try {
						options.onUpdated(summarizeDiagnosticLog(payload, now));
					} catch (_cbErr) {
						void _cbErr;
					}
				}
				return payload;
			} catch (_writeErr) {
				return null;
			}
		});
	} catch (_outerErr) {
		return null;
	} finally {
		_isRecordingSync = false;
	}
}

export async function getDiagnosticLog(options = {}) {
	try {
		const storage = resolveStorageArea(options.storageArea);
		const now = Number.isFinite(options.now) ? options.now : Date.now();
		if (!storage || typeof storage.get !== "function") {
			return summarizeDiagnosticLog([], now);
		}
		const stored = await storage.get(SHINKU_DIAGNOSTIC_LOG_KEY);
		return summarizeDiagnosticLog(stored?.[SHINKU_DIAGNOSTIC_LOG_KEY], now);
	} catch (_err) {
		return summarizeDiagnosticLog([], Date.now());
	}
}

export async function clearDiagnosticLog(options = {}) {
	try {
		const storage = resolveStorageArea(options.storageArea);
		if (!storage || typeof storage.set !== "function") {
			return { success: false };
		}
		return await enqueueDiagnosticWrite(async () => {
			try {
				const emptyPayload = {
					schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
					updatedAt: Date.now(),
					entries: [],
				};
				await storage.set({ [SHINKU_DIAGNOSTIC_LOG_KEY]: emptyPayload });
				if (typeof options.onUpdated === "function") {
					try {
						options.onUpdated(summarizeDiagnosticLog(emptyPayload));
					} catch (_cbErr) {
						void _cbErr;
					}
				}
				return { success: true };
			} catch (_err) {
				return { success: false };
			}
		});
	} catch (_err) {
		return { success: false };
	}
}

export async function handleDiagnosticLogMessage(request, sender, options = {}) {
	if (!request || typeof request !== "object") return { success: false, error: "Invalid request" };
	if (request.action === "shinku_diag_record") {
		const entry = request.entry && typeof request.entry === "object" ? request.entry : request;
		await recordDiagnostic(entry, { storageArea: options.storageArea, onUpdated: options.onUpdated });
		return { success: true };
	}
	if (request.action === "shinku_diag_get") {
		if (sender?.tab) return { success: false, error: "Forbidden: popup-only operation" };
		return { success: true, report: await getDiagnosticLog({ storageArea: options.storageArea }) };
	}
	if (request.action === "shinku_diag_clear") {
		if (sender?.tab) return { success: false, error: "Forbidden: popup-only operation" };
		return clearDiagnosticLog({ storageArea: options.storageArea, onUpdated: options.onUpdated });
	}
	return { success: false, error: "Unknown diagnostic action" };
}
