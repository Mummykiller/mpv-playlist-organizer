// popup/youtube_settings.js
// YouTube Tools settings schema normalization, persistence, and UI controller.

import {
	cloneSnapshot,
	createEchoSuppressionTracker,
	FORBIDDEN_KEYS,
	GROUP_CONTAINER_MAP,
	GROUP_FALLBACK_TITLES,
} from "./youtube_helpers.js";

export function normalizeQualities(rawQualities) {
	if (!Array.isArray(rawQualities)) return [];
	return rawQualities.map((q) => {
		if (q && typeof q === "object") {
			const value = String(q.value ?? q.id ?? q.label ?? "");
			const label = String(q.label ?? q.name ?? value);
			return { value, label };
		}
		return { value: String(q), label: String(q) };
	});
}

export function buildNormalizedGroup(groupId, rawGroup, rawItems) {
	const containerId =
		rawGroup?.containerId || GROUP_CONTAINER_MAP[groupId] || "yt-video-player-settings";
	const title =
		rawGroup?.title || rawGroup?.label || GROUP_FALLBACK_TITLES[containerId] || "";
	const masterKey = rawGroup?.masterKey || null;
	const items = [...rawItems];
	if (masterKey && !items.some((it) => (it.key || it.id) === masterKey)) {
		items.unshift({
			key: masterKey,
			label: `Enable ${title || groupId}`,
			type: "toggle",
			isMaster: true,
		});
	}
	return {
		groupId,
		containerId,
		title,
		masterKey,
		items,
	};
}

export function normalizeSchemaGroups(schema) {
	if (!schema) return [];
	if (Array.isArray(schema)) {
		return schema.map((group) => {
			const groupId = group.id || group.key || "";
			const rawItems = Array.isArray(group.controls)
				? group.controls
				: Array.isArray(group.items)
					? group.items
					: Array.isArray(group.settings)
						? group.settings
						: [];
			return buildNormalizedGroup(groupId, group, rawItems);
		});
	}
	if (typeof schema === "object") {
		return Object.entries(schema).map(([key, group]) => {
			if (Array.isArray(group)) {
				const containerId = GROUP_CONTAINER_MAP[key] || "yt-video-player-settings";
				return buildNormalizedGroup(
					key,
					{
						containerId,
						title: GROUP_FALLBACK_TITLES[containerId] || key,
						masterKey: null,
					},
					group
				);
			}
			const groupId = group?.id || group?.key || key;
			const containerId =
				group?.containerId ||
				GROUP_CONTAINER_MAP[groupId] ||
				GROUP_CONTAINER_MAP[key] ||
				"yt-video-player-settings";
			const rawItems = Array.isArray(group?.controls)
				? group.controls
				: Array.isArray(group?.items)
					? group.items
					: Array.isArray(group?.settings)
						? group.settings
						: [];
			return buildNormalizedGroup(
				groupId,
				{
					...group,
					containerId,
					title: group?.title || group?.label || GROUP_FALLBACK_TITLES[containerId] || key,
				},
				rawItems
			);
		});
	}
	return [];
}

export function getMergedSettings(stored) {
	const defaults =
		globalThis.SHINKU_YT_DEFAULTS && typeof globalThis.SHINKU_YT_DEFAULTS === "object"
			? globalThis.SHINKU_YT_DEFAULTS
			: {};
	const merged = {};
	const src = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
	for (const cat of new Set([...Object.keys(defaults), ...Object.keys(src)])) {
		if (FORBIDDEN_KEYS.has(cat)) continue;
		const defVal = defaults[cat];
		const rawSrcVal = Object.prototype.hasOwnProperty.call(src, cat) ? src[cat] : undefined;
		const srcVal =
			rawSrcVal && typeof rawSrcVal === "object" && !Array.isArray(rawSrcVal) ? rawSrcVal : null;
		if (defVal && typeof defVal === "object" && !Array.isArray(defVal)) {
			const catObj = { ...defVal };
			if (srcVal) {
				for (const key of Object.keys(srcVal)) {
					if (FORBIDDEN_KEYS.has(key)) continue;
					if (srcVal[key] !== undefined) {
						catObj[key] = srcVal[key];
					}
				}
			}
			if (
				cat === "video-player-settings" &&
				Object.prototype.hasOwnProperty.call(catObj, "Video-settings")
			) {
				if (srcVal?.["video-settings"] === undefined) {
					catObj["video-settings"] = catObj["Video-settings"];
				}
				delete catObj["Video-settings"];
			}
			merged[cat] = catObj;
		} else if (srcVal) {
			const cleanCat = {};
			for (const key of Object.keys(srcVal)) {
				if (FORBIDDEN_KEYS.has(key)) continue;
				if (srcVal[key] !== undefined) {
					cleanCat[key] = srcVal[key];
				}
			}
			merged[cat] = cleanCat;
		} else {
			merged[cat] = rawSrcVal !== undefined ? rawSrcVal : defVal;
		}
	}
	return merged;
}

export function createSettingsController({
	settingsPanel,
	isStandaloneMode = false,
	onShadowResumeGroupMount,
	onShadowResumeSettingsChanged,
	showStatus,
} = {}) {
	let currentSettings = {};
	let renderedControls = [];
	let collapsedUpdaters = [];
	let settingsWriteQueue = Promise.resolve();
	const echoTracker = createEchoSuppressionTracker();
	const pendingTextFlushes = new Set();

	function flushPendingTextWrites() {
		for (const flushFn of [...pendingTextFlushes]) {
			flushFn();
		}
	}

	function getSettings() {
		return currentSettings;
	}

	function getSettingValue(groupId, key) {
		if (groupId && currentSettings[groupId] && typeof currentSettings[groupId] === "object") {
			return currentSettings[groupId][key];
		}
		return currentSettings[key];
	}

	function setSelectValueSafe(selectEl, groupId, key, rawVal) {
		const options = Array.from(selectEl.options || []);
		if (options.length === 0) return;
		const strVal = rawVal !== undefined && rawVal !== null ? String(rawVal) : "";
		if (options.some((opt) => opt.value === strVal)) {
			selectEl.value = strVal;
			return;
		}
		const defaultVal =
			groupId && globalThis.SHINKU_YT_DEFAULTS?.[groupId]?.[key] !== undefined
				? String(globalThis.SHINKU_YT_DEFAULTS[groupId][key])
				: "";
		if (defaultVal && options.some((opt) => opt.value === defaultVal)) {
			selectEl.value = defaultVal;
		} else {
			selectEl.value = options[0].value;
		}
	}

	function saveSetting(groupId, key, value) {
		const hadPrevious = groupId
			? Object.prototype.hasOwnProperty.call(currentSettings[groupId] || {}, key)
			: Object.prototype.hasOwnProperty.call(currentSettings, key);
		const prevValue = groupId ? currentSettings[groupId]?.[key] : currentSettings[key];

		if (groupId) {
			const prevGroup =
				currentSettings[groupId] && typeof currentSettings[groupId] === "object"
					? currentSettings[groupId]
					: {};
			currentSettings = {
				...currentSettings,
				[groupId]: { ...prevGroup, [key]: value },
			};
			if (groupId === "shadow-resume-settings") {
				onShadowResumeSettingsChanged?.();
			}
		} else {
			currentSettings = { ...currentSettings, [key]: value };
		}

		const performWrite = async () => {
			const snapshotToWrite = cloneSnapshot(currentSettings);
			const sig = JSON.stringify(snapshotToWrite);
			echoTracker.track(sig);
			try {
				await chrome.storage.local.set({ shinkuExtensionSettings: snapshotToWrite });
			} catch (err) {
				echoTracker.untrack(sig);
				if (groupId && currentSettings[groupId]?.[key] === value) {
					const rolledGroup = { ...currentSettings[groupId] };
					if (hadPrevious) rolledGroup[key] = prevValue;
					else delete rolledGroup[key];
					currentSettings = { ...currentSettings, [groupId]: rolledGroup };
					syncUI();
				} else if (!groupId && currentSettings[key] === value) {
					const rolled = { ...currentSettings };
					if (hadPrevious) rolled[key] = prevValue;
					else delete rolled[key];
					currentSettings = rolled;
					syncUI();
				}
				showStatus?.(`Failed to save YouTube setting: ${err.message}`, true);
			} finally {
				echoTracker.endPending();
			}
		};

		const shouldRunImmediately = echoTracker.getPendingCount() === 0;
		echoTracker.beginPending();
		const nextWrite = shouldRunImmediately
			? performWrite()
			: settingsWriteQueue.then(performWrite);
		settingsWriteQueue = nextWrite.catch((err) => {
			console.debug("[YT Tools] Settings write queue error:", err);
		});
		return nextWrite;
	}

	function render() {
		const groups = normalizeSchemaGroups(globalThis.SHINKU_YT_UI_SCHEMA);
		const qualities = normalizeQualities(globalThis.SHINKU_YT_QUALITIES);
		renderedControls = [];
		collapsedUpdaters = [];

		// Clear all group containers
		if (settingsPanel) {
			settingsPanel.querySelectorAll(".yt-settings-group").forEach((el) => el.replaceChildren());
		} else {
			for (const id of [
				"yt-frame-removal-settings",
				"yt-distraction-settings",
				"yt-video-player-settings",
				"yt-thumbnail-title-settings",
				"yt-playlist-manager-settings",
				"yt-shadow-resume-settings",
			]) {
				const el = document.getElementById(id);
				if (el) el.replaceChildren();
			}
		}

		for (const group of groups) {
			let container = document.getElementById(group.containerId);
			if (!container && settingsPanel && group.containerId) {
				container = document.createElement("div");
				container.id = group.containerId;
				container.className = "yt-settings-group";
				settingsPanel.appendChild(container);
			}
			if (!container) continue;

			let masterKey = group.masterKey;
			if (!masterKey) {
				const explicitMaster = group.items.find((it) => it && (it.isMaster || it.master));
				if (explicitMaster) masterKey = explicitMaster.key || explicitMaster.id;
			}

			const header = document.createElement("div");
			header.className = "yt-settings-group-header";

			const collapseBtn = document.createElement("button");
			collapseBtn.type = "button";
			collapseBtn.className = "yt-settings-collapse-btn";

			const chevron = document.createElement("span");
			chevron.className = "yt-settings-chevron";

			const titleSpan = document.createElement("span");
			titleSpan.className = "yt-settings-title";
			titleSpan.textContent = group.title || GROUP_FALLBACK_TITLES[group.containerId] || "Settings";

			const disabledPill = document.createElement("span");
			disabledPill.className = "yt-settings-disabled-pill";
			disabledPill.textContent = "Disabled";

			collapseBtn.append(chevron, titleSpan, disabledPill);
			header.appendChild(collapseBtn);

			const childrenContainer = document.createElement("div");
			childrenContainer.className = "yt-settings-children";
			const groupChildControls = [];

			let prevEnabled = masterKey ? Boolean(getSettingValue(group.groupId, masterKey)) : true;
			let isMinimized = masterKey ? !prevEnabled : false;

			const applyGroupVisualState = () => {
				const isEnabled = masterKey ? Boolean(getSettingValue(group.groupId, masterKey)) : true;
				if (masterKey && isEnabled !== prevEnabled) {
					isMinimized = !isEnabled;
					prevEnabled = isEnabled;
				}
				container.classList.toggle("is-disabled", !isEnabled);
				container.classList.toggle("is-collapsed", isMinimized);
				disabledPill.style.display = isEnabled ? "none" : "inline-flex";
				childrenContainer.classList.toggle("collapsed", isMinimized);
				chevron.textContent = isMinimized ? "▸" : "▾";
				collapseBtn.setAttribute("aria-expanded", String(!isMinimized));
				for (const childCtrl of groupChildControls) {
					childCtrl.disabled = !isEnabled;
				}
			};

			collapseBtn.addEventListener("click", () => {
				isMinimized = !isMinimized;
				applyGroupVisualState();
			});

			if (masterKey) {
				const switchLabel = document.createElement("label");
				switchLabel.className = "yt-toggle-switch yt-group-master-switch";
				switchLabel.title = `Enable or disable ${titleSpan.textContent}`;
				switchLabel.addEventListener("click", (e) => e.stopPropagation());

				const masterCheckbox = document.createElement("input");
				masterCheckbox.type = "checkbox";
				masterCheckbox.id = `yt-setting-${masterKey}`;
				masterCheckbox.checked = Boolean(getSettingValue(group.groupId, masterKey));
				masterCheckbox.setAttribute("aria-label", `Enable ${titleSpan.textContent}`);

				const slider = document.createElement("span");
				slider.className = "yt-toggle-slider";

				masterCheckbox.addEventListener("change", () => {
					const nextEnabled = masterCheckbox.checked;
					saveSetting(group.groupId, masterKey, nextEnabled);
					prevEnabled = nextEnabled;
					isMinimized = !nextEnabled;
					applyGroupVisualState();
				});

				switchLabel.append(masterCheckbox, slider);
				header.appendChild(switchLabel);
				renderedControls.push({
					groupId: group.groupId,
					key: masterKey,
					type: "checkbox",
					controlEl: masterCheckbox,
				});
			}

			container.appendChild(header);
			collapsedUpdaters.push(applyGroupVisualState);

			for (const item of group.items) {
				if (!item || typeof item !== "object") continue;
				const key = item.key || item.id || item.settingKey;
				if (!key) continue;
				if (item.mainExtensionOnly && isStandaloneMode) continue;

				const isMasterItem = Boolean(item.isMaster || item.master || key === masterKey);
				if (isMasterItem) continue;

				const row = document.createElement("div");
				row.className = "yt-setting-row";

				const labelWrap = document.createElement("label");
				labelWrap.className = "yt-setting-label";
				const inputId = `yt-setting-${key}`;
				labelWrap.htmlFor = inputId;
				labelWrap.textContent = String(item.label || item.title || item.name || key);

				if (item.description || item.tooltip) {
					const desc = document.createElement("span");
					desc.className = "yt-setting-desc";
					desc.textContent = String(item.description || item.tooltip);
					labelWrap.appendChild(desc);
				}

				const type = String(item.type || "checkbox").toLowerCase();
				let controlEl;

				if (type === "select" || type === "quality") {
					const select = document.createElement("select");
					select.id = inputId;
					select.className = "yt-setting-select";
					const opts =
						Array.isArray(item.options) && item.options.length > 0
							? normalizeQualities(item.options)
							: qualities;
					for (const opt of opts) {
						const optionEl = document.createElement("option");
						optionEl.value = opt.value;
						optionEl.textContent = opt.label;
						select.appendChild(optionEl);
					}
					const currentVal = getSettingValue(group.groupId, key);
					setSelectValueSafe(select, group.groupId, key, currentVal);
					select.addEventListener("change", () => saveSetting(group.groupId, key, select.value));
					controlEl = select;
				} else if (type === "number" || type === "range") {
					const input = document.createElement("input");
					input.type = "number";
					input.id = inputId;
					input.className = "yt-setting-number";
					if (item.min !== undefined) input.min = String(item.min);
					if (item.max !== undefined) input.max = String(item.max);
					if (item.step !== undefined) input.step = String(item.step);
					const currentVal = getSettingValue(group.groupId, key);
					input.value = currentVal !== undefined ? String(currentVal) : "";
					input.addEventListener("input", () => {
						const trimmed = input.value.trim();
						if (trimmed === "") return;
						const num = Number(trimmed);
						if (!Number.isFinite(num)) return;
						if (
							item.min !== undefined &&
							Number.isFinite(Number(item.min)) &&
							num < Number(item.min)
						) {
							return;
						}
						if (
							item.max !== undefined &&
							Number.isFinite(Number(item.max)) &&
							num > Number(item.max)
						) {
							return;
						}
						const prevVal = getSettingValue(group.groupId, key);
						if (prevVal === undefined || num !== Number(prevVal)) {
							saveSetting(group.groupId, key, num);
						}
					});
					input.addEventListener("change", () => {
						const trimmed = input.value.trim();
						if (trimmed === "") {
							const prevVal = getSettingValue(group.groupId, key);
							input.value = prevVal !== undefined ? String(prevVal) : "";
							return;
						}
						let num = Number(trimmed);
						if (!Number.isFinite(num)) {
							const prevVal = getSettingValue(group.groupId, key);
							input.value = prevVal !== undefined ? String(prevVal) : "";
							return;
						}
						if (item.min !== undefined && Number.isFinite(Number(item.min))) {
							num = Math.max(Number(item.min), num);
						}
						if (item.max !== undefined && Number.isFinite(Number(item.max))) {
							num = Math.min(Number(item.max), num);
						}
						input.value = String(num);
						saveSetting(group.groupId, key, num);
					});
					controlEl = input;
				} else if (type === "text") {
					const input = document.createElement("input");
					input.type = "text";
					input.id = inputId;
					input.className = "yt-setting-text";
					if (item.placeholder) input.placeholder = String(item.placeholder);
					const currentVal = getSettingValue(group.groupId, key);
					input.value = currentVal !== undefined ? String(currentVal) : "";
					let textDebounceTimer = null;
					const flushTextInput = () => {
						if (textDebounceTimer !== null) {
							clearTimeout(textDebounceTimer);
							textDebounceTimer = null;
							pendingTextFlushes.delete(flushTextInput);
							saveSetting(group.groupId, key, input.value);
						}
					};
					input.addEventListener("input", () => {
						if (textDebounceTimer !== null) {
							clearTimeout(textDebounceTimer);
						}
						pendingTextFlushes.add(flushTextInput);
						textDebounceTimer = setTimeout(() => {
							textDebounceTimer = null;
							pendingTextFlushes.delete(flushTextInput);
							saveSetting(group.groupId, key, input.value);
						}, 200);
					});
					input.addEventListener("change", () => {
						if (textDebounceTimer !== null) {
							clearTimeout(textDebounceTimer);
							textDebounceTimer = null;
						}
						pendingTextFlushes.delete(flushTextInput);
						saveSetting(group.groupId, key, input.value);
					});
					controlEl = input;
				} else {
					const checkbox = document.createElement("input");
					checkbox.type = "checkbox";
					checkbox.id = inputId;
					checkbox.className = "yt-setting-checkbox";
					checkbox.checked = Boolean(getSettingValue(group.groupId, key));
					checkbox.addEventListener("change", () => {
						saveSetting(group.groupId, key, checkbox.checked);
					});
					controlEl = checkbox;
				}

				renderedControls.push({ groupId: group.groupId, key, type, controlEl });
				groupChildControls.push(controlEl);
				row.append(labelWrap, controlEl);
				childrenContainer.appendChild(row);
			}

			if (group.groupId === "shadow-resume-settings") {
				onShadowResumeGroupMount?.(childrenContainer);
			}

			container.appendChild(childrenContainer);
			applyGroupVisualState();
		}
	}

	function syncUI() {
		if (renderedControls.length === 0) {
			render();
			return;
		}
		for (const { groupId, key, type, controlEl } of renderedControls) {
			if (document.activeElement === controlEl) continue;
			const val = getSettingValue(groupId, key);
			if (type === "select" || type === "quality") {
				setSelectValueSafe(controlEl, groupId, key, val);
			} else if (type === "number" || type === "range" || type === "text") {
				controlEl.value = val !== undefined ? String(val) : "";
			} else {
				controlEl.checked = Boolean(val);
			}
		}
		for (const updateCollapsedState of collapsedUpdaters) {
			updateCollapsedState();
		}
		onShadowResumeSettingsChanged?.();
	}

	function hydrate(rawSettings) {
		currentSettings = getMergedSettings(rawSettings);
	}

	function handleStorageChange(newValue) {
		if (echoTracker.consume(newValue)) return;
		currentSettings = getMergedSettings(newValue);
		syncUI();
	}

	return {
		getSettings,
		getSettingValue,
		hydrate,
		handleStorageChange,
		render,
		syncUI,
		flushPendingTextWrites,
	};
}
