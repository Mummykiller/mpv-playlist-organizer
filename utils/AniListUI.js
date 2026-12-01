/**
 * @class AniListUI
 */
window.MPV_INTERNAL = window.MPV_INTERNAL || {};

(() => {
	const MPV = window.MPV_INTERNAL;

	MPV.AniListUI = class AniListUI {
		constructor(controller, uiManager) {
			this.controller = controller;
			this.uiManager = uiManager;
			this.panelHost = this.uiManager.anilistPanelHost;
			this.shadowRoot = this.uiManager.anilistShadowRoot;
			this.controllerShadowRoot = this.uiManager.shadowRoot;
			this.isManuallyPositioned = false;
			this.isLocked = false;
			this.forceAttached = false;
			this.attachOnOpen = true;
			this.isEnabled = true;
			this.currentOffset = 0;
			this._fetchGeneration = 0;
			this._positionTimer = null;
		}

		updateDynamicStyles() {
			if (!this.shadowRoot) return;
			const isDragDisabled = this.isLocked || this.forceAttached;
			const dragHandle = this.shadowRoot.querySelector(".anilist-panel-header");
			if (dragHandle) {
				dragHandle.classList.toggle("locked", isDragDisabled);
				dragHandle.style.cursor = isDragDisabled ? "default" : "grab";
				dragHandle.title = this.isLocked
					? "Locked"
					: this.forceAttached
						? "Attached to controller"
						: "Click and hold to drag";
			}
			const delayInfo = this.shadowRoot.querySelector(
				".anilist-release-delay-info",
			);
			if (delayInfo) {
				delayInfo.style.cursor = isDragDisabled ? "default" : "grab";
			}
			const pinBtn = this.shadowRoot.getElementById("btn-pin-anilist-panel");
			if (pinBtn) {
				pinBtn.classList.toggle("pinned", Boolean(this.isLocked));
			}
		}

		bindEvents() {
			if (!this.shadowRoot || !this.controllerShadowRoot) return;
			this.shadowRoot
				.getElementById("btn-close-anilist-panel")
				?.addEventListener("click", () => this.toggleVisibility(false));
			this.shadowRoot
				.getElementById("btn-refresh-anilist")
				?.addEventListener("click", () =>
					this.fetchReleases(true, this.currentOffset),
				);

			// --- Navigation Event Listeners ---
			const btnPrev = this.shadowRoot.getElementById("btn-anilist-prev");
			const btnNext = this.shadowRoot.getElementById("btn-anilist-next");
			const btnToday = this.shadowRoot.getElementById("btn-anilist-today");

			btnPrev?.addEventListener("click", (e) => {
				e.stopPropagation();
				if (this.currentOffset > -6) {
					this.currentOffset--;
					this.fetchReleases(false, this.currentOffset);
				}
			});

			btnNext?.addEventListener("click", (e) => {
				e.stopPropagation();
				if (this.currentOffset < 6) {
					this.currentOffset++;
					this.fetchReleases(false, this.currentOffset);
				}
			});

			btnToday?.addEventListener("click", (e) => {
				e.stopPropagation();
				if (this.currentOffset !== 0) {
					this.currentOffset = 0;
					this.fetchReleases(false, 0);
				}
			});

			this.shadowRoot
				.getElementById("btn-pin-anilist-panel")
				?.addEventListener("click", (e) => {
					this.isLocked = !this.isLocked;
					e.currentTarget.classList.toggle("pinned", this.isLocked);
					this.updateDynamicStyles();
					this.controller.savePreference({ lockAnilistPanel: this.isLocked });
				});
			const toggleHandler = () => this.toggleVisibility();
			this.controllerShadowRoot
				.getElementById("btn-toggle-anilist-left")
				?.addEventListener("click", toggleHandler);
			this.controllerShadowRoot
				.getElementById("btn-toggle-anilist-right")
				?.addEventListener("click", toggleHandler);
			const dragHandle = this.shadowRoot.querySelector(".anilist-panel-header");
			const resizeHandle = this.shadowRoot.getElementById(
				"anilist-resize-handle",
			);
			if (this.panelHost && dragHandle) {
				this.draggable = new window.MPV_INTERNAL.Draggable(this.panelHost, dragHandle, {
					dragButton: 0,
					onDragStart: () => !this.isLocked && !this.forceAttached,
					onDragEnd: (e, pos) => {
						this.isManuallyPositioned = true;
						Object.assign(this.panelHost.style, pos);
						this.controller.savePreference({ anilistPanelPosition: pos });
					},
				});
			}
			if (this.panelHost && resizeHandle) {
				this.resizable = new window.MPV_INTERNAL.Resizable(this.panelHost, resizeHandle, {
					minWidth: 250,
					minHeight: 200,
					onResizeEnd: (size) =>
						this.controller.savePreference({ anilistPanelSize: size }),
				});
			}
		}

		toggleVisibility(forceState, savePref = true, syncState = true) {
			if (!this.panelHost) return;
			let shouldBeVisible =
				typeof forceState === "boolean"
					? forceState
					: this.panelHost.style.display === "none";
			const isControllerMinimized =
				this.uiManager.controllerHost?.style?.display === "none";
			if (
				shouldBeVisible &&
				(!this.isEnabled || (this.forceAttached && isControllerMinimized))
			)
				shouldBeVisible = false;
			if (syncState) {
				this.controller.state?.update?.({ anilistVisible: shouldBeVisible }, true);
			}
			const leftBtn = this.controllerShadowRoot?.getElementById(
				"btn-toggle-anilist-left",
			);
			const rightBtn = this.controllerShadowRoot?.getElementById(
				"btn-toggle-anilist-right",
			);
			if (shouldBeVisible) {
				this.panelHost.style.display = "block";
				if (this.attachOnOpen && typeof forceState !== "boolean")
					this.isManuallyPositioned = false;
				if (this.forceAttached || !this.isManuallyPositioned)
					this.snapToController();
				this.fetchReleases(false, this.currentOffset);
				if (savePref)
					this.controller.savePreference({ anilistPanelVisible: true });
				leftBtn?.classList.add("active-toggle");
				rightBtn?.classList.add("active-toggle");
			} else {
				this.panelHost.style.display = "none";
				if (savePref)
					this.controller.savePreference({ anilistPanelVisible: false });
				leftBtn?.classList.remove("active-toggle");
				rightBtn?.classList.remove("active-toggle");
			}
			this.controller.updateAdaptiveElements?.();
		}

		snapToController() {
			if (this.isManuallyPositioned && !this.forceAttached) return;
			if (
				!this.panelHost ||
				!this.uiManager.controllerHost ||
				this.panelHost.style.display === "none"
			)
				return;
			const controllerRect =
				this.uiManager.controllerHost.getBoundingClientRect();
			const panelWidth = this.panelHost.offsetWidth;
			const gap = 10;
			const controllerCenter = controllerRect.left + controllerRect.width / 2;
			const vw = document.documentElement?.clientWidth || window.innerWidth;
			const screenCenter = vw / 2;
			const newLeft =
				controllerCenter < screenCenter
					? controllerRect.right + gap
					: controllerRect.left - panelWidth - gap;
			this.panelHost.style.top = `${controllerRect.top}px`;
			this.panelHost.style.left = `${newLeft}px`;
			this.panelHost.style.right = "auto";
			this.panelHost.style.bottom = "auto";
		}

		async fetchReleases(forceRefresh = false, daysOffset = 0) {
			if (!this.shadowRoot || !this.controller.checkContext()) return;
			const container = this.shadowRoot.getElementById("anilist-releases-container");
			if (!container) return;

			// --- Update Nav Button States ---
			const btnPrev = this.shadowRoot.getElementById("btn-anilist-prev");
			const btnNext = this.shadowRoot.getElementById("btn-anilist-next");
			const btnToday = this.shadowRoot.getElementById("btn-anilist-today");

			if (btnPrev) btnPrev.disabled = daysOffset <= -6;
			if (btnNext) btnNext.disabled = daysOffset >= 6;
			if (btnToday) {
				btnToday.style.opacity = daysOffset === 0 ? "0.5" : "1";
				btnToday.style.cursor = daysOffset === 0 ? "default" : "pointer";

				if (daysOffset !== 0) {
					const targetDate = new Date();
					targetDate.setDate(targetDate.getDate() + daysOffset);
					btnToday.textContent = targetDate.toLocaleDateString(undefined, {
						month: "short",
						day: "numeric",
					});
				} else {
					btnToday.textContent = "Today";
				}
			}

			const generation = ++this._fetchGeneration;
			container.innerHTML = '<div class="loading-spinner"></div>';
			try {
				const releases = await MPV.AniListRenderer.fetchReleases(
					forceRefresh,
					daysOffset,
				);
				if (generation !== this._fetchGeneration) return;
				if (this.controller.checkContext())
					MPV.AniListRenderer.render(container, releases, daysOffset);
			} catch (error) {
				if (generation !== this._fetchGeneration) return;
				container.innerHTML = "";
				const errDiv = document.createElement("div");
				errDiv.className = "anilist-error";
				errDiv.textContent = `Error: ${error.message}`;
				container.appendChild(errDiv);
			}
		}

		validatePosition() {
			if (!this.panelHost || this.panelHost.style.display === "none") return;
			if (this._positionTimer) {
				clearTimeout(this._positionTimer);
				this._positionTimer = null;
			}
			this._positionTimer = setTimeout(() => {
				this._positionTimer = null;
				if (!this.panelHost || this.panelHost.style.display === "none") return;
				const { offsetWidth, offsetHeight, offsetLeft, offsetTop } =
					this.panelHost;
				if (offsetWidth === 0 || offsetHeight === 0) return;
				const vw =
					document.documentElement?.clientWidth || window.innerWidth;
				const vh =
					document.documentElement?.clientHeight || window.innerHeight;
				const newLeft = Math.min(
					Math.max(0, vw - offsetWidth),
					Math.max(0, offsetLeft),
				);
				const newTop = Math.min(
					Math.max(0, vh - offsetHeight),
					Math.max(0, offsetTop),
				);
				if (newLeft !== offsetLeft || newTop !== offsetTop) {
					this.panelHost.style.left = `${newLeft}px`;
					this.panelHost.style.top = `${newTop}px`;
					this.panelHost.style.right = "auto";
					this.panelHost.style.bottom = "auto";
				}
			}, 20);
		}

		destroy() {
			this._fetchGeneration++;
			if (this._positionTimer) {
				clearTimeout(this._positionTimer);
				this._positionTimer = null;
			}
			if (this.draggable) {
				this.draggable.destroy();
				this.draggable = null;
			}
			if (this.resizable) {
				this.resizable.destroy();
				this.resizable = null;
			}
		}
	};
})();
