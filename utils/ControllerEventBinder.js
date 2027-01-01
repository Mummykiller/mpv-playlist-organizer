/**
 * DOM event binding and Draggable wiring for ControllerActions.
 */
window.MPV_INTERNAL = window.MPV_INTERNAL || {};

(() => {
	const MPV = window.MPV_INTERNAL;

	MPV.bindControllerEvents = function bindControllerEvents(actions) {
		const c = actions.controller;
		if (!c.ui.shadowRoot) return;

		const root = c.ui.shadowRoot;
		const minRoot = c.ui.minimizedHost?.shadowRoot;

		// --- Core UI Toggles ---
		root
			.getElementById("btn-toggle-minimize")
			?.addEventListener("click", () => c.setMinimizedState(true));
		root
			.getElementById("btn-toggle-pin")
			?.addEventListener("click", () =>
				c.setPinState(!c.state.state.pinned),
			);
		root.getElementById("btn-toggle-stub")?.addEventListener("click", () => {
			const newVal = !c.state.state.settings.showMinimizedStub;
			c.state.update({
				settings: {
					...c.state.state.settings,
					showMinimizedStub: newVal,
				},
			});
			c.savePreference({ showMinimizedStub: newVal });
		});
		root
			.getElementById("btn-toggle-ui-mode")
			?.addEventListener("click", () => {
				const newMode =
					c.state.state.uiMode === "full" ? "compact" : "full";
				c.state.update({ uiMode: newMode });
				c.savePreference({ mode: newMode });
			});

		// --- Playback & List Actions ---
		const getFolderId = () => root.getElementById("folder-select")?.value;

		root.getElementById("btn-play")?.addEventListener("click", () => {
			const fid = getFolderId();
			if (fid) actions.sendCommandToBackground("play", fid);
		});
		root
			.getElementById("btn-play-new")
			?.addEventListener("click", async () => {
				const fid = getFolderId();
				if (!fid) return;
				const confirmed =
					!c.state.state.settings.confirmPlayNew ||
					(await c.showPageLevelConfirmation(
						"Launching a new MPV instance while another is running may cause issues. Continue?",
					));
				if (confirmed) {
					actions.sendCommandToBackground("play", fid, {
						playNewInstance: true,
					});
				}
			});
		root
			.getElementById("btn-close-mpv")
			?.addEventListener("click", async () => {
				const fid = getFolderId();
				if (!fid) return;

				const confirmed =
					!c.state.state.settings.confirmCloseMpv ||
					(await c.showPageLevelConfirmation(
						"Are you sure you want to close MPV?",
					));
				if (confirmed) actions.sendCommandToBackground("close_mpv", fid);
			});
		root.getElementById("btn-add")?.addEventListener("click", async () => {
			const fid = getFolderId();
			const targetUrl = c.view.getEffectiveAddUrl();
			if (fid && targetUrl) {
				const result = await actions.sendCommandToBackground("add", fid, {
					data: c.pageScraper.scrapePageDetails(targetUrl),
				});
				if (result?.success) {
					c.timers.scheduleTimeout(() => actions.refreshPlaylist(), 50);
				}
			}
		});
		root.getElementById("btn-clear")?.addEventListener("click", async () => {
			const fid = getFolderId();
			if (!fid) return;
			const confirmed =
				!c.state.state.settings.confirmClearPlaylist ||
				(await c.showPageLevelConfirmation(
					`Are you sure you want to clear the playlist in "${fid}"?`,
				));
			if (confirmed) actions.sendCommandToBackground("clear", fid);
		});

		// Compact equivalents
		root.getElementById("btn-compact-play")?.addEventListener("click", () => {
			const fid = root.getElementById("compact-folder-select")?.value;
			if (fid) actions.sendCommandToBackground("play", fid);
		});
		root
			.getElementById("btn-compact-add")
			?.addEventListener("click", async () => {
				const fid = root.getElementById("compact-folder-select")?.value;
				const targetUrl = c.view.getEffectiveAddUrl();
				if (fid && targetUrl) {
					const result = await actions.sendCommandToBackground("add", fid, {
						data: c.pageScraper.scrapePageDetails(targetUrl),
					});
					if (result?.success) {
						c.timers.scheduleTimeout(() => actions.refreshPlaylist(), 50);
					}
				}
			});
		root
			.getElementById("btn-compact-clear")
			?.addEventListener("click", async () => {
				const fid = root.getElementById("compact-folder-select")?.value;
				if (!fid) return;
				const confirmed =
					!c.state.state.settings.confirmClearPlaylist ||
					(await c.showPageLevelConfirmation(
						`Are you sure you want to clear the playlist in "${fid}"?`,
					));
				if (confirmed) actions.sendCommandToBackground("clear", fid);
			});
		root.getElementById("btn-compact-close-mpv")
			?.addEventListener("click", async () => {
				const fid = root.getElementById("compact-folder-select")?.value;
				if (!fid) return;

				const confirmed =
					!c.state.state.settings.confirmCloseMpv ||
					(await c.showPageLevelConfirmation(
						"Are you sure you want to close MPV?",
					));
				if (confirmed) actions.sendCommandToBackground("close_mpv", fid);
			});

		// --- Log Controls ---
		root
			.getElementById("btn-toggle-log")
			?.addEventListener("click", () =>
				c.state.update({ logVisible: !c.state.state.logVisible }),
			);
		root.getElementById("btn-clear-log")?.addEventListener("click", () => {
			const logContainer = root.getElementById("log-container");
			if (logContainer) logContainer.replaceChildren();
		});

		// Auto-Add Toggle (Right Click)
		const toggleAutoAdd = (e) => {
			e.preventDefault();
			c.bridge.send("toggle_auto_add").then(res => {
				if (res?.success) {
					actions.updateAutoAddVisuals(res.active);
				}
			});
		};
		root.getElementById("btn-add")?.addEventListener("contextmenu", toggleAutoAdd);
		root.getElementById("btn-compact-add")?.addEventListener("contextmenu", toggleAutoAdd);

		// Initial state check
		c.bridge.send("get_auto_add_state").then(res => {
			if (res?.success) actions.updateAutoAddVisuals(res.active);
		});
		root.getElementById("btn-filter-info")?.addEventListener("click", () => {
			const filters = {
				...c.state.state.logFilters,
				info: !c.state.state.logFilters.info,
			};
			c.state.update({ logFilters: filters });
		});
		root.getElementById("btn-filter-error")?.addEventListener("click", () => {
			const filters = {
				...c.state.state.logFilters,
				error: !c.state.state.logFilters.error,
			};
			c.state.update({ logFilters: filters });
		});

		// --- Minimized Stub Events ---
		minRoot
			?.getElementById("m3u8-minimized-stub")
			?.addEventListener("click", async (e) => {
				if (e.button !== 0 && e.button !== undefined) return;

				const stub = e.currentTarget;
				const isStreamPresent = stub?.classList.contains("stream-present");
				const isAlreadyInPlaylist = stub?.classList.contains("url-in-playlist");

				if (isStreamPresent && !isAlreadyInPlaylist && e.button === 0) {
					const urlToUse = c.view.getEffectiveAddUrl();

					if (!urlToUse) {
						c.setMinimizedState(false);
						return;
					}

					let targetFolderId = getFolderId();

					if (!targetFolderId) {
						const response = await c.bridge.send("get_last_folder_id");
						if (response?.success && response.folderId) {
							targetFolderId = response.folderId;
						}
					}

					if (targetFolderId) {
						c.addLogEntry({
							text: `[Content]: Adding detected stream via minimized stub...`,
							type: "info",
						});
						const result = await actions.sendCommandToBackground(
							"add",
							targetFolderId,
							{
								data: c.pageScraper.scrapePageDetails(urlToUse),
							},
						);
						if (result?.success) actions.refreshPlaylist();
					} else {
						console.warn("[Stub Click] Could not determine target folder.");
						c.setMinimizedState(false);
					}
				} else {
					c.setMinimizedState(false);
				}
			});
		minRoot
			?.getElementById("m3u8-minimized-play-btn")
			?.addEventListener("click", () => {
				const fid = getFolderId();
				if (fid) actions.sendCommandToBackground("play", fid);
			});

		// --- Global Listeners ---
		document.addEventListener(
			"fullscreenchange",
			c.handleFullscreenChange,
		);
		window.addEventListener("keydown", c.handleGlobalKeydown, true);
		c.resizeListener = MPV.debounce(() => c._handleResize(), 250);
		window.addEventListener("resize", c.resizeListener);

		// --- Draggable Init ---
		const banner = root.getElementById("status-banner");
		if (banner) {
			c.draggableController = new MPV.Draggable(c.ui.controllerHost, banner, {
				dragButton: 0,
				onDragStart: () => !c.state.state.pinned,
				onDragMove: () => {
					if (c.anilistUI?.forceAttached) {
						c.anilistUI.snapToController();
					}
					c.updateAdaptiveElements();
				},
				onDragEnd: (e, pos) => {
					c.preResizePosition = null;
					if (c.anilistUI?.forceAttached) {
						c.anilistUI.snapToController();
					}
					c.savePreference({ position: pos }).then(() => {
						actions.refreshPlaylist();
					});
				},
			});
		}

		const minStub = minRoot?.getElementById("m3u8-minimized-wrapper");
		if (minStub) {
			const minHandle = minRoot.getElementById("m3u8-minimized-stub");
			if (minHandle)
				minHandle.title =
					"Left-click: Open Controller\nRight-click: Drag to move";

			c.draggableMinimized = new MPV.Draggable(c.ui.minimizedHost, minStub, {
				dragButton: 2,
				onDragEnd: (e, pos) => {
					c.ui.minimizedHost.classList.remove("top-left", "top-right");
					c.savePreference({ minimizedStubPosition: pos }).then(() => {
						actions.refreshPlaylist();
					});
				},
			});
		}
	};
})();
