const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");

const ROOT_DIR = path.resolve(__dirname, "../..");

function createMockStorage(initial = {}) {
	const store = { ...initial };
	return {
		store,
		async get(keys) {
			if (typeof keys === "string") {
				return { [keys]: store[keys] };
			}
			const out = {};
			for (const k of Array.isArray(keys) ? keys : Object.keys(store)) {
				out[k] = store[k];
			}
			return out;
		},
		async set(obj) {
			Object.assign(store, obj);
		},
	};
}

function loadYtDiagInSandbox({ isolated = false, extId = "abcdefghijklmnopabcdefghijklmnop" } = {}) {
	const sentMessages = [];
	const listeners = {};
	const sandbox = {
		console,
		Date,
		Math,
		Map,
		Set,
		Array,
		Object,
		String,
		Number,
		Boolean,
		RegExp,
		Error,
		window: {
			location: {
				hostname: "www.youtube.com",
				pathname: "/watch",
				search: "?v=dQw4w9WgXcQ&token=supersecret123",
			},
			addEventListener(type, fn) {
				listeners[type] = listeners[type] || [];
				listeners[type].push(fn);
			},
		},
	};
	sandbox.globalThis = sandbox;
	if (isolated) {
		sandbox.chrome = {
			runtime: {
				id: extId,
				sendMessage(msg) {
					sentMessages.push(msg);
					return Promise.resolve({ success: true });
				},
			},
		};
	}
	const src = fs.readFileSync(path.join(ROOT_DIR, "yt-tools/yt_diag.js"), "utf8");
	vm.runInNewContext(src, sandbox, { filename: "yt-tools/yt_diag.js" });
	return { diag: sandbox.SHINKU_YT_DIAG, sentMessages, listeners };
}

async function runTests() {
	console.log("Running Browser Diagnostics Aggregator tests...");

	const {
		DIAGNOSTIC_TTL_MS,
		MAX_DIAGNOSTIC_ENTRIES,
		MAX_MESSAGE_LEN,
		SHINKU_DIAGNOSTIC_LOG_KEY,
		clearDiagnosticLog,
		getDiagnosticLog,
		handleDiagnosticLogMessage,
		isExtensionOwnedError,
		normalizeAndPruneLog,
		recordDiagnostic,
		resetDiagnosticRateLimiter,
		sanitizeText,
		sanitizeUrlPath,
		summarizeDiagnosticLog,
		upsertDiagnosticEntry,
	} = await import(pathToFileURL(path.join(ROOT_DIR, "background/yt_tools/diagnostics.js")).href);
	const { logger } = await import(pathToFileURL(path.join(ROOT_DIR, "utils/SystemLogger.module.js")).href);

	// 1. Fingerprint deduplication (count + lastSeen + firstSeen)
	{
		const t1 = 1_700_000_000_000;
		const t2 = t1 + 5_000;
		let entries = upsertDiagnosticEntry([], {
			level: "warn",
			context: "yt_main",
			area: "feed_filter",
			message: "Card selector missed on item 123456",
			urlPath: "https://www.youtube.com/watch?v=abc&token=xyz",
		}, t1);
		assert.strictEqual(entries.length, 1);
		assert.strictEqual(entries[0].count, 1);
		assert.strictEqual(entries[0].firstSeen, t1);
		assert.strictEqual(entries[0].lastSeen, t1);

		// Different 4+ digit ID normalizes to same fingerprint
		entries = upsertDiagnosticEntry(entries, {
			level: "warn",
			context: "yt_main",
			area: "feed_filter",
			message: "Card selector missed on item 987654",
			urlPath: "https://www.youtube.com/feed/subscriptions?sid=secret",
		}, t2);
		assert.strictEqual(entries.length, 1, "Identical fingerprint must deduplicate");
		assert.strictEqual(entries[0].count, 2);
		assert.strictEqual(entries[0].firstSeen, t1);
		assert.strictEqual(entries[0].lastSeen, t2);
		assert.strictEqual(entries[0].urlPath, "www.youtube.com/feed/subscriptions");
	}
	console.log("  [OK] Fingerprint deduplication");

	// 2. 150-entry cap & 14-day TTL pruning
	{
		const now = 1_700_000_000_000;
		let entries = [];
		for (let i = 0; i < MAX_DIAGNOSTIC_ENTRIES + 25; i++) {
			entries = upsertDiagnosticEntry(
				entries,
				{
					level: i % 3 === 0 ? "error" : "warn",
					context: "background",
					area: `area_${i}`,
					message: `Unique diagnostic message alpha_${i}`,
				},
				now + i * 1000,
			);
		}
		assert.strictEqual(entries.length, MAX_DIAGNOSTIC_ENTRIES, "Must cap at 150 unique entries");
		assert.strictEqual(entries[0].area, `area_${MAX_DIAGNOSTIC_ENTRIES + 24}`, "Most recent entry kept first");
		assert.ok(!entries.some((e) => e.area === "area_0"), "Oldest entry evicted");

		// TTL pruning
		const expiredTs = now - DIAGNOSTIC_TTL_MS - 10_000;
		const withExpired = [
			...entries.slice(0, 3),
			{
				id: "d_deadbeef",
				level: "warn",
				context: "popup",
				area: "old_area",
				message: "Expired entry",
				stackSnippet: "",
				urlPath: "ext:/popup.html",
				firstSeen: expiredTs,
				lastSeen: expiredTs,
				count: 1,
			},
		];
		const pruned = normalizeAndPruneLog(withExpired, now);
		assert.strictEqual(pruned.length, 3, "Expired entry older than 14 days must be pruned");
		assert.ok(!pruned.some((e) => e.area === "old_area"));
	}
	console.log("  [OK] 150-entry cap & 14-day TTL pruning");

	// 3. Strict third-party noise filter
	{
		const extId = "abcdefghijklmnopabcdefghijklmnop";
		assert.strictEqual(
			isExtensionOwnedError({
				filename: "https://www.youtube.com/s/player/abc123/base.js",
				stack: "TypeError: foo at https://www.youtube.com/s/player/abc123/base.js:12:3",
				message: "Cannot read properties of null",
				extensionId: extId,
			}),
			false,
			"Must ignore YouTube player base.js errors",
		);
		assert.strictEqual(
			isExtensionOwnedError({
				filename: "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js",
				stack: "",
				message: "Script error.",
				extensionId: extId,
			}),
			false,
			"Must ignore third-party ad/script errors",
		);
		assert.strictEqual(
			isExtensionOwnedError({
				filename: "",
				stack: "",
				message: "ResizeObserver loop limit exceeded",
				extensionId: extId,
				isExtensionPage: true,
			}),
			false,
			"Must ignore ResizeObserver noise",
		);
		assert.strictEqual(
			isExtensionOwnedError({
				filename: "yt_content.js",
				stack: "Error: ResizeObserver loop limit exceeded\n at yt_content.js:12:1",
				message: "ResizeObserver loop limit exceeded",
				extensionId: extId,
			}),
			false,
			"Must reject ResizeObserver noise even when wrapped by extension stack",
		);
		assert.strictEqual(
			isExtensionOwnedError({
				filename: `chrome-extension://${extId}/popup.js`,
				stack: `Error: boom\n at chrome-extension://${extId}/popup.js:42:10`,
				message: "boom",
				extensionId: extId,
			}),
			true,
			"Must accept chrome-extension://<extId> errors",
		);
		assert.strictEqual(
			isExtensionOwnedError({
				filename: "yt_player.js",
				stack: "Error: audio boost\n at syncVolumeBoost (yt_player.js:120:5)",
				message: "audio boost",
			}),
			true,
			"Must accept YT Tools MAIN-world script errors",
		);
	}
	console.log("  [OK] Third-party page error filtering");

	// 4. PII / query / token / cookie / path stripping & length caps
	{
		const cleanUrl = sanitizeUrlPath(
			"https://www.youtube.com/watch?v=abc123&token=SECRET_TOK&cookie=SID=123#t=42",
		);
		assert.strictEqual(cleanUrl, "www.youtube.com/watch");

		const cleanExtUrl = sanitizeUrlPath("chrome-extension://abcdefghijklmnop/popup.html?debug=1");
		assert.strictEqual(cleanExtUrl, "ext:/popup.html");

		const cleanMsg = sanitizeText(
			"Failed fetch https://example.com/api?token=abc&sig=999 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9 at /home/alice/secret.txt cookie=mycookie",
			MAX_MESSAGE_LEN,
		);
		assert.ok(!cleanMsg.includes("token=abc"), "Query params must be stripped");
		assert.ok(!cleanMsg.includes("eyJhbGciOiJIUzI1NiJ9"), "Bearer token must be redacted");
		assert.ok(!cleanMsg.includes("/home/alice"), "Home path must be masked");
		assert.ok(!cleanMsg.includes("mycookie"), "Cookie param must be redacted");

		const longMsg = sanitizeText("x".repeat(MAX_MESSAGE_LEN + 200), MAX_MESSAGE_LEN);
		assert.strictEqual(longMsg.length, MAX_MESSAGE_LEN, "Message must respect length cap");
	}
	console.log("  [OK] PII / query / secret stripping & length caps");

	// 5. Cross-context capture, popup-only gating, & clear
	{
		resetDiagnosticRateLimiter();
		const storage = createMockStorage();
		const contexts = ["background", "popup", "content", "yt_main", "yt_bridge"];
		for (let i = 0; i < contexts.length; i++) {
			await recordDiagnostic(
				{
					level: i % 2 === 0 ? "error" : "warn",
					context: contexts[i],
					area: `area_${contexts[i]}`,
					message: `Test issue from ${contexts[i]}`,
				},
				{ storageArea: storage, now: 1_700_000_000_000 + i * 2000 },
			);
		}
		const report = await getDiagnosticLog({ storageArea: storage, now: 1_700_000_050_000 });
		assert.strictEqual(report.counts.unique, 5);
		assert.strictEqual(report.counts.errors, 3);
		assert.strictEqual(report.counts.warnings, 2);

		// Popup-only gating for get & clear
		const tabGet = await handleDiagnosticLogMessage(
			{ action: "shinku_diag_get" },
			{ tab: { id: 1 } },
			{ storageArea: storage },
		);
		assert.strictEqual(tabGet.success, false, "Content tab must not read diagnostics");

		const tabClear = await handleDiagnosticLogMessage(
			{ action: "shinku_diag_clear" },
			{ tab: { id: 1 } },
			{ storageArea: storage },
		);
		assert.strictEqual(tabClear.success, false, "Content tab must not clear diagnostics");

		const popupClear = await handleDiagnosticLogMessage(
			{ action: "shinku_diag_clear" },
			{},
			{ storageArea: storage },
		);
		assert.strictEqual(popupClear.success, true);
		const afterClear = await getDiagnosticLog({ storageArea: storage });
		assert.strictEqual(afterClear.counts.unique, 0);
	}
	console.log("  [OK] Cross-context capture, popup-only gating & clear");

	// 6. Rate limiting & MAIN-world buffering/forwarding in yt_diag.js
	{
		const { diag, listeners } = loadYtDiagInSandbox({ isolated: false });
		diag.attachGlobalHandlers();

		// Global error handler ignores YouTube page error
		listeners.error[0]({
			filename: "https://www.youtube.com/s/player/xyz/base.js",
			message: "YouTube internal glitch",
			error: { stack: "at https://www.youtube.com/s/player/xyz/base.js:1:1" },
		});
		// Global error handler captures our own script error
		listeners.error[0]({
			filename: "yt_feed_filter.js",
			message: "Filter crash",
			error: { stack: "TypeError: Filter crash\n at yt_feed_filter.js:55:2" },
		});

		// Tight loop rate-limiting
		for (let i = 0; i < 25; i++) {
			diag.warn("dom_loop", "Repeated selector miss");
		}
		for (let i = 0; i < 20; i++) {
			diag.warn(`burst_${i}`, `Distinct warning ${i}`);
		}

		const forwarded = [];
		diag.setBridgeForwarder((entry) => forwarded.push(entry));
		assert.ok(forwarded.length >= 2 && forwarded.length <= 10, `Rate limiter must bound burst (got ${forwarded.length})`);
		assert.ok(forwarded.some((e) => e.message === "Filter crash"), "Own script error must be captured");
		assert.ok(!forwarded.some((e) => e.message.includes("YouTube internal")), "Third-party YT error must be filtered");
		assert.strictEqual(forwarded[0].urlPath, "www.youtube.com/watch", "Query params stripped at capture");
	}
	console.log("  [OK] MAIN-world buffering, filtering & rate-limiting");

	// 7. Zero throw & zero recursion on logger/storage failure
	{
		resetDiagnosticRateLimiter();
		const brokenStorage = {
			async get() {
				throw new Error("QuotaExceededError");
			},
			async set() {
				throw new Error("QuotaExceededError");
			},
		};
		const res = await recordDiagnostic(
			{ level: "error", context: "background", area: "test", message: "Should not throw" },
			{ storageArea: brokenStorage },
		);
		assert.strictEqual(res, null, "recordDiagnostic must swallow storage errors and return null");

		// SystemLogger diagnosticSink recursion guard
		let sinkCalls = 0;
		logger.setDiagnosticSink(() => {
			sinkCalls += 1;
			logger.warn("Recursive warning inside sink");
			throw new Error("Sink exploded");
		});
		logger.warn("Trigger warning");
		logger.setDiagnosticSink(null);
		assert.strictEqual(sinkCalls, 1, "SystemLogger diagnosticSink must not recurse or throw");

		// clearDiagnosticLog on broken storage never throws
		const clearRes = await clearDiagnosticLog({ storageArea: brokenStorage });
		assert.strictEqual(clearRes.success, false);

		// summarizeDiagnosticLog handles garbage input safely
		const summary = summarizeDiagnosticLog({ entries: [null, 42, { message: "" }] });
		assert.strictEqual(summary.counts.unique, 0);
	}
	console.log("  [OK] Zero throw & zero recursion on logger/storage failure");

	// 8. ISOLATED-world forwarding from MAIN
	{
		const { diag, sentMessages } = loadYtDiagInSandbox({ isolated: true });
		const ok = diag.forwardFromMain({
			level: "warn",
			area: "player",
			message: "Fallback player selector used",
			urlPath: "www.youtube.com/watch",
		});
		assert.strictEqual(ok, true);
		assert.strictEqual(sentMessages.length, 1);
		assert.strictEqual(sentMessages[0].action, "shinku_diag_record");
		assert.strictEqual(sentMessages[0].entry.context, "yt_main");
		assert.strictEqual(sentMessages[0].entry.area, "player");
	}
	console.log("  [OK] ISOLATED-world MAIN forwarding");

	// Verify storage key constant
	assert.strictEqual(SHINKU_DIAGNOSTIC_LOG_KEY, "shinkuDiagnosticLog");

	console.log("ALL BROWSER DIAGNOSTICS TESTS PASSED!");
}

runTests().catch((err) => {
	console.error("Test failed:", err);
	process.exit(1);
});
