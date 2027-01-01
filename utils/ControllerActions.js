/**
 * @class ControllerActions
 * Handles playlist, playback, folder dropdown, and UI action bindings for MpvController.
 */
window.MPV_INTERNAL = window.MPV_INTERNAL || {};

(() => {
	const MPV = window.MPV_INTERNAL;

	MPV.ControllerActions = class ControllerActions {
		constructor(controller) {
			this.controller = controller;
			this._refreshSeqId = 0;
		}

		/**
		 * Safely sets a button's emoji icon and optional label using DOM nodes (no innerHTML).
		 */
		setButtonContent(btn, emoji, labelText = "") {
			if (!btn) return;
			const span = document.createElement("span");
			span.className = "emoji";
			span.textContent = emoji;
			if (labelText) {
				btn.replaceChildren(span, document.createTextNode(` ${labelText}`));
			} else {
				btn.replaceChildren(span);
			}
		}

		async updateFolderDropdowns(targetId, targetLastPlayed, targetIsActive, targetIsPaused, targetNeedsAppend) {
			const c = this.controller;
			const response = await c.bridge.send("get_all_folder_ids");
			if (!response?.success) return;

			const fullSelect = c.ui.shadowRoot?.getElementById("folder-select");
			const compactSelect = c.ui.shadowRoot?.getElementById("compact-folder-select");
			if (!fullSelect || !compactSelect) return;

			const fragment = document.createDocumentFragment();
			response.folderIds.forEach((id, i) => {
				const opt = document.createElement("option");
				opt.value = id;
				opt.textContent = `${i + 1}. ${id}`;
				fragment.appendChild(opt);
			});

			fullSelect.replaceChildren(fragment.cloneNode(true));
			compactSelect.replaceChildren(fragment);

			const selectedId = targetId || response.lastUsedFolderId;
			if (selectedId) {
				fullSelect.value = selectedId;
				compactSelect.value = selectedId;
				c._updateFolderSubscription(selectedId);
			}

			this.refreshPlaylist(targetLastPlayed, targetIsActive, targetIsPaused, targetNeedsAppend);
		}

		refreshPlaylist(targetLastPlayed, targetIsActive, targetIsPaused, targetNeedsAppend, completedIds = []) {
			const c = this.controller;
			const seqId = ++this._refreshSeqId;
			const folderId = c.ui.shadowRoot?.getElementById("folder-select")?.value;

			if (folderId) {
				c._updateFolderSubscription(folderId);

				if (!c.checkContext() || !chrome.storage?.local) return;
				const folderKey = `mpv_folder_data_${folderId}`;
				try {
					chrome.storage.local.get([folderKey, "active_playback_state"], (result) => {
						if (chrome.runtime?.lastError) {
							console.debug("[MPV ControllerActions] storage.local.get error:", chrome.runtime.lastError.message);
							return;
						}
						if (
							c.isTearingDown ||
							!c.checkContext() ||
							!result ||
							seqId !== this._refreshSeqId ||
							c.ui.shadowRoot?.getElementById("folder-select")?.value !== folderId
						) {
							return;
						}
						const folderData = result[folderKey] || { playlist: [], lastPlayedId: null };
						const pbState = result.active_playback_state || {};
						const list = folderData.playlist || [];
						const isFolderMatch = pbState.folderId && folderId && pbState.folderId.toLowerCase() === folderId.toLowerCase();
						let computedNeedsAppend = targetNeedsAppend !== undefined
							? targetNeedsAppend
							: (isFolderMatch ? pbState.needsAppend : false);

						if (targetNeedsAppend === undefined && isFolderMatch && pbState.isRunning && Array.isArray(pbState.sessionIds)) {
							const sessionIdsSet = new Set(pbState.sessionIds);
							computedNeedsAppend = list.some(item => !sessionIdsSet.has(item.id));
						}

						const isThisFolderActive = isFolderMatch && (targetIsActive !== undefined ? targetIsActive : pbState.isRunning);
						const isThisFolderPaused = isFolderMatch && (targetIsPaused !== undefined ? targetIsPaused : pbState.isPaused);

						// 1. Update Unified Manager State (only if target is active or folder matches active session)
						if (isFolderMatch || targetIsActive !== undefined) {
							MPV.playbackStateManager.update({
								folderId: folderId,
								lastPlayedId: targetLastPlayed || folderData.lastPlayedId || (isFolderMatch ? pbState.lastPlayedId : null),
								isRunning: targetIsActive !== undefined ? targetIsActive : (isFolderMatch ? pbState.isRunning : false),
								isPaused: targetIsPaused !== undefined ? targetIsPaused : (isFolderMatch ? pbState.isPaused : false),
								needsAppend: computedNeedsAppend,
								sessionIds: isFolderMatch ? pbState.sessionIds : [],
							});
						}

						// Update local controller state and play button visual directly for this folder
						c.state.update({
							isFolderActive: !!isThisFolderActive,
							lastPlayedId: targetLastPlayed || folderData.lastPlayedId || null,
						}, true);
						this.setPlaybackActive(!!isThisFolderActive, isThisFolderActive ? computedNeedsAppend : false, !!isThisFolderPaused);

						// 2. Structural Check: Only re-render if fingerprint changed or completed items need to be hidden
						const newFingerprint = c._getPlaylistFingerprint(list, folderId);
						if (newFingerprint !== c._lastPlaylistFingerprint || completedIds.length > 0) {
							c._lastPlaylistFingerprint = completedIds.length > 0 ? "" : newFingerprint;
							c.playlistUI?.render(
								list,
								c.state.state.lastPlayedId,
								c.state.state.isFolderActive,
								completedIds
							);
						} else {
							// Surgical highlight update
							c.playlistUI?.syncActiveHighlight(
								c.state.state.lastPlayedId,
								c.state.state.isFolderActive
							);
						}

						// 3. Sync Add Button State
						c.updateAddButtonState();
					});
				} catch (e) {
					console.debug("[MPV ControllerActions] storage.local.get failed:", e?.message || e);
				}
			}
		}

		handleWatchedToggle(itemId, isChecked) {
			const c = this.controller;
			const folderId = c.ui.shadowRoot?.getElementById("folder-select")?.value;
			if (!folderId) return;

			const isMarked = isChecked;
			// Manual UI toggle: strictly only update the SYNC flag
			c.bridge.send("update_item_marked_as_watched", folderId, {
				itemId: itemId,
				markedAsWatched: isMarked,
			});

			c.addLogEntry({
				text: `[Content]: ${isMarked ? "Marked" : "Unmarked"} item as synced to YouTube.`,
				type: "info",
			});
		}

		setPlaybackLoading(isLoading) {
			const c = this.controller;
			if (!c.ui.shadowRoot) return;

			// Guard: Do not show loading state if we are already closing.
			if (c.state.state.isClosing) return;

			const isCurrentlyLoading = c.ui.shadowRoot.getElementById("btn-play")?.classList.contains("btn-loading");
			if (isCurrentlyLoading === isLoading) return;

			const playBtns = [
				c.ui.shadowRoot.getElementById("btn-play"),
				c.ui.shadowRoot.getElementById("btn-compact-play"),
				c.ui.minimizedHost?.shadowRoot?.getElementById("m3u8-minimized-play-btn"),
			];
			playBtns.forEach((btn) => {
				if (btn) {
					btn.classList.toggle("btn-loading", isLoading);
					if (isLoading) {
						btn.classList.remove("btn-playing");
					} else {
						const pbState = MPV.playbackStateManager.state;
						if (pbState.isRunning || pbState.needsAppend) {
							btn.classList.add("btn-playing");
						}
					}
				}
			});
		}

		setPlaybackClosing(isClosing) {
			const c = this.controller;
			if (!c.ui.shadowRoot) return;
			c.state.update({ isClosing: isClosing });

			const playBtn = c.ui.shadowRoot.getElementById("btn-play");
			const compactPlayBtn = c.ui.shadowRoot.getElementById("btn-compact-play");
			const minimizedPlayBtn = c.ui.minimizedHost?.shadowRoot?.getElementById("m3u8-minimized-play-btn");

			const playBtns = [playBtn, compactPlayBtn, minimizedPlayBtn];

			playBtns.forEach((btn) => {
				if (btn) {
					btn.classList.toggle("btn-closing", isClosing);
					if (isClosing) {
						btn.classList.remove("btn-playing");
						btn.classList.remove("btn-loading");
						btn.title = "MPV is closing...";
					}
				}
			});

			if (playBtn) {
				if (isClosing) {
					this.setButtonContent(playBtn, "⏳", "Closing...");
				} else if (!c.state.state.isFolderActive) {
					this.setButtonContent(playBtn, "▶️", "Play");
				}
			}
		}

		setPlaybackActive(isActive, needsAppend = false, isPaused = false) {
			const c = this.controller;
			if (!c.ui.shadowRoot) return;

			// If not active, force needsAppend to false to clean up UI
			const effectiveNeedsAppend = isActive ? needsAppend : false;
			if (!isActive && c.playlistUI?.isSmartSyncPending) {
				c.playlistUI.isSmartSyncPending = false;
				c.playlistUI._refreshQuickActionsBar?.();
			}

			c.state.update({
				isFolderActive: isActive,
				needsAppend: effectiveNeedsAppend
			});

			// Guard: If we are in the closing state, do not update UI button text
			// as 'isClosing' has higher visual priority.
			if (c.state.state.isClosing) return;

			const playBtn = c.ui.shadowRoot.getElementById("btn-play");
			const compactPlayBtn = c.ui.shadowRoot.getElementById("btn-compact-play");
			const minimizedPlayBtn = c.ui.minimizedHost?.shadowRoot?.getElementById("m3u8-minimized-play-btn");

			const playBtns = [playBtn, compactPlayBtn, minimizedPlayBtn];
			const visual = MPV.domUtils?.getPlayButtonVisual ? MPV.domUtils.getPlayButtonVisual({
				isActive,
				needsAppend: effectiveNeedsAppend
			}) : {
				isPlaying: !!isActive,
				title: (isActive && effectiveNeedsAppend) ? "Queue to Playlist" : (isActive ? "Play/Pause Playlist" : "Play Playlist"),
				stateKey: (isActive && effectiveNeedsAppend) ? "queue" : (isActive ? "pause" : "play")
			};

			playBtns.forEach((btn) => {
				if (btn) {
					btn.classList.toggle("btn-playing", visual.isPlaying);
					if (visual.isPlaying) {
						this.setPlaybackLoading(false);
					}
					btn.title = visual.title;
				}
			});

			if (!c.state.state.isClosing) {
				if (playBtn) {
					if (visual.stateKey === "queue") {
						this.setButtonContent(playBtn, "➕", "Queue");
					} else if (visual.stateKey === "pause") {
						this.setButtonContent(playBtn, "⏸️", "Play/Pause");
					} else {
						this.setButtonContent(playBtn, "▶️", "Play");
					}
				}
				if (compactPlayBtn) {
					if (visual.stateKey === "queue") {
						this.setButtonContent(compactPlayBtn, "➕");
					} else if (visual.stateKey === "pause") {
						this.setButtonContent(compactPlayBtn, "⏸️");
					} else {
						this.setButtonContent(compactPlayBtn, "▶️");
					}
				}
			}
		}

		async handleSmartReorder(e, btn) {
			const c = this.controller;
			e.preventDefault();
			e.stopPropagation();
			const folderId = c.ui.shadowRoot?.getElementById("folder-select")?.value;
			if (!folderId) return;

			if (c.playlistUI) {
				c.playlistUI.cancelPendingLiveReorder?.();
				c.playlistUI.isPickStartModeActive = false;
				c.playlistUI.isSelectionModeActive = false;
				c.playlistUI._refreshQuickActionsBar?.();
			}

			// Stage 2: Sync to MPV (if already glowing)
			if (c.playlistUI?.isSmartSyncPending || btn?.classList?.contains("smart-sync-pending")) {
				const itemIds = c.playlistUI?.currentPlaylist?.map(item => item.id);
				if (!itemIds) return;

				const res = await MPV.MpvInterface.reorderLive(folderId, itemIds);
				if (res.success) {
					c.addLogEntry({ text: "[Content]: MPV playlist synchronized.", type: "info" });
					if (c.playlistUI) {
						c.playlistUI.isSmartSyncPending = false;
						c.playlistUI._refreshQuickActionsBar?.();
					}
					btn?.classList?.remove("smart-sync-pending");
					if (btn?.dataset?.originalTitle) {
						btn.title = btn.dataset.originalTitle;
						delete btn.dataset.originalTitle;
					}
				} else {
					c.addLogEntry({ text: `[Content]: Sync failed: ${res.error}`, type: "error" });
				}
				return;
			}

			// Stage 1: Sort UI
			c.addLogEntry({ text: "[Content]: Calculating smart order...", type: "info" });
			const res = await MPV.MpvInterface.getSmartReorder(folderId);
			if (res.success && res.playlist) {
				if (c.playlistUI) {
					c.playlistUI.isSmartSyncPending = Boolean(c.state.state.isFolderActive);
				}
				c.playlistUI?.render(
					res.playlist,
					c.state.state.lastPlayedId,
					c.state.state.isFolderActive
				);
				c.addLogEntry({ text: "[Content]: Playlist organized. Right-click again to sync MPV.", type: "info" });

				if (c.state.state.isFolderActive) {
					if (c.playlistUI?._refreshQuickActionsBar) {
						c.playlistUI._refreshQuickActionsBar();
					} else if (btn) {
						btn.classList.add("smart-sync-pending");
						btn.dataset.originalTitle = btn.title;
						btn.title = "Right-click again to sync MPV playlist";
					}
				}
			} else {
				c.addLogEntry({ text: `[Content]: Smart reorder failed: ${res.error}`, type: "error" });
			}
		}

		sendCommandToBackground(action, folderId, data = {}) {
			const c = this.controller;

			if (["add", "clear", "remove_item"].includes(action)) {
				c.playlistUI?.cancelPendingLiveReorder?.();
			}

			const interfaceMap = {
				play: () => MPV.MpvInterface.play(folderId, data),
				close_mpv: () => MPV.MpvInterface.closeMpv(folderId),
				add: () => MPV.MpvInterface.add(folderId, data.data || data),
				clear: () => MPV.MpvInterface.clear(folderId),
				remove_item: () => MPV.MpvInterface.removeItem(folderId, data.data || data),
				set_playlist_order: () => MPV.MpvInterface.setPlaylistOrder(folderId, data.data?.order || data.order || data),
			};

			if (Object.hasOwn(interfaceMap, action)) {
				return interfaceMap[action]().then(response => {
					if (response?.success && response.list) {
						c.playlistUI?.render(
							response.list,
							response.lastPlayedId || c.state.state.lastPlayedId,
							c.state.state.isFolderActive
						);
					} else if (response?.success && ["add", "clear", "remove_item", "set_playlist_order"].includes(action)) {
						this.refreshPlaylist();
					}
					return response;
				}).catch(err => {
					console.error(`[Controller] MpvInterface error for '${action}':`, err);
					MPV.logger?.error?.(`[Controller] MpvInterface error for '${action}': ${err?.message || err}`, { persist: true, stack: err?.stack });
					c.updateStatusBanner?.(`Error in ${action}`, false);
				});
			}

			return c.bridge.send(action, folderId, data);
		}

		updateAutoAddVisuals(isActive) {
			const c = this.controller;
			if (!c.ui.shadowRoot) return;
			const root = c.ui.shadowRoot;
			const btn = root.getElementById("btn-add");
			const compactBtn = root.getElementById("btn-compact-add");

			if (isActive) {
				btn?.classList.add("auto-add-active");
				compactBtn?.classList.add("auto-add-active");
			} else {
				btn?.classList.remove("auto-add-active");
				compactBtn?.classList.remove("auto-add-active");
			}
		}

		bindControllerEvents() {
			if (!MPV.bindControllerEvents && typeof require === "function") {
				require("./ControllerEventBinder.js");
			}
			MPV.bindControllerEvents?.(this);
		}
	};
})();
