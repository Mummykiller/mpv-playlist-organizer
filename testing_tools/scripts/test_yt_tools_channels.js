/**
 * YouTube Tools unit tests: channel filter-proofing, subscription sync, and Stage 1 audit expansion.
 */
const assert = require("node:assert").strict;
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { ROOT, createChromeMock, runScriptInDom } = require("./yt_tools_test_harness.js");

async function testYtChannelFilterProofingAndSubscriptionSync() {
	// 1. Per-channel filter-proofing & hot-reload restore in yt_content.js
	{
		const html = `<!DOCTYPE html><html><body>
			<ytd-rich-item-renderer id="card-a-live">
				<ytd-channel-name><a href="/@ChannelAlpha">Channel Alpha</a></ytd-channel-name>
				<div overlay-style="LIVE"></div>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="card-a-streamed">
				<ytd-channel-name><a href="/@ChannelAlpha">Channel Alpha</a></ytd-channel-name>
				<div id="metadata-line"><span>10K views</span><span>Streamed 2 days ago</span></div>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="card-a-shorts">
				<ytd-channel-name><a href="/@ChannelAlpha">Channel Alpha</a></ytd-channel-name>
				<a href="/shorts/abc123">Short</a>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="card-b-shorts">
				<a id="avatar-link" href="/channel/UC1234567890abcdef" title="Channel Beta"></a>
				<a href="/shorts/def456">Short</a>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="card-c-live">
				<ytd-channel-name><a href="/@ChannelGamma">Channel Gamma</a></ytd-channel-name>
				<div overlay-style="LIVE"></div>
			</ytd-rich-item-renderer>
		</body></html>`;
		const dom = new JSDOM(html, {
			url: "https://www.youtube.com/feed/subscriptions",
			runScripts: "outside-only",
		});
		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_content.js");

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["frame-removal-settings"]["frame-removal"] = true;
			settings["frame-removal-settings"]["live-removal"] = true;
			settings["frame-removal-settings"]["streamed-removal"] = true;
			settings["frame-removal-settings"]["shorts-removal"] = true;

			const rules = {
				"@channelalpha": {
					key: "@channelalpha",
					handle: "@channelalpha",
					name: "Channel Alpha",
					exemptFilters: ["live", "streamed"],
				},
				UC1234567890abcdef: {
					key: "UC1234567890abcdef",
					channelId: "UC1234567890abcdef",
					name: "Channel Beta",
					exemptFilters: ["all"],
				},
			};

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__channelFilterRules", data: rules },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			const cardALive = dom.window.document.getElementById("card-a-live");
			const cardAStreamed = dom.window.document.getElementById("card-a-streamed");
			const cardAShorts = dom.window.document.getElementById("card-a-shorts");
			const cardBShorts = dom.window.document.getElementById("card-b-shorts");
			const cardCLive = dom.window.document.getElementById("card-c-live");

			assert.strictEqual(cardALive.hasAttribute("data-shinku-hidden"), false, "Alpha live should be filter-proofed");
			assert.strictEqual(cardAStreamed.hasAttribute("data-shinku-hidden"), false, "Alpha streamed should be filter-proofed");
			assert.strictEqual(cardAShorts.getAttribute("data-shinku-hidden"), "shorts", "Alpha shorts should still be hidden");
			assert.strictEqual(cardBShorts.hasAttribute("data-shinku-hidden"), false, "Beta (all) shorts should be filter-proofed");
			assert.strictEqual(cardCLive.getAttribute("data-shinku-hidden"), "live", "Gamma live should be hidden");

			// Hot-reload rules: add Gamma, remove Alpha
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__updateChannelFilterRules",
						data: {
							"@channelgamma": {
								key: "@channelgamma",
								handle: "@channelgamma",
								name: "Channel Gamma",
								exemptFilters: ["live"],
							},
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			assert.strictEqual(cardCLive.hasAttribute("data-shinku-hidden"), false, "Gamma live should be restored on rule add");
			assert.strictEqual(cardALive.getAttribute("data-shinku-hidden"), "live", "Alpha live should be hidden on rule remove");
		} finally {
			dom.window.close();
		}
	}

	// 2. Subscription scraping via /feed/channels in yt_content.js
	{
		const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
			url: "https://www.youtube.com/",
			runScripts: "outside-only",
		});
		try {
			const fakeInitialData = {
				contents: {
					items: [
						{
							channelRenderer: {
								channelId: "UC999888777666555",
								title: { simpleText: "Tech Streamer" },
								navigationEndpoint: {
									browseEndpoint: { canonicalBaseUrl: "/@TechStreamer" },
								},
								thumbnail: {
									thumbnails: [{ url: "//yt3.ggpht.com/avatar1.jpg" }],
								},
							},
						},
					],
				},
			};
			dom.window.fetch = async (url) => {
				if (String(url).includes("/feed/channels")) {
					return {
						ok: true,
						text: async () =>
							`<script>var ytInitialData = ${JSON.stringify(fakeInitialData)};</script>`,
					};
				}
				return { ok: false, text: async () => "" };
			};

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_content.js");

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__scrapeSubscriptions", data: { syncRequestId: "sync_1" } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			await new Promise((r) => setTimeout(r, 30));
			const reply = posted.find((m) => m && m.type === "SHINKU__subscriptionsScraped");
			assert.ok(reply, "Expected SHINKU__subscriptionsScraped reply");
			assert.strictEqual(reply.data.syncRequestId, "sync_1");
			assert.strictEqual(reply.data.success, true);
			assert.strictEqual(reply.data.channels.length, 1);
			assert.strictEqual(reply.data.channels[0].channelId, "UC999888777666555");
			assert.strictEqual(reply.data.channels[0].handle, "@techstreamer");
			assert.strictEqual(reply.data.channels[0].name, "Tech Streamer");
			assert.strictEqual(reply.data.channels[0].avatar, "https://yt3.ggpht.com/avatar1.jpg");
		} finally {
			dom.window.close();
		}
	}

	// 3. Service sanitization & popup-only enforcement
	{
		const svc = await import("../../background/yt_tools_service.js");
		const tabRes = await svc.handleSyncYouTubeSubscriptions({ tab: { id: 99 } });
		assert.strictEqual(tabRes.success, false, "Tab caller must be rejected from syncing subscriptions");

		const sanitizedSubs = svc.sanitizeSubscribedChannels([
			{
				channelId: "UC111222333444555",
				handle: "@GoodChannel",
				name: "Good Channel",
				avatar: "https://yt3.ggpht.com/ok.jpg",
			},
			{
				channelId: "UC555444333222111",
				handle: "@EvilAvatar",
				name: "Evil Avatar",
				avatar: "https://evil.example/xss.png",
			},
			{ key: "__proto__", channelId: "__proto__", name: "" },
		]);
		assert.strictEqual(sanitizedSubs.length, 2);
		assert.strictEqual(sanitizedSubs[0].avatar, "https://yt3.ggpht.com/ok.jpg");
		assert.strictEqual(sanitizedSubs[1].avatar, "", "Untrusted avatar host must be stripped");

		const sanitizedRules = svc.sanitizeChannelFilterRules({
			"@good": {
				key: "@good",
				handle: "@good",
				name: "Good",
				exemptFilters: ["live", "invalid-cat", "streamed"],
			},
			__proto__: { exemptFilters: ["all"] },
		});
		assert.deepStrictEqual(Object.keys(sanitizedRules), ["@good"]);
		assert.deepStrictEqual(sanitizedRules["@good"].exemptFilters, ["live", "streamed"]);
	}

	// 4. Popup Channels tab UI (manual add + per-channel filter chips + XSS safety)
	{
		const popupHtml = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
		const dom = new JSDOM(popupHtml, { url: "chrome-extension://test/popup.html" });
		const prevDoc = globalThis.document;
		const prevWin = globalThis.window;
		const prevChrome = globalThis.chrome;
		const prevDefaults = globalThis.SHINKU_YT_DEFAULTS;
		const prevSchema = globalThis.SHINKU_YT_UI_SCHEMA;
		const prevCats = globalThis.SHINKU_YT_CHANNEL_FILTER_CATEGORIES;
		try {
			globalThis.document = dom.window.document;
			globalThis.window = dom.window;
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuSubscribedChannels: {
					syncedAt: Date.now(),
					channels: [
						{
							key: "UCabc1234567890",
							channelId: "UCabc1234567890",
							handle: "@streamerx",
							name: "<img src=x onerror=alert(1)> Streamer X",
							avatar: "",
						},
					],
				},
			});
			globalThis.chrome = mock.chrome;

			const defaultsSrc = fs.readFileSync(path.join(ROOT, "yt-tools/yt_defaults.js"), "utf8");
			new Function(defaultsSrc)();

			const { createYouTubeToolsManager } = await import("../../popup/popup_youtube.js");
			const manager = createYouTubeToolsManager({});
			await manager.initialize();

			manager.switchSubview("channels", { persist: false });
			assert.strictEqual(
				dom.window.document.getElementById("yt-tools-channels-panel").style.display,
				"flex",
				"Channels panel should be visible"
			);

			const channelNameEl = dom.window.document.querySelector(".yt-channel-name");
			assert.ok(channelNameEl, "Synced subscription should render");
			assert.strictEqual(
				channelNameEl.querySelector("img"),
				null,
				"Channel name must render as textContent (XSS-safe)"
			);

			// Manual add @myfav
			const manualInput = dom.window.document.getElementById("yt-channel-manual-input");
			const manualBtn = dom.window.document.getElementById("yt-channel-manual-add-btn");
			manualInput.value = "@MyFav";
			manualBtn.click();
			await new Promise((r) => setTimeout(r, 20));

			assert.ok(
				mock.localData.shinkuChannelFilterRules?.["@myfav"],
				"Manual add should persist @myfav rule"
			);
			assert.deepStrictEqual(
				mock.localData.shinkuChannelFilterRules["@myfav"].exemptFilters,
				["all"]
			);

			// Click Live chip (switches from All -> ["live"]), then Streamed -> ["live", "streamed"]
			const chips = Array.from(dom.window.document.querySelectorAll(".yt-channel-chip"));
			const liveChip = chips.find((c) => c.textContent === "Live");
			assert.ok(liveChip, "Live chip should render on protected channel");
			liveChip.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.deepStrictEqual(
				mock.localData.shinkuChannelFilterRules["@myfav"].exemptFilters,
				["live"]
			);

			const chipsAfter = Array.from(dom.window.document.querySelectorAll(".yt-channel-chip"));
			const streamedChip = chipsAfter.find((c) => c.textContent === "Streamed");
			streamedChip.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.deepStrictEqual(
				mock.localData.shinkuChannelFilterRules["@myfav"].exemptFilters,
				["live", "streamed"]
			);

			// Verify undefined response from background surfaces explicit diagnostic
			const statuses = [];
			mock.chrome.runtime.sendMessage = async () => undefined;
			const manager2 = createYouTubeToolsManager({
				showStatus: (msg, isErr) => statuses.push({ msg, isErr }),
			});
			await manager2.initialize();
			const syncBtn = dom.window.document.getElementById("yt-sync-subs-btn");
			syncBtn.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.ok(
				statuses.some((s) => s.isErr && /no response from background/i.test(s.msg)),
				`Expected explicit no-response diagnostic, got: ${JSON.stringify(statuses)}`
			);
		} finally {
			globalThis.document = prevDoc;
			globalThis.window = prevWin;
			globalThis.chrome = prevChrome;
			globalThis.SHINKU_YT_DEFAULTS = prevDefaults;
			globalThis.SHINKU_YT_UI_SCHEMA = prevSchema;
			globalThis.SHINKU_YT_CHANNEL_FILTER_CATEGORIES = prevCats;
			dom.window.close();
		}
	}

	// 5. Direct service-worker fallback & stage-specific error reporting
	{
		const svc = await import("../../background/yt_tools_service.js");
		const prevChrome = globalThis.chrome;
		const prevFetch = globalThis.fetch;
		try {
			const mock = createChromeMock({ shinkuYtToolsEnabled: true });
			mock.chrome.tabs = {
				async query() {
					return []; // No open YouTube tabs
				},
				async sendMessage() {
					throw new Error("should not be called");
				},
			};
			globalThis.chrome = mock.chrome;

			// Direct fetch succeeds with gridChannelRenderer + decoy earlier ytInitialData mention
			const fakeGridData = {
				contents: {
					items: [
						{
							gridChannelRenderer: {
								channelId: "UC777666555444333",
								title: { simpleText: "Direct Fallback Creator" },
								navigationEndpoint: {
									browseEndpoint: { canonicalBaseUrl: "/@DirectFallback" },
								},
								thumbnail: {
									thumbnails: [{ url: "https://yt3.ggpht.com/direct.jpg" }],
								},
							},
						},
					],
				},
			};
			globalThis.fetch = async () => ({
				ok: true,
				status: 200,
				text: async () =>
					`<script>/* var ytInitialData = not_json */</script><script>var ytInitialData = ${JSON.stringify(fakeGridData)};</script>`,
			});

			const directRes = await svc.handleSyncYouTubeSubscriptions(null);
			assert.strictEqual(directRes.success, true, `Direct fallback should succeed: ${JSON.stringify(directRes)}`);
			assert.strictEqual(directRes.count, 1);
			assert.strictEqual(directRes.source, "service_worker_fetch");
			assert.strictEqual(
				mock.localData.shinkuSubscribedChannels.channels[0].handle,
				"@directfallback"
			);

			// When both tab discovery and direct fetch fail, surface exact stage diagnostics
			globalThis.fetch = async () => ({
				ok: false,
				status: 403,
				text: async () => "",
			});
			const failRes = await svc.handleSyncYouTubeSubscriptions(null);
			assert.strictEqual(failRes.success, false);
			assert.ok(
				failRes.error.includes("no open YouTube tab found") && failRes.error.includes("HTTP 403"),
				`Expected stage-specific error, got: ${failRes.error}`
			);
		} finally {
			globalThis.chrome = prevChrome;
			globalThis.fetch = prevFetch;
		}
	}
}

async function testYtStage1AuditExpansion() {
	// 1. Channel filter-proofing: shelf containers never exempted, display-name & keyword/watched/members/posts/mixes/upcoming exemptions
	{
		const html = `<!DOCTYPE html><html><body>
			<ytd-reel-shelf-renderer id="shorts-shelf">
				<span id="title">Shorts</span>
				<ytd-channel-name><a href="/@SafeCreator">Safe Creator</a></ytd-channel-name>
			</ytd-reel-shelf-renderer>
			<ytd-rich-item-renderer id="card-name-keyword">
				<ytd-channel-name>Plain Display Name</ytd-channel-name>
				<a id="video-title">Huge Clickbait Spoiler Video</a>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="card-watched-exempt">
				<ytd-channel-name><a href="/@SafeCreator">Safe Creator</a></ytd-channel-name>
				<div id="progress" style="width: 96%;"></div>
			</ytd-rich-item-renderer>
			<ytd-rich-item-renderer id="card-members-not-exempt">
				<ytd-channel-name><a href="/@SafeCreator">Safe Creator</a></ytd-channel-name>
				<div class="badge-style-type-members-only">Members only</div>
			</ytd-rich-item-renderer>
			<ytd-backstage-post-thread-renderer id="card-post-exempt">
				<a href="/@PostCreator">Post Creator</a>
			</ytd-backstage-post-thread-renderer>
			<ytd-rich-item-renderer id="card-lockup-mix-exempt">
				<div class="yt-lockup-metadata-view-model__avatar"><a href="/@MixCreator"></a></div>
				<a href="/watch?v=abc12345678&list=RDabc12345678">Mix</a>
			</ytd-rich-item-renderer>
		</body></html>`;
		const dom = new JSDOM(html, {
			url: "https://www.youtube.com/feed/subscriptions",
			runScripts: "outside-only",
		});
		try {
			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_content.js");

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["frame-removal-settings"]["frame-removal"] = true;
			settings["frame-removal-settings"]["shorts-removal"] = true;
			settings["frame-removal-settings"]["watched-removal"] = true;
			settings["frame-removal-settings"]["members-removal"] = true;
			settings["frame-removal-settings"]["posts-removal"] = true;
			settings["frame-removal-settings"]["mixes-removal"] = true;
			settings["frame-removal-settings"]["blocked-keywords"] = "spoiler";

			const rules = {
				"@safecreator": {
					key: "@safecreator",
					handle: "@safecreator",
					name: "Safe Creator",
					exemptFilters: ["watched", "shorts"],
				},
				"name:plain display name": {
					key: "name:plain display name",
					name: "Plain Display Name",
					exemptFilters: ["keyword"],
				},
				"@postcreator": {
					key: "@postcreator",
					handle: "@postcreator",
					name: "Post Creator",
					exemptFilters: ["posts"],
				},
				"@mixcreator": {
					key: "@mixcreator",
					handle: "@mixcreator",
					name: "Mix Creator",
					exemptFilters: ["mixes"],
				},
			};

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__channelFilterRules", data: rules },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			assert.strictEqual(
				dom.window.document.getElementById("shorts-shelf").getAttribute("data-shinku-hidden"),
				"shorts",
				"Shelf containers must never be exempted by individual channel rules"
			);
			assert.strictEqual(
				dom.window.document.getElementById("card-name-keyword").hasAttribute("data-shinku-hidden"),
				false,
				"Display-name channel rule must exempt keyword filter"
			);
			assert.strictEqual(
				dom.window.document.getElementById("card-watched-exempt").hasAttribute("data-shinku-hidden"),
				false,
				"Channel rule must exempt watched filter"
			);
			assert.strictEqual(
				dom.window.document.getElementById("card-members-not-exempt").getAttribute("data-shinku-hidden"),
				"members",
				"Non-exempt category on partially protected channel must still hide"
			);
			assert.strictEqual(
				dom.window.document.getElementById("card-post-exempt").hasAttribute("data-shinku-hidden"),
				false,
				"Channel rule must exempt community posts"
			);
			assert.strictEqual(
				dom.window.document.getElementById("card-lockup-mix-exempt").hasAttribute("data-shinku-hidden"),
				false,
				"Modern lockup avatar link must match channel rule and exempt mixes"
			);
		} finally {
			dom.window.close();
		}
	}

	// 2. Subscription scraping: InnerTube continuation pagination & DOM sidebar fallback
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<ytd-guide-section-renderer>
					<a href="/feed/subscriptions"><span id="guide-section-title">Subscriptions</span></a>
					<ytd-guide-entry-renderer>
						<a id="endpoint" href="/@SidebarSub"><yt-formatted-string class="title">Sidebar Sub</yt-formatted-string><img id="img" src="https://yt3.ggpht.com/side.jpg"></a>
					</ytd-guide-entry-renderer>
				</ytd-guide-section-renderer>
			</body></html>`,
			{ url: "https://www.youtube.com/", runScripts: "outside-only" }
		);
		try {
			const page1Data = {
				contents: {
					items: [
						{
							channelRenderer: {
								channelId: "UC111111111111111",
								title: { runs: [{ text: "Page One" }] },
								navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: "/@PageOne" } },
							},
						},
						{
							continuationItemRenderer: {
								continuationEndpoint: { continuationCommand: { token: "CONT_TOKEN_1" } },
							},
						},
					],
				},
			};
			const page2Data = {
				onResponseReceivedActions: [
					{
						appendContinuationItemsAction: {
							continuationItems: [
								{
									channelRenderer: {
										channelId: "UC222222222222222",
										title: { simpleText: "Page Two" },
										navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: "/@PageTwo" } },
									},
								},
							],
						},
					},
				],
			};

			dom.window.ytcfg = {
				get(k) {
					if (k === "INNERTUBE_API_KEY") return "TEST_KEY";
					if (k === "INNERTUBE_CONTEXT") return { client: { clientName: "WEB" } };
					return null;
				},
			};

			let failFetch = false;
			dom.window.fetch = async (url, opts) => {
				if (failFetch) throw new Error("network down");
				if (String(url).includes("/feed/channels")) {
					return {
						ok: true,
						status: 200,
						text: async () => `<script>var ytInitialData = ${JSON.stringify(page1Data)};</script>`,
					};
				}
				if (String(url).includes("/youtubei/v1/browse") && opts?.method === "POST") {
					const body = JSON.parse(opts.body);
					assert.strictEqual(body.continuation, "CONT_TOKEN_1");
					return { ok: true, status: 200, json: async () => page2Data };
				}
				return { ok: false, status: 404, text: async () => "" };
			};

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			runScriptInDom(dom, "yt-tools/yt_content.js");

			// 2a. Continuation pagination
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__scrapeSubscriptions", data: { syncRequestId: "sync_cont" } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			await new Promise((r) => setTimeout(r, 30));
			const contReply = posted.find(
				(m) => m?.type === "SHINKU__subscriptionsScraped" && m.data?.syncRequestId === "sync_cont"
			);
			assert.ok(contReply, "Expected continuation scrape reply");
			assert.strictEqual(contReply.data.channels.length, 2, "Must merge page 1 + continuation page 2");
			assert.strictEqual(contReply.data.diagnostics.continuationPages, 1);

			// 2b. DOM sidebar fallback when fetch fails
			failFetch = true;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__scrapeSubscriptions", data: { syncRequestId: "sync_dom" } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			await new Promise((r) => setTimeout(r, 30));
			const domReply = posted.find(
				(m) => m?.type === "SHINKU__subscriptionsScraped" && m.data?.syncRequestId === "sync_dom"
			);
			assert.ok(domReply, "Expected DOM fallback scrape reply");
			assert.strictEqual(domReply.data.source, "dom");
			assert.strictEqual(domReply.data.channels.length, 1);
			assert.strictEqual(domReply.data.channels[0].handle, "@sidebarsub");
		} finally {
			dom.window.close();
		}
	}

	// 3. Service sanitization caps (500 rules / 2000 subs), avatar host/port/creds, and shadow resume security guards
	{
		const svc = await import("../../background/yt_tools_service.js");

		// Avatar allowlist edge cases
		const subs = svc.sanitizeSubscribedChannels([
			{ channelId: "UC000000000000001", name: "Good1", avatar: "https://yt3.googleusercontent.com/abc" },
			{ channelId: "UC000000000000002", name: "HttpBad", avatar: "http://yt3.ggpht.com/abc" },
			{ channelId: "UC000000000000003", name: "PortBad", avatar: "https://yt3.ggpht.com:8443/abc" },
			{ channelId: "UC000000000000004", name: "CredBad", avatar: "https://user:pass@yt3.ggpht.com/abc" },
			{ channelId: "UC000000000000005", name: "LongBad", avatar: `https://yt3.ggpht.com/${"a".repeat(260)}` },
		]);
		assert.strictEqual(subs[0].avatar, "https://yt3.googleusercontent.com/abc");
		assert.strictEqual(subs[1].avatar, "");
		assert.strictEqual(subs[2].avatar, "");
		assert.strictEqual(subs[3].avatar, "");
		assert.strictEqual(subs[4].avatar, "");

		// MAX_CHANNEL_RULES = 500 cap & forbidden keys
		const manyRules = { constructor: { exemptFilters: ["all"] }, prototype: { exemptFilters: ["all"] } };
		for (let i = 0; i < 520; i++) {
			manyRules[`@chan_${i}`] = { key: `@chan_${i}`, handle: `@chan_${i}`, exemptFilters: ["live"] };
		}
		const sanitizedMany = svc.sanitizeChannelFilterRules(manyRules);
		assert.strictEqual(Object.keys(sanitizedMany).length, 500, "sanitizeChannelFilterRules must cap at 500");
		assert.strictEqual(Object.prototype.hasOwnProperty.call(sanitizedMany, "constructor"), false);
		assert.strictEqual(Object.prototype.hasOwnProperty.call(sanitizedMany, "prototype"), false);

		// handleShadowResumeMutation security & validation guards
		const prevChrome = globalThis.chrome;
		try {
			const now = Date.now();
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuShadowResume: {
					delVid00001: { videoId: "delVid00001", time: 120, duration: 600, updatedAt: now },
				},
			});
			globalThis.chrome = mock.chrome;

			const evilOriginRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "abc12345678", time: 50, duration: 500 },
				{ tab: { id: 1, url: "https://evil.example/watch?v=abc12345678" } }
			);
			assert.strictEqual(evilOriginRes.success, false, "Non-YouTube tab origin must be rejected");

			const badIdRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "../bad", time: 50, duration: 500 },
				null
			);
			assert.strictEqual(badIdRes.success, false, "Invalid videoId must be rejected");

			const protoIdRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "__proto__", time: 50, duration: 500 },
				null
			);
			assert.strictEqual(protoIdRes.success, false, "Forbidden videoId must be rejected");

			const negTimeRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "abc12345678", time: -5, duration: 500 },
				null
			);
			assert.strictEqual(negTimeRes.success, false, "Negative time must be rejected");

			const zeroDurRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "abc12345678", time: 50, duration: 0 },
				null
			);
			assert.strictEqual(zeroDurRes.success, false, "Zero duration must be rejected");

			const badOpRes = await svc.handleShadowResumeMutation({ op: "nuke" }, null);
			assert.strictEqual(badOpRes.success, false, "Unsupported op must be rejected");

			const delRes = await svc.handleShadowResumeMutation({ op: "delete", videoId: "delVid00001" }, null);
			assert.strictEqual(delRes.success, true);
			assert.strictEqual(delRes.removed, true);
			assert.strictEqual(delRes.activeCount, 0);

			mock.localData.shinkuYtToolsEnabled = false;
			const disabledTabRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "abc12345678", time: 50, duration: 500 },
				{ tab: { id: 1, url: "https://www.youtube.com/watch?v=abc12345678" } }
			);
			assert.strictEqual(disabledTabRes.success, false, "Disabled tools must reject tab shadow resume writes");
		} finally {
			globalThis.chrome = prevChrome;
		}
	}

	// 4. Shadow resume yields to active shinkuLibrary bookmark, skips live streams & short videos, handles Dismiss & yt-navigate-start/pagehide
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=libYield001", runScripts: "outside-only" }
		);
		try {
			const playerEl = dom.window.document.getElementById("movie_player");
			const video = dom.window.document.querySelector("video");
			let currentTime = 0;
			let duration = 1200;
			let isLive = false;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => duration, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });
			playerEl.getVideoData = () => ({ video_id: "libYield001", isLive });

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
			settings["video-player-settings"]["force-seek-to-saved"] = true;
			settings["shadow-resume-settings"]["shadow-resume-mode"] = "auto";

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			// Library arrives first with 300s bookmark
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__Library",
						data: { libYield001: { id: "libYield001", currentTime: 300, done: false } },
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(currentTime, 300, "Library applyFastResume should seek to 300s");

			// Shadow resume arrives with 700s -> must yield to active library resume
			currentTime = 2;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							libYield001: { videoId: "libYield001", time: 700, duration: 1200, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(currentTime, 2, "Shadow resume must yield when applyFastResume already applied");

			// yt-navigate-start flushes shadow progress
			posted.length = 0;
			currentTime = 450;
			dom.window.dispatchEvent(new dom.window.Event("yt-navigate-start"));
			const navFlush = posted.find((m) => m?.type === "SHINKU__saveShadowResume");
			assert.ok(navFlush, "yt-navigate-start must flush shadow progress");
			assert.strictEqual(navFlush.data.time, 450);

			// Live stream must skip recording
			posted.length = 0;
			isLive = true;
			currentTime = 500;
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Live stream must not record shadow progress"
			);

			// Short video (< minDuration) must skip recording
			isLive = false;
			duration = 30;
			currentTime = 20;
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Videos shorter than shadow-resume-min-duration must not record shadow progress"
			);
		} finally {
			dom.window.close();
		}
	}

	// 5. Popup Channels UI: filter pills, search, manual URL parsing, unchecking last chip disables protection, remove button
	{
		const popupHtml = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
		const dom = new JSDOM(popupHtml, { url: "chrome-extension://test/popup.html" });
		const prevDoc = globalThis.document;
		const prevWin = globalThis.window;
		const prevChrome = globalThis.chrome;
		const prevDefaults = globalThis.SHINKU_YT_DEFAULTS;
		const prevSchema = globalThis.SHINKU_YT_UI_SCHEMA;
		const prevCats = globalThis.SHINKU_YT_CHANNEL_FILTER_CATEGORIES;
		try {
			globalThis.document = dom.window.document;
			globalThis.window = dom.window;
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuSubscribedChannels: {
					syncedAt: Date.now(),
					channels: [
						{ key: "UCsub00000000001", channelId: "UCsub00000000001", handle: "@subone", name: "Sub One", avatar: "" },
						{ key: "UCsub00000000002", channelId: "UCsub00000000002", handle: "@subtwo", name: "Sub Two", avatar: "" },
					],
				},
			});
			globalThis.chrome = mock.chrome;

			const defaultsSrc = fs.readFileSync(path.join(ROOT, "yt-tools/yt_defaults.js"), "utf8");
			new Function(defaultsSrc)();

			const { createYouTubeToolsManager } = await import("../../popup/popup_youtube.js");
			const manager = createYouTubeToolsManager({});
			await manager.initialize();
			manager.switchSubview("channels", { persist: false });

			// Add manual channel via full URL
			const manualInput = dom.window.document.getElementById("yt-channel-manual-input");
			const manualBtn = dom.window.document.getElementById("yt-channel-manual-add-btn");
			manualInput.value = "https://www.youtube.com/@UrlCreator";
			manualBtn.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.ok(mock.localData.shinkuChannelFilterRules["@urlcreator"], "URL manual input should extract @handle");

			// Filter pill: Protected shows only 1 card
			const protPill = dom.window.document.querySelector('.yt-channel-filter-pill[data-channel-filter="protected"]');
			protPill.click();
			assert.strictEqual(dom.window.document.querySelectorAll(".yt-channel-card").length, 1);

			// Filter pill: Subscribed shows 2 cards
			const subPill = dom.window.document.querySelector('.yt-channel-filter-pill[data-channel-filter="subscribed"]');
			subPill.click();
			assert.strictEqual(dom.window.document.querySelectorAll(".yt-channel-card").length, 2);

			// Search narrows to 1 card
			const searchInput = dom.window.document.getElementById("yt-channel-search-input");
			searchInput.value = "subtwo";
			searchInput.dispatchEvent(new dom.window.Event("input"));
			assert.strictEqual(dom.window.document.querySelectorAll(".yt-channel-card").length, 1);

			// Reset search & switch to Protected, click Live then click Live again -> disables protection
			searchInput.value = "";
			searchInput.dispatchEvent(new dom.window.Event("input"));
			protPill.click();
			const liveChip = Array.from(dom.window.document.querySelectorAll(".yt-channel-chip")).find(
				(c) => c.textContent === "Live"
			);
			liveChip.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.deepStrictEqual(mock.localData.shinkuChannelFilterRules["@urlcreator"].exemptFilters, ["live"]);

			const liveChip2 = Array.from(dom.window.document.querySelectorAll(".yt-channel-chip")).find(
				(c) => c.textContent === "Live"
			);
			liveChip2.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.strictEqual(
				mock.localData.shinkuChannelFilterRules["@urlcreator"],
				undefined,
				"Unchecking last active filter chip must remove channel protection"
			);
		} finally {
			globalThis.document = prevDoc;
			globalThis.window = prevWin;
			globalThis.chrome = prevChrome;
			globalThis.SHINKU_YT_DEFAULTS = prevDefaults;
			globalThis.SHINKU_YT_UI_SCHEMA = prevSchema;
			globalThis.SHINKU_YT_CHANNEL_FILTER_CATEGORIES = prevCats;
			dom.window.close();
		}
	}

	// 6. Standalone export parity check (export_standalone.py includes channels + shadow resume wiring)
	{
		const exportPy = fs.readFileSync(path.join(ROOT, "yt-tools/export_standalone.py"), "utf8");
		assert.ok(
			exportPy.includes("shinku_yt_shadow_resume_mutate") && exportPy.includes("handleShadowResumeMutation"),
			"export_standalone.py must wire shinku_yt_shadow_resume_mutate"
		);
		assert.ok(
			exportPy.includes("shinku_yt_sync_subscriptions") && exportPy.includes("handleSyncYouTubeSubscriptions"),
			"export_standalone.py must wire shinku_yt_sync_subscriptions"
		);
		assert.ok(
			exportPy.includes('id="yt-tools-channels-panel"') && exportPy.includes('id="yt-shadow-resume-settings"'),
			"export_standalone.py popup HTML must include Channels panel and Shadow Resume settings group"
		);
	}
}

async function main() {
	await testYtChannelFilterProofingAndSubscriptionSync();
	await testYtStage1AuditExpansion();
	console.log("test_yt_tools_channels passed!");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
