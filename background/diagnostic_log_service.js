/**
 * Main-extension background service for the Browser Error & Warning Aggregator.
 * Bridges `background/yt_tools/diagnostics.js`, `SystemLogger`, `log_browser_error`,
 * `get_unified_diagnostics`, and throttled native-host JSON snapshot flushing.
 */

import { logger } from "../utils/SystemLogger.module.js";
import { nativeLink } from "../utils/nativeLink.js";
import {
	getDiagnosticLog,
	handleDiagnosticLogMessage,
	recordDiagnostic,
} from "./yt_tools/diagnostics.js";

const NATIVE_FLUSH_DEBOUNCE_MS = 5000;
const NATIVE_FLUSH_FAILURE_BACKOFF_MS = 60_000;
let _flushTimer = null;
let _pendingSnapshot = null;
let _isFlushingNative = false;
let _nativeFlushBackoffUntil = 0;

async function flushNativeSnapshotNow(snapshot, { ignoreBackoff = false } = {}) {
	if (_isFlushingNative || !snapshot) return;
	if (!ignoreBackoff && Date.now() < _nativeFlushBackoffUntil) return;
	_isFlushingNative = true;
	try {
		const res = await nativeLink.call("save_browser_diagnostics", { data: snapshot });
		if (res && res.success === false) {
			_nativeFlushBackoffUntil = Date.now() + NATIVE_FLUSH_FAILURE_BACKOFF_MS;
		} else {
			_nativeFlushBackoffUntil = 0;
		}
	} catch (_err) {
		_nativeFlushBackoffUntil = Date.now() + NATIVE_FLUSH_FAILURE_BACKOFF_MS;
	} finally {
		_isFlushingNative = false;
	}
}

export function scheduleNativeSnapshotFlush(snapshot) {
	if (!snapshot) return;
	if (Date.now() < _nativeFlushBackoffUntil) return;
	_pendingSnapshot = snapshot;
	if (_flushTimer !== null) return;
	_flushTimer = setTimeout(() => {
		_flushTimer = null;
		const toFlush = _pendingSnapshot;
		_pendingSnapshot = null;
		if (toFlush) {
			flushNativeSnapshotNow(toFlush).catch((err) => {
				void err;
			});
		}
	}, NATIVE_FLUSH_DEBOUNCE_MS);
}

export function initBackgroundDiagnostics() {
	if (typeof logger?.setDiagnosticSink === "function") {
		logger.setDiagnosticSink((entry) => {
			if (!entry || !entry.message) return;
			recordDiagnostic(
				{
					level: entry.level,
					context: "background",
					area: entry.context || "logger",
					message: entry.message,
					stackSnippet: entry.stack || "",
				},
				{ onUpdated: scheduleNativeSnapshotFlush },
			).catch((err) => {
				void err;
			});
		});
	}
}

export async function handleLogBrowserError(request) {
	const MAX_LOG_LEN = 4096;
	const context = String(request.context || "Browser").slice(0, 256);
	const rawMessage = request.message || request.error || "Unknown error";
	const message = String(rawMessage).slice(0, MAX_LOG_LEN);
	const stack = String(request.stack || "").slice(0, MAX_LOG_LEN);

	logger.error(`[${context}] ${message}`, { persist: false, aggregate: false, stack });

	await recordDiagnostic(
		{
			level: "error",
			context: context.toLowerCase(),
			area: request.area || "browser_error",
			message,
			stackSnippet: stack,
			urlPath: request.urlPath || request.url || "",
		},
		{ onUpdated: scheduleNativeSnapshotFlush },
	);

	try {
		await nativeLink.call("log_browser_error", {
			context,
			message,
			stack,
		});
	} catch (e) {
		logger.debug(`[Background] Failed to forward browser error to native host: ${e.message}`);
	}
	return { success: true };
}

export async function handleGetUnifiedDiagnostics() {
	const jsDiagnostics = logger.getDiagnostics();
	const browserDiagnostics = await getDiagnosticLog();
	return nativeLink.call("get_unified_diagnostics", {
		data: {
			...jsDiagnostics,
			browserDiagnostics,
		},
	});
}

export function handleDiagRecord(request, sender) {
	return handleDiagnosticLogMessage(request, sender, {
		onUpdated: scheduleNativeSnapshotFlush,
	});
}

export function handleDiagGet(request, sender) {
	return handleDiagnosticLogMessage(request, sender);
}

export function handleDiagClear(request, sender) {
	return handleDiagnosticLogMessage(request, sender, {
		onUpdated: (snapshot) => {
			flushNativeSnapshotNow(snapshot).catch((err) => {
				void err;
			});
		},
	});
}
