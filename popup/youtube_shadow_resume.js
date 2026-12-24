// popup/youtube_shadow_resume.js
// Shadow Resume state, footer controls, and recent-entries drawer controller.

import {
	FORBIDDEN_KEYS,
	formatTime,
	MAX_SHADOW_COMPLETED_ENTRIES,
	MAX_SHADOW_RESUME_ENTRIES,
	openYouTubeVideo,
	parseFiniteNumber,
	VALID_VIDEO_ID_RE,
} from "./youtube_helpers.js";

function getShadowRetentionCutoffs(settings) {
	const cfg = settings?.["shadow-resume-settings"] || {};
	const parsedRetention = parseFiniteNumber(cfg["shadow-resume-retention-days"]);
	const retentionDays = Number.isFinite(parsedRetention)
		? Math.min(90, Math.max(1, parsedRetention))
		: 7;
	const parsedCompletedRetention = parseFiniteNumber(cfg["shadow-resume-completed-retention-days"]);
	const completedRetentionDays = Number.isFinite(parsedCompletedRetention)
		? Math.min(30, Math.max(0, parsedCompletedRetention))
		: 3;
	const now = Date.now();
	return {
		retentionDays,
		completedRetentionDays,
		activeCutoffMs: now - retentionDays * 86400 * 1000,
		completedCutoffMs: now - completedRetentionDays * 86400 * 1000,
	};
}

function isValidShadowEntry(key, item) {
	return (
		!FORBIDDEN_KEYS.has(key) &&
		VALID_VIDEO_ID_RE.test(key) &&
		Boolean(item) &&
		typeof item === "object" &&
		!Array.isArray(item)
	);
}

export function countShadowResumeEntries(raw, settings = {}) {
	const counts = { active: 0, completed: 0 };
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return counts;
	const { completedRetentionDays, activeCutoffMs, completedCutoffMs } =
		getShadowRetentionCutoffs(settings);

	for (const [k, item] of Object.entries(raw)) {
		if (!isValidShadowEntry(k, item)) continue;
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

export function getRecentActiveShadowEntries(raw, settings = {}, limit = 10) {
	const entries = [];
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return entries;
	const { activeCutoffMs } = getShadowRetentionCutoffs(settings);

	for (const [k, item] of Object.entries(raw)) {
		if (!isValidShadowEntry(k, item) || item.completed === true) continue;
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

export function createShadowResumeController({ getSettings, getLibraryEntryById, showStatus } = {}) {
	let currentShadowResumeRaw = null;
	let currentShadowResumeCounts = { active: 0, completed: 0 };
	let shadowResumeStorageSeq = 0;
	let shadowResumeCountEl = null;
	let shadowResumeClearCompletedBtn = null;
	let shadowResumeClearBtn = null;
	let recentShadowSummaryEl = null;
	let recentShadowListEl = null;

	function readSettings() {
		return typeof getSettings === "function" ? getSettings() : {};
	}

	function renderDrawer() {
		if (!recentShadowSummaryEl || !recentShadowListEl) return;
		const recent = getRecentActiveShadowEntries(currentShadowResumeRaw, readSettings(), 10);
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

			const existingLib =
				typeof getLibraryEntryById === "function" ? getLibraryEntryById(entry.videoId) : null;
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

	function updateFooterUI() {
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
		renderDrawer();
	}

	function recomputeAndRender() {
		currentShadowResumeCounts = countShadowResumeEntries(currentShadowResumeRaw, readSettings());
		updateFooterUI();
	}

	function updateFromStorage(rawShadowResume, { bumpSeq = true } = {}) {
		if (bumpSeq) {
			shadowResumeStorageSeq++;
		}
		currentShadowResumeRaw = rawShadowResume;
		recomputeAndRender();
	}

	function mount(childrenContainer) {
		if (!childrenContainer) return;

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
						currentShadowResumeCounts = countShadowResumeEntries(
							currentShadowResumeRaw,
							readSettings()
						);
					}
					updateFooterUI();
					showStatus?.("Cleared completed shadow entries.");
				}
			} catch (err) {
				showStatus?.(`Failed to clear completed shadow entries: ${err.message}`, true);
			} finally {
				updateFooterUI();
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
					updateFooterUI();
					showStatus?.("Cleared shadow resume history.");
				}
			} catch (err) {
				showStatus?.(`Failed to clear shadow resume history: ${err.message}`, true);
			} finally {
				updateFooterUI();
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
		updateFooterUI();
	}

	return {
		mount,
		updateFromStorage,
		recomputeAndRender,
		renderDrawer,
	};
}
