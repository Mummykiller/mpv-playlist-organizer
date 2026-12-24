// popup/popup_youtube.js
// Isolated YouTube Tools UI controller ("extension within the extension").

import { createChannelsController } from "./youtube_channels.js";
import { mountDiagnosticsCard } from "./diagnostic_log_ui.js";
import { isYouTubeUrl } from "./youtube_helpers.js";
import { createLibraryController } from "./youtube_library.js";
import { createSettingsController } from "./youtube_settings.js";
import { createShadowResumeController } from "./youtube_shadow_resume.js";

/**
 * Creates and initializes the YouTube Tools popup manager.
 * @param {object} ctx
 * @param {(text: string, isError?: boolean) => void} [ctx.showStatus]
 * @param {() => void} [ctx.onHideMpvView]
 * @param {() => void} [ctx.onRestoreMpvView]
 */
export function createYouTubeToolsManager(ctx = {}) {
	const { showStatus, onHideMpvView, onRestoreMpvView } = ctx;

	const isStandaloneMode = !document.getElementById("popup-extension-tabs");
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
	let userSwitchedExtTab = false;
	let flushListenersBound = false;

	const libraryController = createLibraryController({
		libraryPanel,
		libraryListEl,
		libraryEmptyEl,
		showStatus,
	});

	const channelsController = createChannelsController({
		channelsTabBtn,
		syncSubsBtn,
		syncSubsMetaEl,
		manualChannelInput,
		manualChannelAddBtn,
		channelSearchInput,
		channelFilterPills,
		channelsListEl,
		channelsEmptyEl,
		showStatus,
	});

	let settingsController;
	const shadowResumeController = createShadowResumeController({
		getSettings: () => settingsController.getSettings(),
		getLibraryEntryById: (videoId) => libraryController.getEntryById(videoId),
		showStatus,
	});

	settingsController = createSettingsController({
		settingsPanel,
		isStandaloneMode,
		onShadowResumeGroupMount: (childrenContainer) => {
			shadowResumeController.mount(childrenContainer);
		},
		onShadowResumeSettingsChanged: () => {
			shadowResumeController.recomputeAndRender();
		},
		showStatus,
	});

	function flushPendingTextWrites() {
		settingsController.flushPendingTextWrites();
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

		channelsController.bindEvents();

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
				libraryController.render(changes.shinkuLibrary.newValue);
				shadowResumeController.renderDrawer();
			}
			if (changes.shinkuShadowResume) {
				shadowResumeController.updateFromStorage(changes.shinkuShadowResume.newValue);
			}
			if (changes.shinkuSubscribedChannels) {
				channelsController.handleSubscribedChange(changes.shinkuSubscribedChannels.newValue);
			}
			if (changes.shinkuChannelFilterRules) {
				channelsController.handleRulesChange(changes.shinkuChannelFilterRules.newValue);
			}
			if (changes.shinkuExtensionSettings) {
				settingsController.handleStorageChange(changes.shinkuExtensionSettings.newValue);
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
			settingsController.hydrate(stored.shinkuExtensionSettings);
			shadowResumeController.updateFromStorage(stored.shinkuShadowResume, { bumpSeq: false });
			channelsController.hydrate(stored.shinkuChannelFilterRules, stored.shinkuSubscribedChannels);
			libraryController.render(stored.shinkuLibrary);
			settingsController.render();
			if (settingsPanel) {
				mountDiagnosticsCard(settingsPanel, {
					showStatus,
					idPrefix: "yt-browser-diag",
				});
			}
			if (
				stored.popupYtSubview === "library" ||
				stored.popupYtSubview === "channels" ||
				stored.popupYtSubview === "settings"
			) {
				switchSubview(stored.popupYtSubview, { persist: false });
			}

			const isDominantActive =
				!isStandaloneMode &&
				Boolean(stored.shinkuYtToolsEnabled) &&
				Boolean(settingsController.getSettingValue("playlist-manager", "playlist-manager")) &&
				Boolean(settingsController.getSettingValue("playlist-manager", "yt-dominant-on-youtube")) &&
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
