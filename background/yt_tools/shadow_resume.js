/**
 * Serialized storage mutations and pruning for `shinkuShadowResume`.
 */

import {
	DEFAULT_SHADOW_COMPLETED_RETENTION_DAYS,
	DEFAULT_SHADOW_RETENTION_DAYS,
	MAX_SHADOW_COMPLETED_ENTRIES,
	MAX_SHADOW_RESUME_ENTRIES,
	createSerialQueue,
	isValidVideoId,
	parseFiniteNumber,
	verifyTabMutationAccess,
} from "./common.js";

const enqueueShadowResumeWrite = createSerialQueue();

function sanitizeShadowTitle(raw) {
	if (typeof raw !== "string") return "";
	return raw.replace(/\s+/g, " ").trim().slice(0, 120);
}

function clampCompletedRetentionDays(raw) {
	const parsed = parseFiniteNumber(raw);
	return Number.isFinite(parsed)
		? Math.min(30, Math.max(0, parsed))
		: DEFAULT_SHADOW_COMPLETED_RETENTION_DAYS;
}

export function normalizeAndPruneShadowResumeMap(
	rawMap,
	{
		retentionDays = DEFAULT_SHADOW_RETENTION_DAYS,
		completedRetentionDays = DEFAULT_SHADOW_COMPLETED_RETENTION_DAYS,
		maxEntries = MAX_SHADOW_RESUME_ENTRIES,
		maxCompletedEntries = MAX_SHADOW_COMPLETED_ENTRIES,
		now = Date.now(),
		preserveId = null,
	} = {}
) {
	const parsedDays = parseFiniteNumber(retentionDays);
	const safeDays = Number.isFinite(parsedDays)
		? Math.min(90, Math.max(1, parsedDays))
		: DEFAULT_SHADOW_RETENTION_DAYS;
	const safeCompletedDays = clampCompletedRetentionDays(completedRetentionDays);
	const activeCutoffMs = now - safeDays * 86400 * 1000;
	const completedCutoffMs = now - safeCompletedDays * 86400 * 1000;
	const activeEntries = {};
	const completedEntries = {};

	if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
		for (const [k, item] of Object.entries(rawMap)) {
			if (!isValidVideoId(k) || !item || typeof item !== "object" || Array.isArray(item)) continue;
			const videoId = isValidVideoId(item.videoId) ? item.videoId : k;
			const time = Math.floor(Number(item.time));
			const duration = Math.floor(Number(item.duration));
			const updatedAt = Number(item.updatedAt);
			if (!Number.isFinite(time) || time < 0) continue;
			if (!Number.isFinite(duration) || duration < 0) continue;
			if (!Number.isFinite(updatedAt) || updatedAt <= 0) continue;

			if (item.completed === true) {
				if (safeCompletedDays <= 0) continue;
				const completedAt =
					Number.isFinite(Number(item.completedAt)) && Number(item.completedAt) > 0
						? Number(item.completedAt)
						: updatedAt;
				if (completedAt < completedCutoffMs) continue;
				completedEntries[videoId] = { videoId, time, duration, updatedAt, completed: true, completedAt };
			} else {
				if (updatedAt < activeCutoffMs) continue;
				const title = sanitizeShadowTitle(item.title);
				const entry = { videoId, time, duration, updatedAt };
				if (title) entry.title = title;
				activeEntries[videoId] = entry;
			}
		}
	}

	const activeKeys = Object.keys(activeEntries);
	if (activeKeys.length > maxEntries) {
		const sorted = activeKeys.sort((a, b) => (activeEntries[a].updatedAt || 0) - (activeEntries[b].updatedAt || 0));
		let excess = activeKeys.length - maxEntries;
		for (const k of sorted) {
			if (excess <= 0) break;
			if (preserveId && k === preserveId) continue;
			delete activeEntries[k];
			excess--;
		}
	}

	const completedKeys = Object.keys(completedEntries);
	if (completedKeys.length > maxCompletedEntries) {
		const sorted = completedKeys.sort(
			(a, b) => (completedEntries[a].completedAt || 0) - (completedEntries[b].completedAt || 0)
		);
		let excess = completedKeys.length - maxCompletedEntries;
		for (const k of sorted) {
			if (excess <= 0) break;
			if (preserveId && k === preserveId) continue;
			delete completedEntries[k];
			excess--;
		}
	}

	return { ...activeEntries, ...completedEntries };
}

function countShadowResumeBuckets(map) {
	let activeCount = 0;
	let completedCount = 0;
	if (map && typeof map === "object") {
		for (const item of Object.values(map)) {
			if (item && typeof item === "object" && item.completed === true) {
				completedCount++;
			} else if (item && typeof item === "object") {
				activeCount++;
			}
		}
	}
	return { activeCount, completedCount, totalCount: activeCount + completedCount };
}

/**
 * Centralized serialized mutator for `shinkuShadowResume` in chrome.storage.local.
 * Handles `action: "shinku_yt_shadow_resume_mutate"` with `op: "save" | "complete" | "delete" | "clear" | "clear_completed"`.
 * @param {object} request
 * @param {chrome.runtime.MessageSender} [sender]
 */
export async function handleShadowResumeMutation(request, sender = null) {
	if (!request || typeof request !== "object") {
		return { success: false, error: "Invalid shadow resume request" };
	}
	const op = request.op;
	const isFromTab = Boolean(sender?.tab);

	if ((op === "clear" || op === "clear_completed") && isFromTab) {
		return { success: false, error: "Forbidden: popup-only shadow resume operation" };
	}

	if (isFromTab) {
		const access = await verifyTabMutationAccess(sender);
		if (!access.allowed) {
			return { success: false, error: access.error };
		}
	}

	if (!["save", "complete", "delete", "clear", "clear_completed"].includes(op)) {
		return { success: false, error: `Unsupported shadow resume op: ${String(op)}` };
	}

	return enqueueShadowResumeWrite(async () => {
		const keysToRead = isFromTab
			? ["shinkuShadowResume", "shinkuExtensionSettings", "shinkuYtToolsEnabled"]
			: ["shinkuShadowResume", "shinkuExtensionSettings"];
		const stored = await chrome.storage.local.get(keysToRead);
		if (isFromTab && stored.shinkuYtToolsEnabled !== true) {
			return { success: false, error: "YouTube Tools disabled" };
		}

		if (op === "clear") {
			await chrome.storage.local.set({ shinkuShadowResume: {} });
			return { success: true, count: 0, activeCount: 0, completedCount: 0 };
		}

		const shadowCfg = stored.shinkuExtensionSettings?.["shadow-resume-settings"] || {};
		const retentionDays = shadowCfg["shadow-resume-retention-days"] ?? DEFAULT_SHADOW_RETENTION_DAYS;
		const completedRetentionDays =
			shadowCfg["shadow-resume-completed-retention-days"] ?? DEFAULT_SHADOW_COMPLETED_RETENTION_DAYS;
		const map = normalizeAndPruneShadowResumeMap(stored.shinkuShadowResume, {
			retentionDays,
			completedRetentionDays,
		});

		if (op === "clear_completed") {
			for (const [k, item] of Object.entries(map)) {
				if (item?.completed === true) {
					delete map[k];
				}
			}
			await chrome.storage.local.set({ shinkuShadowResume: map });
			const counts = countShadowResumeBuckets(map);
			return { success: true, count: counts.totalCount, activeCount: counts.activeCount, completedCount: 0 };
		}

		const videoId = String(request.videoId || "");
		if (!isValidVideoId(videoId)) {
			return { success: false, error: "Invalid videoId" };
		}

		if (op === "delete" || request.remove === true) {
			const existed = Object.prototype.hasOwnProperty.call(map, videoId);
			delete map[videoId];
			await chrome.storage.local.set({ shinkuShadowResume: map });
			const counts = countShadowResumeBuckets(map);
			return {
				success: true,
				videoId,
				removed: existed,
				count: counts.totalCount,
				activeCount: counts.activeCount,
				completedCount: counts.completedCount,
			};
		}

		const time = Math.floor(Number(request.time));
		const duration = Math.floor(Number(request.duration));
		if (!Number.isFinite(time) || time < 0 || !Number.isFinite(duration) || duration <= 0) {
			return { success: false, error: "Invalid time or duration" };
		}

		const now = Date.now();
		if (op === "complete") {
			const safeCompletedDays = clampCompletedRetentionDays(completedRetentionDays);
			if (safeCompletedDays <= 0) {
				const existed = Object.prototype.hasOwnProperty.call(map, videoId);
				delete map[videoId];
				await chrome.storage.local.set({ shinkuShadowResume: map });
				const counts = countShadowResumeBuckets(map);
				return {
					success: true,
					videoId,
					completed: false,
					removed: existed,
					count: counts.totalCount,
					activeCount: counts.activeCount,
					completedCount: counts.completedCount,
				};
			}
			map[videoId] = {
				videoId,
				time,
				duration,
				updatedAt: now,
				completed: true,
				completedAt: now,
			};
			const pruned = normalizeAndPruneShadowResumeMap(map, {
				retentionDays,
				completedRetentionDays: safeCompletedDays,
				preserveId: videoId,
				now,
			});
			await chrome.storage.local.set({ shinkuShadowResume: pruned });
			const counts = countShadowResumeBuckets(pruned);
			return {
				success: true,
				videoId,
				completed: true,
				count: counts.totalCount,
				activeCount: counts.activeCount,
				completedCount: counts.completedCount,
			};
		}

		const existingTitle = sanitizeShadowTitle(map[videoId]?.title);
		const title = sanitizeShadowTitle(request.title) || existingTitle;
		const nextEntry = {
			videoId,
			time,
			duration,
			updatedAt: now,
		};
		if (title) {
			nextEntry.title = title;
		}
		map[videoId] = nextEntry;
		const pruned = normalizeAndPruneShadowResumeMap(map, {
			retentionDays,
			completedRetentionDays,
			preserveId: videoId,
			now,
		});
		await chrome.storage.local.set({ shinkuShadowResume: pruned });
		const counts = countShadowResumeBuckets(pruned);
		return {
			success: true,
			videoId,
			count: counts.totalCount,
			activeCount: counts.activeCount,
			completedCount: counts.completedCount,
		};
	});
}
