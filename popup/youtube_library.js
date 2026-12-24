// popup/youtube_library.js
// YouTube Library & Done folder controller for the popup UI.

import {
	createShowMoreButton,
	FORBIDDEN_KEYS,
	formatTime,
	isAllowedYouTubeThumbnailUrl,
	openYouTubeVideo,
} from "./youtube_helpers.js";

const ACTIVE_PAGE_SIZE = 50;
const DONE_PAGE_SIZE = 50;

export function normalizeLibraryEntries(rawLibrary) {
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

export function createLibraryController({ libraryPanel, libraryListEl, libraryEmptyEl, showStatus } = {}) {
	let doneFolderEl = document.getElementById("yt-library-done-folder");
	if (!doneFolderEl && libraryPanel) {
		doneFolderEl = document.createElement("div");
		doneFolderEl.id = "yt-library-done-folder";
		doneFolderEl.className = "yt-done-folder";
		doneFolderEl.style.display = "none";
		libraryPanel.appendChild(doneFolderEl);
	}

	let currentLibraryRaw = null;
	let doneFolderExpanded = false;
	let activeVisibleLimit = ACTIVE_PAGE_SIZE;
	let doneVisibleLimit = DONE_PAGE_SIZE;
	let lastActiveEntries = [];
	let lastDoneEntries = [];
	let clearAllConfirmTimer = null;
	let libraryWriteQueue = Promise.resolve();
	const selectedDoneIds = new Set();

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
						: successMessage ||
							`Removed ${removedCount} video${removedCount === 1 ? "" : "s"} from YouTube Library.`;
				showStatus?.(msg);
			} catch (err) {
				showStatus?.(`Failed to remove video: ${err.message}`, true);
			} finally {
				if (triggerBtn) {
					triggerBtn.disabled = wasDisabled;
				}
			}
		});
		libraryWriteQueue = nextTask.catch((err) => {
			console.debug("[YT Tools] Library write queue error:", err);
		});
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
			listEl.appendChild(
				createShowMoreButton(remaining, () => {
					doneVisibleLimit += DONE_PAGE_SIZE;
					renderDoneFolder(lastDoneEntries);
				})
			);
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
			libraryListEl.appendChild(
				createShowMoreButton(remaining, () => {
					activeVisibleLimit += ACTIVE_PAGE_SIZE;
					renderActiveCards(lastActiveEntries, lastDoneEntries.length);
				})
			);
		}
	}

	function render(rawLibrary) {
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

	function getEntryById(videoId) {
		if (!videoId || FORBIDDEN_KEYS.has(videoId) || !currentLibraryRaw) return null;
		if (Array.isArray(currentLibraryRaw)) {
			return (
				currentLibraryRaw.find((item) => item && (item.videoId === videoId || item.id === videoId)) ||
				null
			);
		}
		if (
			typeof currentLibraryRaw === "object" &&
			Object.prototype.hasOwnProperty.call(currentLibraryRaw, videoId)
		) {
			const item = currentLibraryRaw[videoId];
			return item && typeof item === "object" ? item : null;
		}
		return null;
	}

	return {
		render,
		getEntryById,
	};
}
