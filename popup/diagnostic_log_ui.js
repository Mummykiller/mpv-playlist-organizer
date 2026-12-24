/**
 * Compact, XSS-safe Diagnostics UI component for both the Main Extension
 * (Settings -> System & Maintenance) and YouTube Tools (Settings panel,
 * including yt-tools-standalone).
 *
 * Displays live `Errors: X · Warnings: Y` counts with Copy JSON, Export JSON,
 * and Clear actions. Zero innerHTML usage; zero main-extension-only imports.
 */

const SHINKU_DIAGNOSTIC_LOG_KEY = "shinkuDiagnosticLog";

function computeCountsFromRaw(rawLog) {
	const entries = Array.isArray(rawLog)
		? rawLog
		: Array.isArray(rawLog?.entries)
			? rawLog.entries
			: [];
	let errors = 0;
	let warnings = 0;
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		if (String(entry.level || "").toLowerCase() === "error") {
			errors += 1;
		} else {
			warnings += 1;
		}
	}
	return { errors, warnings, unique: errors + warnings };
}

async function fetchDiagnosticReport() {
	if (typeof chrome !== "undefined" && chrome?.runtime?.sendMessage) {
		try {
			const res = await chrome.runtime.sendMessage({ action: "shinku_diag_get" });
			if (res?.success && res.report) {
				return res.report;
			}
		} catch (_err) {
			void _err;
		}
	}
	if (typeof chrome !== "undefined" && chrome?.storage?.local?.get) {
		try {
			const stored = await chrome.storage.local.get(SHINKU_DIAGNOSTIC_LOG_KEY);
			const raw = stored?.[SHINKU_DIAGNOSTIC_LOG_KEY];
			const entries = Array.isArray(raw?.entries) ? raw.entries : [];
			const counts = computeCountsFromRaw(entries);
			return {
				schemaVersion: 1,
				exportedAt: new Date().toISOString(),
				counts,
				entries,
			};
		} catch (_err) {
			void _err;
		}
	}
	return {
		schemaVersion: 1,
		exportedAt: new Date().toISOString(),
		counts: { errors: 0, warnings: 0, unique: 0 },
		entries: [],
	};
}

async function clearDiagnosticReport() {
	if (typeof chrome !== "undefined" && chrome?.runtime?.sendMessage) {
		try {
			const res = await chrome.runtime.sendMessage({ action: "shinku_diag_clear" });
			if (res?.success) return true;
		} catch (_err) {
			void _err;
		}
	}
	if (typeof chrome !== "undefined" && chrome?.storage?.local?.set) {
		try {
			await chrome.storage.local.set({
				[SHINKU_DIAGNOSTIC_LOG_KEY]: {
					schemaVersion: 1,
					updatedAt: Date.now(),
					entries: [],
				},
			});
			return true;
		} catch (_err) {
			void _err;
		}
	}
	return false;
}

function triggerJsonDownload(jsonText) {
	if (typeof Blob === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
		return false;
	}
	const stamp = new Date().toISOString().slice(0, 10);
	const blob = new Blob([jsonText], { type: "application/json" });
	const url = URL.createObjectURL(blob);
	try {
		const link = document.createElement("a");
		link.href = url;
		link.download = `shinku-diagnostics-${stamp}.json`;
		link.style.display = "none";
		document.body.appendChild(link);
		link.click();
		link.remove();
		return true;
	} finally {
		setTimeout(() => {
			try {
				URL.revokeObjectURL(url);
			} catch (_err) {
				void _err;
			}
		}, 1000);
	}
}

function styleButton(btn, isDanger = false) {
	btn.type = "button";
	btn.style.fontSize = "11px";
	btn.style.padding = "4px 8px";
	btn.style.borderRadius = "4px";
	btn.style.border = "1px solid var(--border-color, rgba(255,255,255,0.16))";
	btn.style.background = "var(--surface-color, rgba(255,255,255,0.06))";
	btn.style.color = isDanger ? "var(--text-error, #ff6b6b)" : "inherit";
	btn.style.cursor = "pointer";
}

export function wirePopupLoggerDiagnosticSink(logger) {
	if (!logger || typeof logger.setDiagnosticSink !== "function" || logger.diagnosticSink) {
		return;
	}
	logger.setDiagnosticSink((entry) => {
		try {
			if (!entry?.message || typeof chrome === "undefined" || !chrome?.runtime?.sendMessage) {
				return;
			}
			const res = chrome.runtime.sendMessage({
				action: "shinku_diag_record",
				entry: {
					level: entry.level,
					context: "popup",
					area: entry.context || "popup_logger",
					message: entry.message,
					stackSnippet: entry.stack || "",
					urlPath: "ext:/popup.html",
				},
			});
			if (res && typeof res.catch === "function") {
				res.catch(() => {});
			}
		} catch (_err) {
			void _err;
		}
	});
}

export function mountDiagnosticsCard(container, options = {}) {
	if (!container || typeof document === "undefined") return null;
	const { showStatus, idPrefix = "shinku-diag" } = options;

	const existing = document.getElementById(`${idPrefix}-card`);
	if (existing) existing.remove();

	const card = document.createElement("div");
	card.id = `${idPrefix}-card`;
	card.className = "shinku-diagnostics-card";
	card.style.marginTop = "10px";
	card.style.padding = "8px 10px";
	card.style.borderRadius = "6px";
	card.style.border = "1px solid var(--border-color, rgba(255,255,255,0.14))";
	card.style.background = "var(--surface-color, rgba(255,255,255,0.03))";
	card.style.display = "flex";
	card.style.flexDirection = "column";
	card.style.gap = "6px";

	const headerRow = document.createElement("div");
	headerRow.style.display = "flex";
	headerRow.style.justifyContent = "space-between";
	headerRow.style.alignItems = "center";
	headerRow.style.gap = "8px";

	const titleEl = document.createElement("span");
	titleEl.textContent = "Diagnostics";
	titleEl.style.fontWeight = "600";
	titleEl.style.fontSize = "12px";

	const summaryEl = document.createElement("span");
	summaryEl.id = `${idPrefix}-summary`;
	summaryEl.className = "shinku-diag-summary";
	summaryEl.textContent = "Errors: 0 · Warnings: 0";
	summaryEl.style.fontSize = "11px";
	summaryEl.style.opacity = "0.85";

	headerRow.appendChild(titleEl);
	headerRow.appendChild(summaryEl);

	const actionsRow = document.createElement("div");
	actionsRow.style.display = "flex";
	actionsRow.style.gap = "6px";
	actionsRow.style.flexWrap = "wrap";

	const copyBtn = document.createElement("button");
	copyBtn.id = `${idPrefix}-copy-btn`;
	copyBtn.textContent = "Copy JSON";
	copyBtn.title = "Copy aggregated browser errors and warnings JSON to clipboard";
	styleButton(copyBtn, false);

	const exportBtn = document.createElement("button");
	exportBtn.id = `${idPrefix}-export-btn`;
	exportBtn.textContent = "Export JSON";
	exportBtn.title = "Download aggregated browser errors and warnings as a JSON file";
	styleButton(exportBtn, false);

	const clearBtn = document.createElement("button");
	clearBtn.id = `${idPrefix}-clear-btn`;
	clearBtn.textContent = "Clear";
	clearBtn.title = "Clear all stored browser diagnostic entries";
	styleButton(clearBtn, true);

	actionsRow.appendChild(copyBtn);
	actionsRow.appendChild(exportBtn);
	actionsRow.appendChild(clearBtn);

	card.appendChild(headerRow);
	card.appendChild(actionsRow);
	container.appendChild(card);

	function updateSummary(counts) {
		const errors = Number(counts?.errors) || 0;
		const warnings = Number(counts?.warnings) || 0;
		summaryEl.textContent = `Errors: ${errors} · Warnings: ${warnings}`;
	}

	async function refresh() {
		const report = await fetchDiagnosticReport();
		updateSummary(report?.counts);
		return report;
	}

	copyBtn.addEventListener("click", async () => {
		if (copyBtn.disabled) return;
		copyBtn.disabled = true;
		try {
			const report = await fetchDiagnosticReport();
			updateSummary(report?.counts);
			const jsonText = JSON.stringify(report, null, 2);
			if (navigator?.clipboard?.writeText) {
				await navigator.clipboard.writeText(jsonText);
				showStatus?.("Diagnostics JSON copied to clipboard.");
			} else {
				triggerJsonDownload(jsonText);
				showStatus?.("Diagnostics JSON exported.");
			}
		} catch (err) {
			showStatus?.(`Failed to copy diagnostics: ${err?.message || err}`, true);
		} finally {
			copyBtn.disabled = false;
		}
	});

	exportBtn.addEventListener("click", async () => {
		if (exportBtn.disabled) return;
		exportBtn.disabled = true;
		try {
			const report = await fetchDiagnosticReport();
			updateSummary(report?.counts);
			const jsonText = JSON.stringify(report, null, 2);
			const ok = triggerJsonDownload(jsonText);
			if (ok) {
				showStatus?.("Diagnostics JSON exported.");
			} else {
				showStatus?.("Export unavailable in this environment.", true);
			}
		} catch (err) {
			showStatus?.(`Failed to export diagnostics: ${err?.message || err}`, true);
		} finally {
			exportBtn.disabled = false;
		}
	});

	clearBtn.addEventListener("click", async () => {
		if (clearBtn.disabled) return;
		clearBtn.disabled = true;
		try {
			const ok = await clearDiagnosticReport();
			if (ok) {
				updateSummary({ errors: 0, warnings: 0 });
				showStatus?.("Diagnostics log cleared.");
			} else {
				showStatus?.("Failed to clear diagnostics log.", true);
			}
		} catch (err) {
			showStatus?.(`Failed to clear diagnostics: ${err?.message || err}`, true);
		} finally {
			clearBtn.disabled = false;
		}
	});

	if (typeof chrome !== "undefined" && chrome?.storage?.onChanged?.addListener) {
		chrome.storage.onChanged.addListener((changes, areaName) => {
			if (areaName !== "local" || !changes?.[SHINKU_DIAGNOSTIC_LOG_KEY]) return;
			updateSummary(computeCountsFromRaw(changes[SHINKU_DIAGNOSTIC_LOG_KEY].newValue));
		});
	}

	refresh().catch((err) => {
		void err;
	});

	return { card, refresh, updateSummary };
}
