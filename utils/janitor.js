/**
 * @class Janitor
 * Handles site-specific automations and "cleanups" for the frontend.
 * For example: Auto-clicking "Click to Load" buttons on streaming sites.
 */
window.MPV_INTERNAL = window.MPV_INTERNAL || {};

(() => {
	const MPV = window.MPV_INTERNAL;

	const ALLOWED_PAHE_DOMAINS = [
		"kwik.cx",
		"animepahe.com",
		"animepahe.org",
		"animepahe.si",
		"animepahe.ru",
	];

	function isDomainOrSubdomain(hostname, domain) {
		return hostname === domain || hostname.endsWith(`.${domain}`);
	}

	MPV.Janitor = class Janitor {
		constructor() {
			this.hostname = (window.location.hostname || "").toLowerCase();
			this._pollInterval = null;
			this._isDestroyed = false;
			this._initAutomations();
		}

		_initAutomations() {
			// 1. Kwik / AnimePahe Auto-Clicker
			if (
				ALLOWED_PAHE_DOMAINS.some((d) => isDomainOrSubdomain(this.hostname, d))
			) {
				this._runPaheAutoClicker();
			}
		}

		/**
		 * Specifically handles the "Click to Load" button on Kwik/AnimePahe.
		 */
		_runPaheAutoClicker() {
			const targetSelector = "div.click-to-load";
			let attempts = 0;
			const maxAttempts = 50; // ~5 seconds of polling

			if (this._pollInterval !== null) {
				clearInterval(this._pollInterval);
				this._pollInterval = null;
			}

			this._pollInterval = setInterval(() => {
				if (this._isDestroyed) {
					this.destroy();
					return;
				}
				attempts++;
				const element = document.querySelector(targetSelector);

				if (element) {
					console.log(
						`[Janitor] Found '${targetSelector}' on ${this.hostname}. Clicking...`,
					);
					try {
						element.click();
						// We don't clear immediately because sometimes one click isn't enough
						// or the page takes a moment to react.
						if (attempts > 5) this.destroy();
					} catch (e) {
						console.warn("[Janitor] Click failed:", e);
					}
				}

				if (attempts >= maxAttempts) {
					this.destroy();
				}
			}, 100);
		}

		destroy() {
			this._isDestroyed = true;
			if (this._pollInterval !== null) {
				clearInterval(this._pollInterval);
				this._pollInterval = null;
			}
		}
	};
})();
