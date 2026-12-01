/**
 * @class MessageBridge
 * Handles all communication between the content script and the background script.
 */
window.MPV_INTERNAL = window.MPV_INTERNAL || {};

(() => {
	const MPV = window.MPV_INTERNAL;
	window.MPV_INTERNAL.MessageBridge = class MessageBridge {
		constructor({ onLog } = {}) {
			this.onLog = onLog || (() => {});
			this.isDestroyed = false;
			this.tabId = null;
		}

		async send(action, folderId = null, data = {}) {
			if (this.isDestroyed)
				return { success: false, error: "Bridge destroyed" };

			const payload = { action, folderId, ...data, tabId: this.tabId };

			return new Promise((resolve) => {
				try {
					if (typeof chrome === "undefined" || !chrome.runtime?.id) {
						return resolve({
							success: false,
							error: "Extension context invalidated",
						});
					}

					chrome.runtime.sendMessage(payload, (response) => {
						if (this.isDestroyed) {
							return resolve({ success: false, error: "Bridge destroyed" });
						}

						if (chrome.runtime.lastError) {
							const err = chrome.runtime.lastError;
							const msg = err.message || "Unknown runtime error";
							if (!this._isReloadError(msg)) {
								this.onLog({
									text: `[Content]: Error sending '${action}': ${msg}`,
									type: "error",
								});
							}
							return resolve({ success: false, error: msg });
						}

						resolve(
							response || {
								success: false,
								error: "No response from background.",
							},
						);
					});
				} catch (e) {
					const msg =
						e?.message || String(e) || "Extension context invalidated";
					if (!this._isReloadError(msg)) {
						this.onLog({
							text: `[Content]: Error sending '${action}': ${msg}`,
							type: "error",
						});
					}
					return resolve({ success: false, error: msg });
				}
			});
		}

		_isReloadError(msg) {
			return (MPV.isExtensionReloadError || Boolean)(msg);
		}

		destroy() {
			this.isDestroyed = true;
		}
	};
})();
