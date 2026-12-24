/**
 * YouTube Tools unit tests: six enhancements suite.
 */
const assert = require("node:assert").strict;
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { ROOT, createChromeMock, runScriptInDom } = require("./yt_tools_test_harness.js");

async function testYtSixEnhancements() {
	// 1. Shadow Progress Bar & "Done" Badge on Thumbnails (classic + modern + toggle/cleanup)
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<ytd-rich-item-renderer>
					<ytd-thumbnail><a href="/watch?v=progVid0001"></a></ytd-thumbnail>
				</ytd-rich-item-renderer>
				<yt-lockup-view-model>
					<a href="/watch?v=doneVid0002">
						<yt-thumbnail-view-model></yt-thumbnail-view-model>
					</a>
				</yt-lockup-view-model>
			</body></html>`,
			{ url: "https://www.youtube.com/", runScripts: "outside-only" }
		);
		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			assert.strictEqual(
				settings["shadow-resume-settings"]["shadow-resume-thumbnail-overlays"],
				true,
				"shadow-resume-thumbnail-overlays should default to true"
			);

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			const now = Date.now();
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							progVid0001: { videoId: "progVid0001", time: 250, duration: 1000, updatedAt: now },
							doneVid0002: {
								videoId: "doneVid0002",
								time: 990,
								duration: 1000,
								updatedAt: now,
								completed: true,
								completedAt: now,
							},
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			const bar = dom.window.document.querySelector("ytd-thumbnail > .shinku-shadow-thumb-bar");
			const fill = bar?.querySelector(".shinku-shadow-thumb-fill");
			assert.ok(bar && fill, "In-progress classic card should render shadow progress bar");
			assert.strictEqual(parseFloat(fill.style.width), 25);

			const doneBadge = dom.window.document.querySelector(
				"yt-thumbnail-view-model > .shinku-shadow-done-badge"
			);
			assert.ok(doneBadge, "Completed modern card should render Done badge");
			assert.strictEqual(doneBadge.textContent, "Done");

			// Toggle OFF -> overlays cleaned up immediately
			const disabledOverlaySettings = JSON.parse(JSON.stringify(settings));
			disabledOverlaySettings["shadow-resume-settings"]["shadow-resume-thumbnail-overlays"] = false;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__updateUserSetting", data: disabledOverlaySettings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(
				dom.window.document.querySelectorAll(".shinku-shadow-thumb-bar, .shinku-shadow-done-badge").length,
				0,
				"Disabling shadow-resume-thumbnail-overlays must immediately remove overlays"
			);

			// Toggle ON -> overlays restored
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__updateUserSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(
				dom.window.document.querySelectorAll(".shinku-shadow-thumb-bar").length,
				1,
				"Re-enabling overlay toggle must restore progress bar"
			);
			assert.strictEqual(
				dom.window.document.querySelectorAll(".shinku-shadow-done-badge").length,
				1,
				"Re-enabling overlay toggle must restore Done badge"
			);

			// Clearing shadow resume cleans up overlays
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__updatingShadowResume", data: {} },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(
				dom.window.document.querySelectorAll(".shinku-shadow-thumb-bar, .shinku-shadow-done-badge").length,
				0,
				"Clearing shadow resume must clean up overlays"
			);
		} finally {
			dom.window.close();
		}
	}

	// 2 & 6. Duration Filter + Peek Hidden with Reason Tags + Channel Exemption for duration
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<ytd-video-renderer id="card-short-clip">
					<ytd-thumbnail-overlay-time-status-renderer><span id="text">0:45</span></ytd-thumbnail-overlay-time-status-renderer>
					<a id="video-title">Clickbait Clip</a>
					<ytd-channel-name><a href="/@normalchan">NormalChan</a></ytd-channel-name>
				</ytd-video-renderer>
				<yt-lockup-view-model id="card-long-vod">
					<yt-thumbnail-badge-view-model><badge-shape class="yt-badge-shape__text">2:30:00</badge-shape></yt-thumbnail-badge-view-model>
					<h3 class="yt-lockup-metadata-view-model__title">Long VOD</h3>
					<a href="/@exemptchan">ExemptChan</a>
				</yt-lockup-view-model>
				<ytd-video-renderer id="card-live">
					<ytd-thumbnail-overlay-time-status-renderer overlay-style="LIVE"><span id="text">LIVE</span></ytd-thumbnail-overlay-time-status-renderer>
					<a id="video-title">Live Stream</a>
				</ytd-video-renderer>
				<ytd-video-renderer id="card-normal">
					<ytd-thumbnail-overlay-time-status-renderer><span id="text">12:30</span></ytd-thumbnail-overlay-time-status-renderer>
					<a id="video-title">Regular Video</a>
				</ytd-video-renderer>
			</body></html>`,
			{ url: "https://www.youtube.com/", runScripts: "outside-only" }
		);
		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			assert.ok(
				dom.window.SHINKU_YT_CHANNEL_FILTER_CATEGORIES.some((c) => c.id === "duration"),
				"duration category must exist in SHINKU_YT_CHANNEL_FILTER_CATEGORIES"
			);
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["frame-removal-settings"]["live-removal"] = false;
			settings["frame-removal-settings"]["duration-filter-enable"] = true;
			settings["frame-removal-settings"]["min-duration-sec"] = 120;
			settings["frame-removal-settings"]["max-duration-sec"] = 3600;
			settings["frame-removal-settings"]["blocked-keywords"] = "clickbait";

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			const shortCard = dom.window.document.getElementById("card-short-clip");
			const longCard = dom.window.document.getElementById("card-long-vod");
			const liveCard = dom.window.document.getElementById("card-live");
			const normalCard = dom.window.document.getElementById("card-normal");

			assert.strictEqual(shortCard.style.display, "none", "Short non-Short clip (<120s) should be hidden");
			assert.strictEqual(longCard.style.display, "none", "Long VOD (>3600s) should be hidden");
			assert.notStrictEqual(liveCard.style.display, "none", "LIVE badge must be ignored by duration filter");
			assert.notStrictEqual(normalCard.style.display, "none", "Normal 12:30 video must stay visible");

			// Peek Hidden ON -> unhides cards with dashed outline class and reason pill
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__peekHidden", data: { enabled: true } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.notStrictEqual(shortCard.style.display, "none", "Peek Hidden ON must unhide filtered card");
			assert.ok(shortCard.classList.contains("shinku-peek-hidden"));
			const shortBadge = shortCard.querySelector(".shinku-peek-reason-badge");
			assert.ok(shortBadge, "Peek Hidden must render reason pill");
			assert.ok(
				shortBadge.textContent.includes("duration") && shortBadge.textContent.includes("keyword"),
				`Reason pill should show all matched reasons, got: ${shortBadge.textContent}`
			);

			// Peek Hidden OFF -> immediately restores hiding without reload
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__peekHidden", data: { enabled: false } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(shortCard.style.display, "none", "Peek Hidden OFF must immediately re-hide card");
			assert.strictEqual(shortCard.querySelector(".shinku-peek-reason-badge"), null);

			// Exempt @exemptchan from "duration" -> longCard is restored
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__updateChannelFilterRules",
						data: {
							"@exemptchan": {
								key: "@exemptchan",
								handle: "@exemptchan",
								name: "ExemptChan",
								exemptFilters: ["duration"],
							},
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.notStrictEqual(
				longCard.style.display,
				"none",
				"Channel exempted from duration filter must not be hidden"
			);
			assert.strictEqual(shortCard.style.display, "none", "Non-exempt card must remain hidden");
		} finally {
			dom.window.close();
		}
	}

	// 3. One-Click "Filter-Proof Channel" on YouTube + handleChannelRuleMutation
	{
		const mock = createChromeMock({
			shinkuYtToolsEnabled: true,
			shinkuChannelFilterRules: {
				"@granchan": {
					key: "@granchan",
					handle: "@granchan",
					name: "Granular Channel",
					exemptFilters: ["live"],
					source: "manual",
					updatedAt: 1000,
				},
			},
		});
		const prevChrome = globalThis.chrome;
		try {
			globalThis.chrome = mock.chrome;
			const { handleChannelRuleMutation } = await import("../../background/yt_tools_service.js");
			const ytSender = { tab: { id: 1, url: "https://www.youtube.com/watch?v=abc12345678" } };

			// Toggle ON on channel with existing granular rule -> adds "all" while preserving "live"
			const onRes = await handleChannelRuleMutation(
				{ op: "toggle_all", handle: "@granchan", name: "Granular Channel" },
				ytSender
			);
			assert.strictEqual(onRes.success, true);
			assert.strictEqual(onRes.isFilterProof, true);
			assert.deepStrictEqual(
				mock.localData.shinkuChannelFilterRules["@granchan"].exemptFilters,
				["all", "live"],
				"Toggling all ON must preserve existing granular filters"
			);

			// Toggle OFF -> removes "all" and preserves "live"
			const offRes = await handleChannelRuleMutation(
				{ op: "toggle_all", handle: "@granchan", name: "Granular Channel" },
				ytSender
			);
			assert.strictEqual(offRes.success, true);
			assert.strictEqual(offRes.isFilterProof, false);
			assert.deepStrictEqual(
				mock.localData.shinkuChannelFilterRules["@granchan"].exemptFilters,
				["live"],
				"Toggling all OFF must preserve previously configured granular filters"
			);

			// Toggle ON then OFF on a brand-new channel -> adds then removes completely
			const newOn = await handleChannelRuleMutation(
				{ op: "toggle_all", channelId: "UC1234567890abcdef", handle: "@newchan", name: "New Chan" },
				ytSender
			);
			assert.strictEqual(newOn.isFilterProof, true);
			assert.ok(mock.localData.shinkuChannelFilterRules.UC1234567890abcdef);
			const newOff = await handleChannelRuleMutation(
				{ op: "toggle_all", channelId: "UC1234567890abcdef", handle: "@newchan", name: "New Chan" },
				ytSender
			);
			assert.strictEqual(newOff.isFilterProof, false);
			assert.strictEqual(mock.localData.shinkuChannelFilterRules.UC1234567890abcdef, undefined);
		} finally {
			globalThis.chrome = prevChrome;
		}

		// DOM injection on /watch page + click + cleanup on disable
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<ytd-watch-metadata>
					<div id="owner">
						<ytd-channel-name><a href="/@watchchan">WatchChan</a></ytd-channel-name>
					</div>
				</ytd-watch-metadata>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=chanBtn0001", runScripts: "outside-only" }
		);
		try {
			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});
			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			const btn = dom.window.document.getElementById("shinku-channel-filter-proof-btn");
			assert.ok(btn, "Filter-Proof button should be injected on /watch page");
			assert.strictEqual(btn.getAttribute("aria-pressed"), "false");
			btn.click();
			const toggleMsg = posted.find((m) => m?.type === "SHINKU__toggleChannelFilterProof");
			assert.ok(toggleMsg, "Clicking Filter-Proof button must post SHINKU__toggleChannelFilterProof");
			assert.strictEqual(toggleMsg.data.handle, "@watchchan");

			// Live update when channel rules arrive
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__updateChannelFilterRules",
						data: {
							"@watchchan": { key: "@watchchan", handle: "@watchchan", name: "WatchChan", exemptFilters: ["all"] },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(btn.getAttribute("aria-pressed"), "true");
			assert.strictEqual(btn.textContent, "✓ Filter-Proof");

			// Clean up on toolsDisabled
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__toolsDisabled", data: {} },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(
				dom.window.document.getElementById("shinku-channel-filter-proof-btn"),
				null,
				"Filter-Proof button must be removed when tools are disabled"
			);
		} finally {
			dom.window.close();
		}
	}

	// 4. Shadow Resume -> MPV Handoff (Main Extension Only)
	{
		const {
			resolveShadowResumeTimestamp,
			applyShadowResumeHandoffToItem,
		} = await import("../../background/shadow_resume_handoff.js");
		const now = Date.now();
		const baseSnapshot = {
			shinkuYtToolsEnabled: true,
			shinkuExtensionSettings: {
				"shadow-resume-settings": {
					"shadow-resume-master": true,
					"shadow-resume-retention-days": 7,
					"shadow-resume-complete-percent": 95,
					"shadow-resume-complete-remaining-sec": 20,
				},
				"video-player-settings": {
					"video-settings": true,
					"force-seek-to-saved": true,
				},
			},
			shinkuShadowResume: {
				activeVid01: { videoId: "activeVid01", time: 345, duration: 1200, updatedAt: now },
				doneVid0002: {
					videoId: "doneVid0002",
					time: 1190,
					duration: 1200,
					updatedAt: now,
					completed: true,
					completedAt: now,
				},
				expiredVid3: {
					videoId: "expiredVid3",
					time: 200,
					duration: 1200,
					updatedAt: now - 10 * 86400 * 1000,
				},
				libOwned004: { videoId: "libOwned004", time: 400, duration: 1200, updatedAt: now },
			},
			shinkuLibrary: {
				libOwned004: { id: "libOwned004", currentTime: 600, duration: 1200, done: false },
			},
		};

		// Falls back to shadow resume when resumeTime < 10 and no ?t=/#t=
		const resActive = await applyShadowResumeHandoffToItem(
			{ url: "https://www.youtube.com/watch?v=activeVid01", resumeTime: 4 },
			baseSnapshot
		);
		assert.strictEqual(resActive.resumeTime, 345, "Should hand off active shadow resume timestamp to MPV");

		// Explicit ?t= or #t= must not be overridden
		assert.strictEqual(
			resolveShadowResumeTimestamp(
				{ url: "https://www.youtube.com/watch?v=activeVid01&t=90s", resumeTime: 0 },
				baseSnapshot,
				now
			),
			null,
			"Explicit ?t= must prevent shadow handoff"
		);
		assert.strictEqual(
			resolveShadowResumeTimestamp(
				{ url: "https://www.youtube.com/watch?v=activeVid01#t=90", resumeTime: 0 },
				baseSnapshot,
				now
			),
			null,
			"Explicit #t= must prevent shadow handoff"
		);

		// Existing resumeTime >= 10s must not be overridden
		assert.strictEqual(
			resolveShadowResumeTimestamp(
				{ url: "https://www.youtube.com/watch?v=activeVid01", resumeTime: 25 },
				baseSnapshot,
				now
			),
			null,
			"Existing resumeTime >= 10s must not be overridden"
		);

		// Yields to active shinkuLibrary bookmark
		assert.strictEqual(
			resolveShadowResumeTimestamp(
				{ url: "https://www.youtube.com/watch?v=libOwned004", resumeTime: 0 },
				baseSnapshot,
				now
			),
			null,
			"Shadow handoff must yield to active shinkuLibrary bookmark"
		);

		// Completed or expired shadow entries must not be used
		assert.strictEqual(
			resolveShadowResumeTimestamp(
				{ url: "https://www.youtube.com/watch?v=doneVid0002", resumeTime: 0 },
				baseSnapshot,
				now
			),
			null,
			"Completed shadow entry must not be handed off"
		);
		assert.strictEqual(
			resolveShadowResumeTimestamp(
				{ url: "https://www.youtube.com/watch?v=expiredVid3", resumeTime: 0 },
				baseSnapshot,
				now
			),
			null,
			"Expired shadow entry must not be handed off"
		);
	}

	// 5. Collapsible "Recent Shadow" Drawer + Peek Hidden Toggle in Popup
	{
		const popupHtml = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
		const dom = new JSDOM(popupHtml, { url: "chrome-extension://test/popup.html" });
		const prevDoc = globalThis.document;
		const prevWin = globalThis.window;
		const prevChrome = globalThis.chrome;
		const prevDefaults = globalThis.SHINKU_YT_DEFAULTS;
		const prevSchema = globalThis.SHINKU_YT_UI_SCHEMA;
		try {
			globalThis.document = dom.window.document;
			globalThis.window = dom.window;
			const now = Date.now();
			const openedUrls = [];
			const promotedPayloads = [];
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuShadowResume: {
					recentVid01: {
						videoId: "recentVid01",
						title: "<img src=x onerror=alert(1)> My Video",
						time: 125,
						duration: 600,
						updatedAt: now,
					},
					recentVid02: {
						videoId: "recentVid02",
						time: 45,
						duration: 300,
						updatedAt: now - 5000,
					},
				},
			});
			mock.chrome.tabs = {
				create: async (opts) => {
					openedUrls.push(opts.url);
				},
			};
			mock.chrome.runtime.sendMessage = async (msg) => {
				if (msg?.action === "shinku_yt_library_mutate" && msg.op === "save") {
					promotedPayloads.push(msg);
					return { success: true };
				}
				return { success: true };
			};
			globalThis.chrome = mock.chrome;

			const defaultsSrc = fs.readFileSync(path.join(ROOT, "yt-tools/yt_defaults.js"), "utf8");
			new Function(defaultsSrc)();

			const { createYouTubeToolsManager } = await import("../../popup/popup_youtube.js");
			const manager = createYouTubeToolsManager({});
			await manager.initialize();

			// Peek Hidden button starts OFF and toggles shinkuPeekHidden
			const peekBtn = dom.window.document.getElementById("yt-peek-hidden-btn");
			assert.ok(peekBtn, "Peek Hidden button should exist in popup header");
			assert.strictEqual(peekBtn.getAttribute("aria-pressed"), "false");
			peekBtn.click();
			await new Promise((r) => setTimeout(r, 15));
			assert.strictEqual(mock.localData.shinkuPeekHidden, true);
			assert.strictEqual(peekBtn.getAttribute("aria-pressed"), "true");

			// Recent Shadow drawer is collapsed by default
			const drawer = dom.window.document.getElementById("yt-recent-shadow-drawer");
			const summary = dom.window.document.getElementById("yt-recent-shadow-summary");
			assert.ok(drawer && summary, "Recent Shadow drawer should render in Shadow Resume settings");
			assert.strictEqual(drawer.open, false, "Recent Shadow drawer must be collapsed by default");
			assert.strictEqual(summary.textContent, "Recent Shadow (2)");

			const rows = dom.window.document.querySelectorAll(".yt-recent-shadow-row");
			assert.strictEqual(rows.length, 2);
			const firstTitle = rows[0].querySelector(".yt-recent-shadow-title");
			assert.strictEqual(
				firstTitle.textContent,
				"<img src=x onerror=alert(1)> My Video",
				"Title must be rendered via textContent (XSS-safe)"
			);
			assert.strictEqual(rows[0].querySelector("img"), null, "Must never inject HTML tags from title");
			assert.strictEqual(
				rows[1].querySelector(".yt-recent-shadow-title").textContent,
				"recentVid02",
				"Entries without title must fall back to videoId"
			);

			// Open at MM:SS + Promote to Library
			rows[0].querySelector(".yt-recent-shadow-open-btn").click();
			assert.strictEqual(openedUrls[0], "https://www.youtube.com/watch?v=recentVid01&t=125s");

			rows[0].querySelector(".yt-recent-shadow-promote-btn").click();
			await new Promise((r) => setTimeout(r, 15));
			assert.strictEqual(promotedPayloads.length, 1);
			assert.strictEqual(promotedPayloads[0].videoId, "recentVid01");
			assert.strictEqual(promotedPayloads[0].promote, true);
			assert.strictEqual(promotedPayloads[0].entry.currentTime, 125);
		} finally {
			globalThis.document = prevDoc;
			globalThis.window = prevWin;
			globalThis.chrome = prevChrome;
			globalThis.SHINKU_YT_DEFAULTS = prevDefaults;
			globalThis.SHINKU_YT_UI_SCHEMA = prevSchema;
			dom.window.close();
		}
	}

	// 6b. Audit regression fixes: non-clobbering promote + serialized channel rule import
	{
		const mock = createChromeMock({
			shinkuYtToolsEnabled: true,
			shinkuLibrary: {
				existingDone: {
					id: "existingDone",
					videoId: "existingDone",
					title: "Real Saved Title",
					currentTime: 500,
					duration: 600,
					done: true,
					doneAt: 123456,
					updatedAt: 1000,
				},
			},
			shinkuChannelFilterRules: {},
		});
		const prevChrome = globalThis.chrome;
		try {
			globalThis.chrome = mock.chrome;
			const { handleYtLibraryMutation, handleChannelRuleMutation } = await import(
				"../../background/yt_tools_service.js"
			);

			const promoRes = await handleYtLibraryMutation({
				op: "save",
				promote: true,
				videoId: "existingDone",
				entry: {
					id: "existingDone",
					videoId: "existingDone",
					title: "YouTube Video (existingDone)",
					currentTime: 120,
					duration: 600,
					done: false,
					doneAt: null,
				},
			});
			assert.strictEqual(promoRes.success, true);
			const saved = mock.localData.shinkuLibrary.existingDone;
			assert.strictEqual(saved.title, "Real Saved Title", "Promote must not overwrite real saved title");
			assert.strictEqual(saved.currentTime, 500, "Promote must not regress existing higher currentTime");
			assert.strictEqual(saved.done, true, "Promote must preserve existing done state");
			assert.strictEqual(saved.doneAt, 123456, "Promote must preserve existing doneAt timestamp");

			// Tab sender cannot call op: "import"
			const blockedImport = await handleChannelRuleMutation(
				{ op: "import", rules: { "@evil": { key: "@evil", handle: "@evil", exemptFilters: ["all"] } } },
				{ tab: { id: 1, url: "https://www.youtube.com/" } }
			);
			assert.strictEqual(blockedImport.success, false);

			// Background/popup import succeeds and sanitizes
			const okImport = await handleChannelRuleMutation({
				op: "import",
				rules: {
					"@imported": { key: "@imported", handle: "@imported", name: "Imported", exemptFilters: ["duration"] },
				},
			});
			assert.strictEqual(okImport.success, true);
			assert.strictEqual(okImport.imported, 1);
			assert.deepStrictEqual(
				mock.localData.shinkuChannelFilterRules["@imported"].exemptFilters,
				["duration"]
			);
		} finally {
			globalThis.chrome = prevChrome;
		}
	}
}

async function main() {
	await testYtSixEnhancements();
	console.log("test_yt_tools_enhancements passed!");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
