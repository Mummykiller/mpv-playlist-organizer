/**
 * YouTube subscription syncing and channel filter-rule management.
 */

import {
	FORBIDDEN_KEYS,
	YT_TOOLS_MATCHES,
	createSerialQueue,
	getYtToolsLogger,
	injectYtToolsIntoSingleTab,
	isAllowedChannelAvatarUrl,
	isYouTubeUrl,
	verifyTabMutationAccess,
} from "./common.js";

const MAX_SUBSCRIBED_CHANNELS = 2000;
const MAX_CHANNEL_RULES = 500;
const VALID_CHANNEL_EXEMPT_FILTERS = new Set([
	"all",
	"live",
	"streamed",
	"upcoming",
	"shorts",
	"members",
	"watched",
	"posts",
	"mixes",
	"duration",
	"keyword",
]);

const enqueueChannelRuleWrite = createSerialQueue();

function normalizeChannelIdentity(source, { strictChannelId = false } = {}) {
	const rawChannelId = typeof source?.channelId === "string" ? source.channelId.trim().slice(0, 64) : "";
	let channelId = rawChannelId;
	if (strictChannelId) {
		const channelIdMatch = rawChannelId.match(/UC[A-Za-z0-9_-]{10,40}/);
		channelId = channelIdMatch ? channelIdMatch[0] : "";
	}
	const rawHandle = typeof source?.handle === "string" ? source.handle.trim().slice(0, 128) : "";
	const handleMatch = rawHandle.match(/@[A-Za-z0-9._-]+/);
	const handle = handleMatch ? handleMatch[0].toLowerCase() : "";
	const name =
		typeof source?.name === "string"
			? source.name.replace(/\s+/g, " ").trim().slice(0, 160)
			: "";
	return { channelId, handle, name };
}

export function sanitizeSubscribedChannels(rawChannels) {
	if (!Array.isArray(rawChannels)) return [];
	const seen = new Set();
	const out = [];
	for (const ch of rawChannels) {
		if (out.length >= MAX_SUBSCRIBED_CHANNELS) break;
		if (!ch || typeof ch !== "object" || Array.isArray(ch)) continue;
		const { channelId, handle, name } = normalizeChannelIdentity(ch);
		if (!channelId && !handle && !name) continue;
		const key = channelId || handle || `name:${name.toLowerCase()}`;
		if (!key || FORBIDDEN_KEYS.has(key) || seen.has(key)) continue;
		seen.add(key);
		out.push({
			key,
			channelId,
			handle,
			name: name || handle || channelId,
			avatar: isAllowedChannelAvatarUrl(ch.avatar) ? ch.avatar : "",
		});
	}
	return out;
}

export function sanitizeChannelFilterRules(rawRules) {
	const out = {};
	if (!rawRules || typeof rawRules !== "object" || Array.isArray(rawRules)) {
		return out;
	}
	let count = 0;
	for (const [rawKey, rule] of Object.entries(rawRules)) {
		if (count >= MAX_CHANNEL_RULES) break;
		if (FORBIDDEN_KEYS.has(rawKey) || !rawKey || rawKey.length > 180) continue;
		if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue;
		const rawFilters = Array.isArray(rule.exemptFilters) ? rule.exemptFilters : [];
		const exemptFilters = [
			...new Set(
				rawFilters
					.map((f) => String(f || "").trim().toLowerCase())
					.filter((f) => VALID_CHANNEL_EXEMPT_FILTERS.has(f))
			),
		];
		if (exemptFilters.length === 0) continue;
		const { channelId, handle, name } = normalizeChannelIdentity(rule);
		const key = String(rule.key || rawKey).trim().slice(0, 180);
		if (!key || FORBIDDEN_KEYS.has(key)) continue;
		out[key] = {
			key,
			channelId,
			handle,
			name: name || handle || channelId || key,
			exemptFilters,
			source: rule.source === "subscription" ? "subscription" : "manual",
			updatedAt:
				typeof rule.updatedAt === "number" && Number.isFinite(rule.updatedAt) && rule.updatedAt > 0
					? rule.updatedAt
					: Date.now(),
		};
		count++;
	}
	return out;
}

function extractBalancedJsonFromText(text, marker) {
	if (typeof text !== "string" || !marker) return null;
	let searchFrom = 0;
	while (searchFrom < text.length) {
		const idx = text.indexOf(marker, searchFrom);
		if (idx === -1) return null;
		searchFrom = idx + marker.length;
		let start = searchFrom;
		while (start < text.length && /\s/.test(text[start])) {
			start++;
		}
		if (start >= text.length || text[start] !== "{") continue;

		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let i = start; i < text.length; i++) {
			const ch = text[i];
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') inString = true;
			else if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) {
					try {
						const parsed = JSON.parse(text.slice(start, i + 1));
						if (parsed && typeof parsed === "object") return parsed;
					} catch (_err) {
						getYtToolsLogger().debug(
							"[YT Tools] Skipping non-JSON ytInitialData candidate:",
							_err?.message || _err
						);
					}
					break;
				}
			}
		}
	}
	return null;
}

function extractChannelsFromYtInitialData(rootObj) {
	const channels = [];
	if (!rootObj || typeof rootObj !== "object") return channels;
	const stack = [rootObj];
	const visited = new Set();

	while (stack.length > 0 && channels.length < MAX_SUBSCRIBED_CHANNELS) {
		const node = stack.pop();
		if (!node || typeof node !== "object" || visited.has(node)) continue;
		visited.add(node);

		if (Array.isArray(node)) {
			for (let i = node.length - 1; i >= 0; i--) {
				stack.push(node[i]);
			}
			continue;
		}

		const cr = node.channelRenderer || node.gridChannelRenderer || node.compactChannelRenderer;
		if (cr && typeof cr === "object") {
			const cid = typeof cr.channelId === "string" ? cr.channelId : "";
			const titleText =
				cr.title?.simpleText ||
				(Array.isArray(cr.title?.runs) ? cr.title.runs.map((r) => r?.text || "").join("") : "");
			const canonicalBase =
				cr.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl ||
				cr.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url ||
				"";
			const handleMatch = String(canonicalBase).match(/\/(@[A-Za-z0-9._-]+)/);
			const thumbs = cr.thumbnail?.thumbnails;
			let avatar = "";
			if (Array.isArray(thumbs) && thumbs.length > 0) {
				const rawThumb = String(thumbs[0]?.url || "");
				avatar = rawThumb.startsWith("//") ? `https:${rawThumb}` : rawThumb;
			}
			channels.push({
				channelId: cid,
				handle: handleMatch ? handleMatch[1] : "",
				name: titleText,
				avatar,
			});
		}

		for (const val of Object.values(node)) {
			if (val && typeof val === "object") stack.push(val);
		}
	}
	return channels;
}

async function fetchSubscriptionsDirectlyFromServiceWorker() {
	if (typeof fetch !== "function") {
		return { success: false, stage: "direct-fetch", error: "fetch API unavailable in service worker" };
	}
	try {
		const signal =
			typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
				? AbortSignal.timeout(8000)
				: undefined;
		const resp = await fetch("https://www.youtube.com/feed/channels", {
			credentials: "include",
			...(signal ? { signal } : {}),
		});
		if (!resp || !resp.ok) {
			return {
				success: false,
				stage: "direct-fetch",
				error: `YouTube /feed/channels returned HTTP ${resp?.status ?? "unknown"}`,
			};
		}
		const html = await resp.text();
		let initialData = null;
		for (const marker of [
			"var ytInitialData =",
			'window["ytInitialData"] =',
			"window['ytInitialData'] =",
			"ytInitialData =",
		]) {
			initialData = extractBalancedJsonFromText(html, marker);
			if (initialData) break;
		}
		if (!initialData) {
			return {
				success: false,
				stage: "direct-parse",
				error: "Could not find ytInitialData in YouTube /feed/channels response (you may not be signed in)",
			};
		}
		const channels = extractChannelsFromYtInitialData(initialData);
		return {
			success: true,
			channels,
			source: "service_worker_fetch",
		};
	} catch (e) {
		return {
			success: false,
			stage: "direct-fetch",
			error: `Direct /feed/channels fetch failed: ${e?.message || String(e)}`,
		};
	}
}

async function sendScrapeMessageToTab(tabId) {
	try {
		return await chrome.tabs.sendMessage(
			tabId,
			{ action: "shinku_yt_scrape_subscriptions" },
			{ frameId: 0 }
		);
	} catch (firstErr) {
		// Some test mocks only accept (tabId, message); only retry without options if it's a signature error
		if (firstErr && /frameId|Invalid invocation/i.test(String(firstErr.message || ""))) {
			return await chrome.tabs.sendMessage(tabId, { action: "shinku_yt_scrape_subscriptions" });
		}
		throw firstErr;
	}
}

/**
 * Popup-only handler for `action: "shinku_yt_sync_subscriptions"`.
 * Queries an open YouTube tab (auto-injecting if stale), asks yt_bridge -> yt_content
 * to scrape the user's subscribed channels from /feed/channels (with DOM fallback),
 * falls back to direct service-worker fetch if needed, sanitizes, and stores them
 * in `shinkuSubscribedChannels`.
 * @param {chrome.runtime.MessageSender} [sender]
 */
export async function handleSyncYouTubeSubscriptions(sender = null) {
	if (sender?.tab) {
		return { success: false, stage: "auth", error: "Forbidden: popup-only operation" };
	}
	const { shinkuYtToolsEnabled } = await chrome.storage.local.get("shinkuYtToolsEnabled");
	if (shinkuYtToolsEnabled !== true) {
		return {
			success: false,
			stage: "disabled",
			error: "Enable YouTube Tools first to sync subscriptions.",
		};
	}

	const stageErrors = [];

	// Stage 1: Try open YouTube tabs (same-origin session + full continuation support)
	if (chrome?.tabs?.query && chrome?.tabs?.sendMessage) {
		let tabs = [];
		try {
			tabs = await chrome.tabs.query({ url: YT_TOOLS_MATCHES });
		} catch (e) {
			stageErrors.push(`tab-query: ${e?.message || e}`);
		}

		const validTabs = (tabs || [])
			.filter((t) => t?.id && isYouTubeUrl(t.url))
			.sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)));

		for (const tab of validTabs.slice(0, 3)) {
			let resp = null;
			let tabErr = null;
			try {
				resp = await sendScrapeMessageToTab(tab.id);
			} catch (e) {
				tabErr = e?.message || String(e);
			}

			// If tab didn't have yt_bridge/yt_content injected (e.g. opened before reload), inject & retry once
			if (
				(!resp || (resp.success === false && resp.stage === "bridge")) &&
				chrome?.scripting?.executeScript
			) {
				const injected = await injectYtToolsIntoSingleTab(tab.id);
				if (injected) {
					await new Promise((r) => setTimeout(r, 450));
					try {
						resp = await sendScrapeMessageToTab(tab.id);
						tabErr = null;
					} catch (retryErr) {
						tabErr = retryErr?.message || String(retryErr);
					}
				}
			}

			if (resp && resp.success === true && Array.isArray(resp.channels) && resp.channels.length > 0) {
				const channels = sanitizeSubscribedChannels(resp.channels);
				const syncedAt = Date.now();
				await chrome.storage.local.set({
					shinkuSubscribedChannels: { syncedAt, channels },
				});
				return {
					success: true,
					count: channels.length,
					syncedAt,
					source: resp.source || "tab",
				};
			}

			if (resp && resp.success === true && Array.isArray(resp.channels) && resp.channels.length === 0) {
				const diag = resp.diagnostics || {};
				stageErrors.push(
					`tab ${tab.id} returned 0 channels (http=${diag.httpStatus ?? "?"}, initialData=${Boolean(diag.hasInitialData)}, fetchErr=${diag.fetchError || "none"}, dom=${diag.domFallbackCount ?? 0})`
				);
			} else if (resp?.error) {
				stageErrors.push(`${resp.stage || "tab"}: ${resp.error}`);
			} else if (tabErr) {
				stageErrors.push(`tab-message(${tab.id}): ${tabErr}`);
			} else {
				stageErrors.push(`tab-message(${tab.id}): empty response`);
			}
		}

		if (validTabs.length === 0 && stageErrors.length === 0) {
			stageErrors.push("no open YouTube tab found");
		}
	} else {
		stageErrors.push("tabs API unavailable");
	}

	// Stage 2: Direct service-worker fallback using host_permissions
	const direct = await fetchSubscriptionsDirectlyFromServiceWorker();
	if (direct.success && Array.isArray(direct.channels) && direct.channels.length > 0) {
		const channels = sanitizeSubscribedChannels(direct.channels);
		const syncedAt = Date.now();
		await chrome.storage.local.set({
			shinkuSubscribedChannels: { syncedAt, channels },
		});
		return {
			success: true,
			count: channels.length,
			syncedAt,
			source: direct.source,
		};
	}

	if (direct.success && Array.isArray(direct.channels) && direct.channels.length === 0) {
		stageErrors.push("direct-fetch: /feed/channels parsed 0 subscriptions (not signed in?)");
	} else if (direct.error) {
		stageErrors.push(`${direct.stage || "direct-fetch"}: ${direct.error}`);
	}

	const summary = stageErrors.join(" | ") || "Unknown subscription sync failure";
	getYtToolsLogger().warn(`[YT Tools] Subscription sync failed: ${summary}`);
	return {
		success: false,
		stage: "sync",
		error: `Sync failed (${summary})`,
	};
}

/**
 * Centralized serialized mutator for `shinkuChannelFilterRules` in chrome.storage.local.
 * Handles `action: "shinku_yt_channel_rule_mutate"` (e.g. one-click Filter-Proof toggle on YouTube).
 * @param {object} request
 * @param {chrome.runtime.MessageSender} [sender]
 */
export async function handleChannelRuleMutation(request, sender = null) {
	if (!request || typeof request !== "object") {
		return { success: false, error: "Invalid channel rule request" };
	}
	const op = request.op;
	const isFromTab = Boolean(sender?.tab);

	if (isFromTab) {
		const access = await verifyTabMutationAccess(sender);
		if (!access.allowed) {
			return { success: false, error: access.error };
		}
	}

	if (op === "import" && isFromTab) {
		return { success: false, error: "Forbidden: popup-only channel rule operation" };
	}

	if (op !== "toggle_all" && op !== "import") {
		return { success: false, error: `Unsupported channel rule op: ${String(op)}` };
	}

	if (op === "import") {
		const sanitizedIncoming = sanitizeChannelFilterRules(request.rules);
		if (Object.keys(sanitizedIncoming).length === 0) {
			return { success: true, imported: 0 };
		}
		return enqueueChannelRuleWrite(async () => {
			const stored = await chrome.storage.local.get(["shinkuChannelFilterRules"]);
			const existingRules = sanitizeChannelFilterRules(stored.shinkuChannelFilterRules);
			const mergedRaw = { ...existingRules, ...sanitizedIncoming };
			const prioritized = {};
			for (const [k, v] of Object.entries(sanitizedIncoming)) {
				prioritized[k] = v;
			}
			for (const [k, v] of Object.entries(mergedRaw)) {
				if (!Object.prototype.hasOwnProperty.call(prioritized, k)) {
					prioritized[k] = v;
				}
			}
			const sanitized = sanitizeChannelFilterRules(prioritized);
			await chrome.storage.local.set({ shinkuChannelFilterRules: sanitized });
			return {
				success: true,
				imported: Object.keys(sanitizedIncoming).length,
				count: Object.keys(sanitized).length,
			};
		});
	}

	const { channelId, handle, name } = normalizeChannelIdentity(request, { strictChannelId: true });
	const fallbackKey = channelId || handle || (name ? `name:${name.toLowerCase()}` : "");
	if (!fallbackKey || FORBIDDEN_KEYS.has(fallbackKey)) {
		return { success: false, error: "Missing channel identifier" };
	}

	return enqueueChannelRuleWrite(async () => {
		const keysToRead = isFromTab
			? ["shinkuChannelFilterRules", "shinkuYtToolsEnabled"]
			: ["shinkuChannelFilterRules"];
		const stored = await chrome.storage.local.get(keysToRead);
		if (isFromTab && stored.shinkuYtToolsEnabled !== true) {
			return { success: false, error: "YouTube Tools disabled" };
		}

		const rules = sanitizeChannelFilterRules(stored.shinkuChannelFilterRules);
		const targetCidLower = channelId.toLowerCase();
		const targetNameLower = name.toLowerCase();
		let matchedKey = null;

		for (const [k, rule] of Object.entries(rules)) {
			if (targetCidLower && rule.channelId && rule.channelId.toLowerCase() === targetCidLower) {
				matchedKey = k;
				break;
			}
			if (handle && rule.handle && rule.handle.toLowerCase() === handle) {
				matchedKey = k;
				break;
			}
			if (k === fallbackKey) {
				matchedKey = k;
				break;
			}
		}
		if (!matchedKey && targetNameLower) {
			for (const [k, rule] of Object.entries(rules)) {
				if (rule.name && rule.name.toLowerCase() === targetNameLower) {
					matchedKey = k;
					break;
				}
			}
		}

		const existing = matchedKey ? rules[matchedKey] : null;
		const existingFilters = Array.isArray(existing?.exemptFilters) ? existing.exemptFilters : [];
		const hadAll = existingFilters.includes("all");
		let isFilterProof = false;

		if (hadAll) {
			// Preserve any granular rules if previously configured; otherwise un-exempt completely
			const granular = existingFilters.filter((f) => f !== "all");
			if (granular.length > 0) {
				rules[matchedKey] = {
					...existing,
					channelId: channelId || existing.channelId || "",
					handle: handle || existing.handle || "",
					name: name || existing.name || handle || channelId || matchedKey,
					exemptFilters: granular,
					updatedAt: Date.now(),
				};
			} else {
				delete rules[matchedKey];
			}
			isFilterProof = false;
		} else {
			const targetKey = matchedKey || fallbackKey;
			const mergedFilters = ["all", ...existingFilters.filter((f) => f !== "all")];
			const nextEntry = {
				key: targetKey,
				channelId: channelId || existing?.channelId || "",
				handle: handle || existing?.handle || "",
				name: name || existing?.name || handle || channelId || targetKey,
				exemptFilters: mergedFilters,
				source: existing?.source === "subscription" ? "subscription" : "manual",
				updatedAt: Date.now(),
			};
			// Put newest/updated rule first if at cap so it isn't dropped
			if (!matchedKey && Object.keys(rules).length >= MAX_CHANNEL_RULES) {
				const oldestKey = Object.keys(rules).sort(
					(a, b) => (rules[a].updatedAt || 0) - (rules[b].updatedAt || 0)
				)[0];
				if (oldestKey) delete rules[oldestKey];
			}
			rules[targetKey] = nextEntry;
			isFilterProof = true;
		}

		const sanitized = sanitizeChannelFilterRules(rules);
		await chrome.storage.local.set({ shinkuChannelFilterRules: sanitized });
		return {
			success: true,
			key: matchedKey || fallbackKey,
			isFilterProof,
			count: Object.keys(sanitized).length,
		};
	});
}
