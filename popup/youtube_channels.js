// popup/youtube_channels.js
// YouTube channel filter-proofing and subscription sync controller.

import {
	cloneSnapshot,
	createEchoSuppressionTracker,
	createShowMoreButton,
	DEFAULT_CHANNEL_FILTER_CATEGORIES,
	FORBIDDEN_KEYS,
	isAllowedChannelAvatarUrl,
	MAX_CHANNEL_RULES,
	VALID_CHANNEL_FILTER_IDS,
} from "./youtube_helpers.js";

const CHANNELS_PAGE_SIZE = 50;

export function normalizeChannelRulesMap(raw) {
	const out = {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
	let count = 0;
	for (const [k, rule] of Object.entries(raw)) {
		if (count >= MAX_CHANNEL_RULES) break;
		if (FORBIDDEN_KEYS.has(k) || !rule || typeof rule !== "object" || Array.isArray(rule)) continue;
		const exemptFilters = [
			...new Set(
				(Array.isArray(rule.exemptFilters) ? rule.exemptFilters : [])
					.map((f) => String(f || "").trim().toLowerCase())
					.filter((f) => VALID_CHANNEL_FILTER_IDS.has(f))
			),
		];
		if (exemptFilters.length === 0) continue;
		const key = String(rule.key || k).trim().slice(0, 128);
		if (!key || FORBIDDEN_KEYS.has(key)) continue;
		out[key] = {
			key,
			channelId: typeof rule.channelId === "string" ? rule.channelId.trim().slice(0, 128) : "",
			handle: typeof rule.handle === "string" ? rule.handle.trim().toLowerCase().slice(0, 128) : "",
			name: typeof rule.name === "string" ? rule.name.trim().slice(0, 128) : key,
			exemptFilters,
			source: rule.source === "subscription" ? "subscription" : "manual",
			updatedAt: Number(rule.updatedAt) || 0,
		};
		count++;
	}
	return out;
}

export function normalizeSubscribedData(raw) {
	if (!raw || typeof raw !== "object") return { syncedAt: 0, channels: [] };
	const syncedAt = Number(raw.syncedAt) || 0;
	const rawList = Array.isArray(raw.channels) ? raw.channels : [];
	const channels = [];
	const seen = new Set();
	for (const ch of rawList) {
		if (!ch || typeof ch !== "object" || Array.isArray(ch)) continue;
		const channelId = typeof ch.channelId === "string" ? ch.channelId.trim() : "";
		const handle = typeof ch.handle === "string" ? ch.handle.trim().toLowerCase() : "";
		const name = typeof ch.name === "string" ? ch.name.trim() : "";
		const key = String(
			ch.key || channelId || handle || (name ? `name:${name.toLowerCase()}` : "")
		).trim();
		if (!key || FORBIDDEN_KEYS.has(key) || seen.has(key)) continue;
		seen.add(key);
		channels.push({
			key,
			channelId,
			handle,
			name: name || handle || channelId || key,
			avatar: isAllowedChannelAvatarUrl(ch.avatar) ? ch.avatar : "",
		});
	}
	return { syncedAt, channels };
}

export function parseManualChannelInput(rawInput) {
	const cleaned = String(rawInput || "").replace(/\s+/g, " ").trim();
	if (!cleaned) return null;
	const handleMatch = cleaned.match(/@[A-Za-z0-9._-]+/);
	const idMatch = cleaned.match(/\bUC[A-Za-z0-9_-]{10,40}\b/);
	const handle = handleMatch ? handleMatch[0].toLowerCase() : "";
	const channelId = idMatch ? idMatch[0] : "";
	const name =
		handle && cleaned.toLowerCase() === handle
			? handle
			: channelId && cleaned === channelId
				? channelId
				: cleaned.replace(/^https?:\/\/(www\.)?youtube\.com\/?/i, "").trim() || handle || channelId;
	const key = channelId || handle || `name:${name.toLowerCase()}`;
	if (!key || FORBIDDEN_KEYS.has(key)) return null;
	return {
		key,
		channelId,
		handle,
		name: name.slice(0, 160),
	};
}

export function createChannelsController({
	channelsTabBtn,
	syncSubsBtn,
	syncSubsMetaEl,
	manualChannelInput,
	manualChannelAddBtn,
	channelSearchInput,
	channelFilterPills = [],
	channelsListEl,
	channelsEmptyEl,
	showStatus,
} = {}) {
	let currentChannelRules = {};
	let currentSubscribed = { syncedAt: 0, channels: [] };
	let channelSearchQuery = "";
	let channelListFilter = "all";
	let channelsVisibleLimit = CHANNELS_PAGE_SIZE;
	let channelRulesWriteQueue = Promise.resolve();
	const echoTracker = createEchoSuppressionTracker();
	let channelRulesWriteSeq = 0;
	let isSyncingSubscriptions = false;

	function getChannelFilterCategories() {
		const raw = globalThis.SHINKU_YT_CHANNEL_FILTER_CATEGORIES;
		if (Array.isArray(raw) && raw.length > 0) {
			return raw;
		}
		return DEFAULT_CHANNEL_FILTER_CATEGORIES;
	}

	function saveChannelRules(nextRules) {
		const prevRules = currentChannelRules;
		const normalized = normalizeChannelRulesMap(nextRules);
		currentChannelRules = normalized;
		render();

		const mySeq = ++channelRulesWriteSeq;
		const snapshot = cloneSnapshot(normalized);
		const sig = JSON.stringify(snapshot);
		echoTracker.beginPending();

		const nextWrite = channelRulesWriteQueue.then(async () => {
			echoTracker.track(sig);
			try {
				await chrome.storage.local.set({ shinkuChannelFilterRules: snapshot });
			} catch (err) {
				echoTracker.untrack(sig);
				if (mySeq === channelRulesWriteSeq) {
					currentChannelRules = prevRules;
					render();
				}
				showStatus?.(`Failed to save channel filter rules: ${err.message}`, true);
			} finally {
				echoTracker.endPending();
			}
		});
		channelRulesWriteQueue = nextWrite.catch((err) => {
			console.debug("[YT Tools] Channel rules write queue error:", err);
		});
		return nextWrite;
	}

	function findMatchingRuleKey(row) {
		if (Object.prototype.hasOwnProperty.call(currentChannelRules, row.key)) {
			return row.key;
		}
		const lowerId = (row.channelId || "").toLowerCase();
		const lowerHandle = (row.handle || "").toLowerCase();
		const lowerName = (row.name || "").toLowerCase();
		for (const [k, rule] of Object.entries(currentChannelRules)) {
			if (lowerId && rule.channelId && rule.channelId.toLowerCase() === lowerId) return k;
			if (lowerHandle && rule.handle && rule.handle.toLowerCase() === lowerHandle) return k;
			if (lowerName && rule.name && rule.name.toLowerCase() === lowerName) return k;
		}
		return null;
	}

	function getMergedChannelRows() {
		const rows = [];
		const matchedRuleKeys = new Set();

		for (const sub of currentSubscribed.channels) {
			const ruleKey = findMatchingRuleKey(sub);
			if (ruleKey) matchedRuleKeys.add(ruleKey);
			rows.push({
				key: ruleKey || sub.key,
				channelId: sub.channelId || (ruleKey ? currentChannelRules[ruleKey].channelId : ""),
				handle: sub.handle || (ruleKey ? currentChannelRules[ruleKey].handle : ""),
				name: sub.name || (ruleKey ? currentChannelRules[ruleKey].name : sub.key),
				avatar: sub.avatar || "",
				isSubscribed: true,
				rule: ruleKey ? currentChannelRules[ruleKey] : null,
			});
		}

		for (const [k, rule] of Object.entries(currentChannelRules)) {
			if (matchedRuleKeys.has(k)) continue;
			rows.push({
				key: k,
				channelId: rule.channelId || "",
				handle: rule.handle || "",
				name: rule.name || rule.handle || rule.channelId || k,
				avatar: "",
				isSubscribed: false,
				rule,
			});
		}

		rows.sort((a, b) => {
			const aProt = a.rule ? 1 : 0;
			const bProt = b.rule ? 1 : 0;
			if (aProt !== bProt) return bProt - aProt;
			return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
		});

		return rows;
	}

	function setChannelProtection(row, enabled, customFilters = null) {
		const nextRules = { ...currentChannelRules };
		const existingKey = findMatchingRuleKey(row) || row.key;
		if (!enabled) {
			delete nextRules[existingKey];
			saveChannelRules(nextRules);
			return;
		}
		const filters =
			Array.isArray(customFilters) && customFilters.length > 0 ? customFilters : ["all"];
		nextRules[existingKey] = {
			key: existingKey,
			channelId: row.channelId || "",
			handle: row.handle || "",
			name: row.name || row.handle || row.channelId || existingKey,
			exemptFilters: filters,
			source: row.isSubscribed ? "subscription" : "manual",
			updatedAt: Date.now(),
		};
		saveChannelRules(nextRules);
	}

	function toggleChannelFilterChip(row, categoryId) {
		const existingKey = findMatchingRuleKey(row) || row.key;
		const existingRule = currentChannelRules[existingKey];
		if (!existingRule) {
			setChannelProtection(row, true, [categoryId]);
			return;
		}
		const current = Array.isArray(existingRule.exemptFilters)
			? existingRule.exemptFilters
			: ["all"];
		let nextFilters;
		if (categoryId === "all") {
			nextFilters = ["all"];
		} else if (current.includes("all")) {
			// Switching from "All" to a specific filter selects that filter to start customizing
			nextFilters = [categoryId];
		} else if (current.includes(categoryId)) {
			nextFilters = current.filter((id) => id !== categoryId);
			if (nextFilters.length === 0) {
				setChannelProtection(row, false);
				return;
			}
		} else {
			nextFilters = [...current, categoryId];
		}
		setChannelProtection(row, true, nextFilters);
	}

	function updateChannelsTabBadge() {
		const protectedCount = Object.keys(currentChannelRules).length;
		if (channelsTabBtn) {
			channelsTabBtn.textContent = protectedCount > 0 ? `Channels (${protectedCount})` : "Channels";
		}
		const subCount = currentSubscribed.channels.length;
		channelFilterPills.forEach((pill) => {
			const mode = pill.dataset.channelFilter;
			if (mode === "protected") {
				pill.textContent = `Protected (${protectedCount})`;
			} else if (mode === "subscribed") {
				pill.textContent = `Subscribed (${subCount})`;
			} else if (mode === "all") {
				pill.textContent = "All";
			}
			pill.classList.toggle("active", mode === channelListFilter);
		});
		if (syncSubsMetaEl) {
			if (currentSubscribed.syncedAt > 0) {
				const count = currentSubscribed.channels.length;
				syncSubsMetaEl.textContent = `${count} subscription${count === 1 ? "" : "s"} synced`;
			} else {
				syncSubsMetaEl.textContent = "Not synced yet";
			}
		}
	}

	function render() {
		updateChannelsTabBadge();
		if (!channelsListEl || !channelsEmptyEl) return;
		channelsListEl.replaceChildren();

		const allRows = getMergedChannelRows();
		const q = channelSearchQuery.trim().toLowerCase();
		const filtered = allRows.filter((row) => {
			if (channelListFilter === "protected" && !row.rule) return false;
			if (channelListFilter === "subscribed" && !row.isSubscribed) return false;
			if (q) {
				const hay = `${row.name} ${row.handle} ${row.channelId}`.toLowerCase();
				if (!hay.includes(q)) return false;
			}
			return true;
		});

		if (filtered.length === 0) {
			channelsListEl.style.display = "none";
			channelsEmptyEl.style.display = "block";
			if (allRows.length > 0) {
				channelsEmptyEl.textContent =
					channelListFilter === "protected"
						? "No filter-proofed channels yet. Switch to All or Subscribed to protect channels."
						: "No channels match your search.";
			} else {
				channelsEmptyEl.textContent =
					"No channels yet. Click Sync Subscriptions with a YouTube tab open, or add a @handle or channel name above.";
			}
			return;
		}

		channelsListEl.style.display = "flex";
		channelsEmptyEl.style.display = "none";

		const categories = getChannelFilterCategories();
		const visibleRows = filtered.slice(0, channelsVisibleLimit);

		for (const row of visibleRows) {
			const isProtected = Boolean(row.rule);
			const card = document.createElement("div");
			card.className = isProtected ? "yt-channel-card is-protected" : "yt-channel-card";

			const topRow = document.createElement("div");
			topRow.className = "yt-channel-card-top";

			const info = document.createElement("div");
			info.className = "yt-channel-info";

			const nameEl = document.createElement("div");
			nameEl.className = "yt-channel-name";
			nameEl.textContent = row.name;

			const subMeta = document.createElement("div");
			subMeta.className = "yt-channel-submeta";
			const parts = [];
			if (row.handle && row.handle.toLowerCase() !== row.name.toLowerCase()) {
				parts.push(row.handle);
			}
			parts.push(row.isSubscribed ? "Subscribed" : "Manual");
			subMeta.textContent = parts.join(" · ");

			info.append(nameEl, subMeta);

			const actions = document.createElement("div");
			actions.className = "yt-channel-actions";

			const switchLabel = document.createElement("label");
			switchLabel.className = "yt-toggle-switch yt-channel-toggle";
			switchLabel.title = isProtected ? "Disable filter-proofing" : "Enable filter-proofing";
			const toggleInput = document.createElement("input");
			toggleInput.type = "checkbox";
			toggleInput.checked = isProtected;
			toggleInput.setAttribute("aria-label", `Filter-proof ${row.name}`);
			toggleInput.addEventListener("change", () => {
				setChannelProtection(row, toggleInput.checked);
			});
			const slider = document.createElement("span");
			slider.className = "yt-toggle-slider";
			switchLabel.append(toggleInput, slider);
			actions.appendChild(switchLabel);

			if (!row.isSubscribed) {
				const removeBtn = document.createElement("button");
				removeBtn.type = "button";
				removeBtn.className = "yt-lib-remove-btn";
				removeBtn.title = "Remove manual channel";
				removeBtn.setAttribute("aria-label", `Remove ${row.name}`);
				removeBtn.textContent = "×";
				removeBtn.addEventListener("click", () => {
					setChannelProtection(row, false);
				});
				actions.appendChild(removeBtn);
			}

			topRow.append(info, actions);
			card.appendChild(topRow);

			if (isProtected) {
				const chipsWrap = document.createElement("div");
				chipsWrap.className = "yt-channel-chips";
				const activeSet = new Set(row.rule.exemptFilters || ["all"]);
				const isAll = activeSet.has("all");

				for (const cat of categories) {
					const chip = document.createElement("button");
					chip.type = "button";
					const isActive = cat.id === "all" ? isAll : !isAll && activeSet.has(cat.id);
					chip.className = isActive ? "yt-channel-chip active" : "yt-channel-chip";
					chip.textContent = cat.label;
					chip.setAttribute("aria-pressed", String(isActive));
					chip.addEventListener("click", () => {
						toggleChannelFilterChip(row, cat.id);
					});
					chipsWrap.appendChild(chip);
				}
				card.appendChild(chipsWrap);
			}

			channelsListEl.appendChild(card);
		}

		const remaining = filtered.length - visibleRows.length;
		if (remaining > 0) {
			channelsListEl.appendChild(
				createShowMoreButton(remaining, () => {
					channelsVisibleLimit += CHANNELS_PAGE_SIZE;
					render();
				})
			);
		}
	}

	async function triggerSyncSubscriptions() {
		if (isSyncingSubscriptions) return;
		isSyncingSubscriptions = true;
		if (syncSubsBtn) {
			syncSubsBtn.disabled = true;
			syncSubsBtn.textContent = "Syncing...";
		}
		try {
			const resp = await chrome.runtime.sendMessage({
				action: "shinku_yt_sync_subscriptions",
			});
			if (!resp) {
				showStatus?.(
					"Sync failed: no response from background service worker (try reloading the extension).",
					true
				);
			} else if (resp.success === false) {
				const stagePrefix = resp.stage ? `[${resp.stage}] ` : "";
				showStatus?.(
					resp.error
						? `${stagePrefix}${resp.error}`
						: `${stagePrefix}Failed to sync YouTube subscriptions.`,
					true
				);
			} else if (resp.count === 0) {
				showStatus?.("No subscriptions found. Make sure you are signed into YouTube.", true);
			} else {
				showStatus?.(
					`Synced ${resp.count} YouTube subscription${resp.count === 1 ? "" : "s"}.`
				);
			}
		} catch (err) {
			showStatus?.(`Failed to sync subscriptions: ${err?.message || String(err)}`, true);
		} finally {
			isSyncingSubscriptions = false;
			if (syncSubsBtn) {
				syncSubsBtn.disabled = false;
				syncSubsBtn.textContent = "Sync Subscriptions";
			}
		}
	}

	function handleAddManualChannel() {
		if (!manualChannelInput) return;
		const parsed = parseManualChannelInput(manualChannelInput.value);
		if (!parsed) {
			showStatus?.("Enter a @handle or channel name.", true);
			return;
		}
		manualChannelInput.value = "";
		setChannelProtection(
			{
				...parsed,
				isSubscribed: false,
			},
			true,
			["all"]
		);
		showStatus?.(`Filter-proofed ${parsed.name}.`);
	}

	function bindEvents() {
		if (syncSubsBtn) {
			syncSubsBtn.addEventListener("click", () => {
				triggerSyncSubscriptions();
			});
		}
		if (manualChannelAddBtn) {
			manualChannelAddBtn.addEventListener("click", () => {
				handleAddManualChannel();
			});
		}
		if (manualChannelInput) {
			manualChannelInput.addEventListener("keydown", (e) => {
				if (e.key === "Enter") {
					e.preventDefault();
					handleAddManualChannel();
				}
			});
		}
		if (channelSearchInput) {
			channelSearchInput.addEventListener("input", () => {
				channelSearchQuery = channelSearchInput.value || "";
				channelsVisibleLimit = CHANNELS_PAGE_SIZE;
				render();
			});
		}
		channelFilterPills.forEach((pill) => {
			pill.addEventListener("click", () => {
				const nextFilter = pill.dataset.channelFilter;
				if (nextFilter === "all" || nextFilter === "protected" || nextFilter === "subscribed") {
					channelListFilter = nextFilter;
					channelsVisibleLimit = CHANNELS_PAGE_SIZE;
					render();
				}
			});
		});
	}

	function hydrate(rawRules, rawSubscribed) {
		currentChannelRules = normalizeChannelRulesMap(rawRules);
		currentSubscribed = normalizeSubscribedData(rawSubscribed);
		render();
	}

	function handleSubscribedChange(newValue) {
		currentSubscribed = normalizeSubscribedData(newValue);
		render();
	}

	function handleRulesChange(newValue) {
		if (echoTracker.consume(newValue)) return;
		currentChannelRules = normalizeChannelRulesMap(newValue);
		render();
	}

	return {
		bindEvents,
		hydrate,
		handleSubscribedChange,
		handleRulesChange,
		render,
	};
}
