/**
 * YouTube Tools unit tests: shadow resume library and Stage 1/Stage 2 audit regressions.
 */
const assert = require("node:assert").strict;
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { ROOT, createChromeMock, runScriptInDom } = require("./yt_tools_test_harness.js");

async function testYtShadowResumeLibrary() {
	// 1. Service-level TTL pruning, 200-entry rolling cap, and popup-only clear guard
	{
		const svc = await import("../../background/yt_tools_service.js");
		const now = Date.now();
		const oldTs = now - 10 * 86400 * 1000;
		const freshMap = {
			oldVid12345: { videoId: "oldVid12345", time: 500, duration: 1200, updatedAt: oldTs },
			newVid12345: { videoId: "newVid12345", time: 600, duration: 1200, updatedAt: now - 1000 },
		};
		const pruned = svc.normalizeAndPruneShadowResumeMap(freshMap, { retentionDays: 7, now });
		assert.strictEqual(pruned.oldVid12345, undefined, "Expired entry (>7d) must be pruned");
		assert.strictEqual(pruned.newVid12345?.time, 600, "Fresh entry must be retained");

		// Rolling cap at 200 entries
		const bulk = {};
		for (let i = 0; i < 215; i++) {
			const id = `vid_${String(i).padStart(4, "0")}`;
			bulk[id] = { videoId: id, time: 100, duration: 600, updatedAt: now - (215 - i) * 1000 };
		}
		const capped = svc.normalizeAndPruneShadowResumeMap(bulk, { retentionDays: 7, maxEntries: 200, now });
		assert.strictEqual(Object.keys(capped).length, 200, "Shadow resume map must cap at 200 entries");
		assert.strictEqual(capped.vid_0000, undefined, "Oldest entry should be evicted");
		assert.ok(capped.vid_0214, "Newest entry should be kept");

		// Popup-only clear guard
		const prevChrome = globalThis.chrome;
		try {
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuShadowResume: { abcdef12345: { videoId: "abcdef12345", time: 200, duration: 1000, updatedAt: now } },
			});
			globalThis.chrome = mock.chrome;

			const tabClearRes = await svc.handleShadowResumeMutation(
				{ op: "clear" },
				{ tab: { id: 1, url: "https://www.youtube.com/watch?v=abcdef12345" } }
			);
			assert.strictEqual(tabClearRes.success, false, "Tab caller must not clear shadow resume history");

			const popupClearRes = await svc.handleShadowResumeMutation({ op: "clear" }, null);
			assert.strictEqual(popupClearRes.success, true);
			assert.deepStrictEqual(mock.localData.shinkuShadowResume, {});
		} finally {
			globalThis.chrome = prevChrome;
		}
	}

	// 2. Auto-resume, no-clobber before resume check, ad skip, finish delete, never touches shinkuLibrary
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=shadowVid01", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 2;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 3600, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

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
			settings["shadow-resume-settings"]["shadow-resume-master"] = true;
			settings["shadow-resume-settings"]["shadow-resume-mode"] = "auto";
			settings["shadow-resume-settings"]["shadow-resume-min-duration"] = 60;

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			// Pause before shadow resume data arrives must NOT overwrite saved 40:00
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Must not write shadow progress before shadow data is loaded & checked"
			);

			// Deliver saved 40:00 (2400s) -> auto-resume seeks to 2400s
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							shadowVid01: { videoId: "shadowVid01", time: 2400, duration: 3600, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(currentTime, 2400, "Auto-resume should seek to saved 2400s");

			// Advance to 2500s and pause -> saves shadow entry, never touches shinkuLibrary
			currentTime = 2500;
			video.dispatchEvent(new dom.window.Event("pause"));
			const saveMsg = posted.find((m) => m?.type === "SHINKU__saveShadowResume" && !m.data?.remove);
			assert.ok(saveMsg, "Pause should persist shadow progress");
			assert.strictEqual(saveMsg.data.time, 2500);
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveToLibrary"),
				false,
				"Shadow resume must NEVER write to main shinkuLibrary"
			);

			// Ad playing must skip recording
			const playerEl = dom.window.document.getElementById("movie_player");
			playerEl.classList.add("ad-showing");
			currentTime = 2600;
			posted.length = 0;
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(posted.length, 0, "Ad playback must not record shadow progress");
			playerEl.classList.remove("ad-showing");

			// Reaching end (within default last 20s) with default 3-day completed retention moves entry to Completed
			currentTime = 3585;
			video.dispatchEvent(new dom.window.Event("pause"));
			const completeMsg = posted.find(
				(m) => m?.type === "SHINKU__saveShadowResume" && m.data?.completed === true
			);
			assert.ok(completeMsg, "Finishing video should mark its shadow resume entry as completed");
			assert.strictEqual(completeMsg.data.videoId, "shadowVid01");
			assert.strictEqual(completeMsg.data.time, 3585);
		} finally {
			dom.window.close();
		}
	}

	// 3. Prompt toast mode & explicit ?t= respect
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=promptVid01", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 1;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1800, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["shadow-resume-settings"]["shadow-resume-mode"] = "prompt";

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							promptVid01: { videoId: "promptVid01", time: 615, duration: 1800, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			const toast = dom.window.document.getElementById("shinku-shadow-resume-toast");
			assert.ok(toast, "Prompt mode should render resume toast");
			assert.ok(toast.textContent.includes("10:15"), `Expected 10:15 in toast, got: ${toast.textContent}`);
			assert.strictEqual(currentTime, 1, "Prompt mode must not auto-seek before user clicks Resume");

			// Playing past 15s while toast is still open must NOT dismiss toast or overwrite saved timestamp
			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};
			currentTime = 25;
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.ok(
				dom.window.document.getElementById("shinku-shadow-resume-toast"),
				"Prompt toast must stay open when playback crosses 15s before user responds"
			);
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Must pause shadow writes while prompt toast is still open"
			);

			const resumeBtn = Array.from(toast.querySelectorAll("button")).find((b) => b.textContent === "Resume");
			resumeBtn.click();
			assert.strictEqual(currentTime, 615, "Clicking Resume must seek to 615s");
			assert.strictEqual(dom.window.document.getElementById("shinku-shadow-resume-toast"), null);

			// Once toast closes, subsequent pause writes resume normally
			currentTime = 630;
			video.dispatchEvent(new dom.window.Event("pause"));
			const postResumeSave = posted.find((m) => m?.type === "SHINKU__saveShadowResume");
			assert.ok(postResumeSave, "Shadow writes should resume after user clicks Resume");
			assert.strictEqual(postResumeSave.data.time, 630);
		} finally {
			dom.window.close();
		}
	}

	// 4. Explicit ?t= URL parameter must NOT be overridden
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=explicitVid1&t=120s", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 0;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1800, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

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
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							explicitVid1: { videoId: "explicitVid1", time: 900, duration: 1800, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(currentTime, 0, "Explicit ?t= URL param must prevent shadow auto-resume");
		} finally {
			dom.window.close();
		}
	}

	// 5. Popup Shadow Resume Settings UI counts + Clear Completed & Clear Shadow History buttons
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
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuShadowResume: {
					vidA: { videoId: "vidA", time: 100, duration: 500, updatedAt: now },
					vidB: { videoId: "vidB", time: 200, duration: 500, updatedAt: now },
					vidDone: {
						videoId: "vidDone",
						time: 490,
						duration: 500,
						updatedAt: now,
						completed: true,
						completedAt: now,
					},
				},
			});
			let clearedCompleted = false;
			let clearedAll = false;
			mock.chrome.runtime.sendMessage = async (msg) => {
				if (msg?.action === "shinku_yt_shadow_resume_mutate" && msg.op === "clear_completed") {
					clearedCompleted = true;
					delete mock.localData.shinkuShadowResume.vidDone;
					return { success: true, count: 2, activeCount: 2, completedCount: 0 };
				}
				if (msg?.action === "shinku_yt_shadow_resume_mutate" && msg.op === "clear") {
					clearedAll = true;
					mock.localData.shinkuShadowResume = {};
					return { success: true, count: 0, activeCount: 0, completedCount: 0 };
				}
				return { success: true };
			};
			globalThis.chrome = mock.chrome;

			const defaultsSrc = fs.readFileSync(path.join(ROOT, "yt-tools/yt_defaults.js"), "utf8");
			new Function(defaultsSrc)();

			const { createYouTubeToolsManager } = await import("../../popup/popup_youtube.js");
			const manager = createYouTubeToolsManager({});
			await manager.initialize();

			const countEl = dom.window.document.getElementById("yt-shadow-resume-count");
			const clearCompletedBtn = dom.window.document.getElementById("yt-shadow-resume-clear-completed-btn");
			const clearBtn = dom.window.document.getElementById("yt-shadow-resume-clear-btn");
			assert.ok(countEl && clearCompletedBtn && clearBtn, "Shadow Resume count & clear buttons should render");
			assert.strictEqual(countEl.textContent, "In-progress: 2 · Completed: 1");
			assert.strictEqual(clearCompletedBtn.disabled, false);
			assert.strictEqual(clearBtn.disabled, false);

			clearCompletedBtn.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.strictEqual(clearedCompleted, true);
			assert.strictEqual(countEl.textContent, "In-progress: 2 · Completed: 0");
			assert.strictEqual(clearCompletedBtn.disabled, true);
			assert.strictEqual(clearBtn.disabled, false);

			clearBtn.click();
			await new Promise((r) => setTimeout(r, 20));
			assert.strictEqual(clearedAll, true);
			assert.strictEqual(countEl.textContent, "In-progress: 0 · Completed: 0");
			assert.strictEqual(clearCompletedBtn.disabled, true);
			assert.strictEqual(clearBtn.disabled, true);
		} finally {
			globalThis.document = prevDoc;
			globalThis.window = prevWin;
			globalThis.chrome = prevChrome;
			globalThis.SHINKU_YT_DEFAULTS = prevDefaults;
			globalThis.SHINKU_YT_UI_SCHEMA = prevSchema;
			dom.window.close();
		}
	}

	// 6. Pre-roll ad defers applyShadowResume until real video starts (even without loadedmetadata)
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player" class="ad-showing"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=adResume001", runScripts: "outside-only" }
		);
		try {
			const playerEl = dom.window.document.getElementById("movie_player");
			const video = dom.window.document.querySelector("video");
			let currentTime = 0;
			let duration = 30;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => duration, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });
			dom.window.requestAnimationFrame = () => 1;

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["shadow-resume-settings"]["shadow-resume-master"] = true;
			settings["shadow-resume-settings"]["shadow-resume-mode"] = "auto";

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							adResume001: { videoId: "adResume001", time: 420, duration: 1800, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			assert.strictEqual(currentTime, 0, "Pre-roll ad must not be sought");

			// Even pausing during the ad must not write shadow progress
			currentTime = 20;
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Pre-roll ad must not record shadow progress"
			);

			// Real video starts (no loadedmetadata re-fired; ad-showing removed)
			currentTime = 0;
			duration = 1800;
			playerEl.classList.remove("ad-showing");
			await new Promise((r) => setTimeout(r, 15));
			assert.strictEqual(currentTime, 420, "Shadow resume should apply once pre-roll ad finishes");

			// Subsequent pause now records progress (proving shadowResumeCheckedForId was set for real video)
			currentTime = 450;
			video.dispatchEvent(new dom.window.Event("pause"));
			const saved = posted.find((m) => m?.type === "SHINKU__saveShadowResume");
			assert.ok(saved, "Progress should record after pre-roll ad finishes and video resumes");
			assert.strictEqual(saved.data.time, 450);
		} finally {
			dom.window.close();
		}
	}

	// 7. SPA navigation (Video A -> Video B) flushes A and blocks A's stale currentTime from bleeding into B
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=spaVidA0001", runScripts: "outside-only" }
		);
		try {
			const playerEl = dom.window.document.getElementById("movie_player");
			const video = dom.window.document.querySelector("video");
			let currentTime = 1200;
			let duration = 1800;
			let playerVideoId = "spaVidA0001";
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => duration, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });
			playerEl.getVideoData = () => (playerVideoId ? { video_id: playerVideoId } : {});
			dom.window.requestAnimationFrame = () => 1;

			const posted = [];
			const origPost = dom.window.postMessage.bind(dom.window);
			dom.window.postMessage = (msg, origin) => {
				posted.push(msg);
				return origPost(msg, origin);
			};

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["shadow-resume-settings"]["shadow-resume-master"] = true;
			settings["shadow-resume-settings"]["shadow-resume-mode"] = "auto";

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							spaVidB0002: { videoId: "spaVidB0002", time: 500, duration: 1500, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			// SPA navigate A -> B while video.currentTime is STILL Video A's 1200s
			dom.window.history.pushState({}, "", "https://www.youtube.com/watch?v=spaVidB0002");
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__NEW_YOUTUBE_URL", videoId: "spaVidB0002" },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			// Must flush Video A at 1200s
			const flushA = posted.find(
				(m) => m?.type === "SHINKU__saveShadowResume" && m.data?.videoId === "spaVidA0001"
			);
			assert.ok(flushA, "SPA navigation must flush Video A before switching pageID");
			assert.strictEqual(flushA.data.time, 1200);

			// Even if player.getVideoData() returns empty or flips to B before currentTime resets,
			// Video A's stale 1200s must NOT bleed into Video B's check or first save
			posted.length = 0;
			playerVideoId = "";
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__updatingShadowResume",
						data: {
							spaVidB0002: { videoId: "spaVidB0002", time: 500, duration: 1500, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Empty player video_id during SPA transition must not save stale time under Video B"
			);

			// Flip playerVideoId to B while currentTime is STILL Video A's stale 1200s,
			// and let initWatchPage retry bind the video element and invoke applyShadowResume()
			playerVideoId = "spaVidB0002";
			await new Promise((r) => setTimeout(r, 290));
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Video A stale currentTime (1200s) must not save under Video B before reset"
			);

			// Once Video B actually loads (currentTime resets to 0 and loadedmetadata fires), Video B resumes to 500s
			currentTime = 0;
			duration = 1500;
			video.dispatchEvent(new dom.window.Event("loadedmetadata"));
			assert.strictEqual(currentTime, 500, "Video B should resume to its own saved 500s after reset");

			currentTime = 520;
			video.dispatchEvent(new dom.window.Event("pause"));
			const saveB = posted.find(
				(m) => m?.type === "SHINKU__saveShadowResume" && m.data?.videoId === "spaVidB0002"
			);
			assert.ok(saveB, "Video B should record its own progress after resume");
			assert.strictEqual(saveB.data.time, 520);
		} finally {
			dom.window.close();
		}
	}

	// 8. Custom completion % and remaining-seconds thresholds (including remainingSec = 0)
	{
		const setupCustomThresholdDom = (videoId, durationSec) => {
			const dom = new JSDOM(
				`<!DOCTYPE html><html><body>
					<div id="movie_player"><video class="html5-main-video"></video></div>
				</body></html>`,
				{ url: `https://www.youtube.com/watch?v=${videoId}`, runScripts: "outside-only" }
			);
			const video = dom.window.document.querySelector("video");
			let currentTime = 0;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => durationSec, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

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

			return {
				dom,
				video,
				posted,
				getCurrentTime: () => currentTime,
				setCurrentTime: (v) => {
					currentTime = v;
				},
			};
		};

		// 8a. Custom completion percent (80%) triggers completion before default 95%
		{
			const ctx = setupCustomThresholdDom("pctVid00001", 1000);
			try {
				const settings = JSON.parse(JSON.stringify(ctx.dom.window.SHINKU_YT_DEFAULTS));
				settings["shadow-resume-settings"]["shadow-resume-complete-percent"] = 80;
				settings["shadow-resume-settings"]["shadow-resume-complete-remaining-sec"] = 10;
				settings["shadow-resume-settings"]["shadow-resume-completed-retention-days"] = 3;

				ctx.dom.window.dispatchEvent(
					new ctx.dom.window.MessageEvent("message", {
						data: { type: "SHINKU__userSetting", data: settings },
						source: ctx.dom.window,
						origin: ctx.dom.window.location.origin,
					})
				);
				ctx.dom.window.dispatchEvent(
					new ctx.dom.window.MessageEvent("message", {
						data: { type: "SHINKU__shadowResume", data: {} },
						source: ctx.dom.window,
						origin: ctx.dom.window.location.origin,
					})
				);

				// Record active progress at 750s (75% < 80%)
				ctx.setCurrentTime(750);
				ctx.video.dispatchEvent(new ctx.dom.window.Event("pause"));
				const activeSave = ctx.posted.find(
					(m) => m?.type === "SHINKU__saveShadowResume" && !m.data?.completed && !m.data?.remove
				);
				assert.ok(activeSave, "75% should stay active under 80% completion threshold");

				// Cross 80% at 810s (190s remaining > 10s, but 81% >= 80%)
				ctx.posted.length = 0;
				ctx.setCurrentTime(810);
				ctx.video.dispatchEvent(new ctx.dom.window.Event("pause"));
				const completeSave = ctx.posted.find(
					(m) => m?.type === "SHINKU__saveShadowResume" && m.data?.completed === true
				);
				assert.ok(completeSave, "81% must trigger completion under custom 80% threshold");
			} finally {
				ctx.dom.window.close();
			}
		}

		// 8b. Custom remaining seconds (120s) triggers completion; remainingSec = 0 disables remaining check
		{
			const ctx = setupCustomThresholdDom("remVid00001", 1000);
			try {
				const settings = JSON.parse(JSON.stringify(ctx.dom.window.SHINKU_YT_DEFAULTS));
				settings["shadow-resume-settings"]["shadow-resume-complete-percent"] = 99;
				settings["shadow-resume-settings"]["shadow-resume-complete-remaining-sec"] = 120;
				settings["shadow-resume-settings"]["shadow-resume-completed-retention-days"] = 3;

				ctx.dom.window.dispatchEvent(
					new ctx.dom.window.MessageEvent("message", {
						data: { type: "SHINKU__userSetting", data: settings },
						source: ctx.dom.window,
						origin: ctx.dom.window.location.origin,
					})
				);
				ctx.dom.window.dispatchEvent(
					new ctx.dom.window.MessageEvent("message", {
						data: { type: "SHINKU__shadowResume", data: {} },
						source: ctx.dom.window,
						origin: ctx.dom.window.location.origin,
					})
				);

				ctx.setCurrentTime(500);
				ctx.video.dispatchEvent(new ctx.dom.window.Event("pause"));
				ctx.posted.length = 0;

				// 890s = 89% (< 99%), 110s remaining (<= 120s) -> completes!
				ctx.setCurrentTime(890);
				ctx.video.dispatchEvent(new ctx.dom.window.Event("pause"));
				const completeSave = ctx.posted.find(
					(m) => m?.type === "SHINKU__saveShadowResume" && m.data?.completed === true
				);
				assert.ok(completeSave, "110s remaining must trigger completion under 120s threshold");
			} finally {
				ctx.dom.window.close();
			}
		}

		// 8c. remainingSec = 0 disables remaining-seconds check (only percent applies)
		{
			const ctx = setupCustomThresholdDom("remZero0001", 100);
			try {
				const settings = JSON.parse(JSON.stringify(ctx.dom.window.SHINKU_YT_DEFAULTS));
				settings["shadow-resume-settings"]["shadow-resume-complete-percent"] = 95;
				settings["shadow-resume-settings"]["shadow-resume-complete-remaining-sec"] = 0;
				settings["shadow-resume-settings"]["shadow-resume-completed-retention-days"] = 3;

				ctx.dom.window.dispatchEvent(
					new ctx.dom.window.MessageEvent("message", {
						data: { type: "SHINKU__userSetting", data: settings },
						source: ctx.dom.window,
						origin: ctx.dom.window.location.origin,
					})
				);
				ctx.dom.window.dispatchEvent(
					new ctx.dom.window.MessageEvent("message", {
						data: { type: "SHINKU__shadowResume", data: {} },
						source: ctx.dom.window,
						origin: ctx.dom.window.location.origin,
					})
				);

				// 90s on 100s video = 10s remaining, 90% < 95% -> must stay active when remainingSec = 0
				ctx.setCurrentTime(90);
				ctx.video.dispatchEvent(new ctx.dom.window.Event("pause"));
				const activeSave = ctx.posted.find(
					(m) => m?.type === "SHINKU__saveShadowResume" && !m.data?.completed && !m.data?.remove
				);
				assert.ok(activeSave, "remainingSec=0 must disable remaining-seconds completion check");
			} finally {
				ctx.dom.window.close();
			}
		}
	}

	// 9. Completed bucket 3-day TTL pruning, separate rolling cap, op: "complete", op: "clear_completed", and 0-day delete
	{
		const svc = await import("../../background/yt_tools_service.js");
		const now = Date.now();
		const mixedMap = {
			activeFresh: { videoId: "activeFresh", time: 300, duration: 1000, updatedAt: now - 5 * 86400 * 1000 },
			doneFresh: {
				videoId: "doneFresh",
				time: 980,
				duration: 1000,
				updatedAt: now - 2 * 86400 * 1000,
				completed: true,
				completedAt: now - 2 * 86400 * 1000,
			},
			doneExpired: {
				videoId: "doneExpired",
				time: 990,
				duration: 1000,
				updatedAt: now - 4 * 86400 * 1000,
				completed: true,
				completedAt: now - 4 * 86400 * 1000,
			},
		};
		const pruned = svc.normalizeAndPruneShadowResumeMap(mixedMap, {
			retentionDays: 7,
			completedRetentionDays: 3,
			now,
		});
		assert.ok(pruned.activeFresh, "5-day-old active entry must survive 7-day active TTL");
		assert.ok(pruned.doneFresh && pruned.doneFresh.completed === true, "2-day-old completed entry must survive 3-day TTL");
		assert.strictEqual(pruned.doneExpired, undefined, "4-day-old completed entry must be pruned under 3-day TTL");

		// completedRetentionDays = 0 prunes all completed entries immediately while keeping active entries
		const zeroPruned = svc.normalizeAndPruneShadowResumeMap(mixedMap, {
			retentionDays: 7,
			completedRetentionDays: 0,
			now,
		});
		assert.ok(zeroPruned.activeFresh, "Active entry must remain when completedRetentionDays = 0");
		assert.strictEqual(zeroPruned.doneFresh, undefined, "Completed entry must be pruned when completedRetentionDays = 0");

		// Separate rolling cap for completed entries
		const bulkCompleted = {};
		for (let i = 0; i < 210; i++) {
			const id = `done_${String(i).padStart(4, "0")}`;
			bulkCompleted[id] = {
				videoId: id,
				time: 990,
				duration: 1000,
				updatedAt: now - (210 - i) * 1000,
				completed: true,
				completedAt: now - (210 - i) * 1000,
			};
		}
		bulkCompleted.activeKeep = { videoId: "activeKeep", time: 120, duration: 1000, updatedAt: now };
		const capped = svc.normalizeAndPruneShadowResumeMap(bulkCompleted, {
			retentionDays: 7,
			completedRetentionDays: 3,
			maxEntries: 200,
			maxCompletedEntries: 200,
			now,
		});
		assert.ok(capped.activeKeep, "Active entry must not be evicted by completed bucket cap");
		assert.strictEqual(capped.done_0000, undefined, "Oldest completed entry should be evicted at 200 cap");
		assert.ok(capped.done_0209, "Newest completed entry should be retained");
		assert.strictEqual(Object.keys(capped).length, 201, "200 completed + 1 active = 201 entries");

		// Service mutations: complete, re-activate via save, clear_completed guard & behavior, 0-day immediate delete
		const prevChrome = globalThis.chrome;
		try {
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuExtensionSettings: {
					"shadow-resume-settings": {
						"shadow-resume-retention-days": 7,
						"shadow-resume-completed-retention-days": 3,
					},
				},
				shinkuShadowResume: {
					vidActive1: { videoId: "vidActive1", time: 400, duration: 1000, updatedAt: now },
					vidToDone1: { videoId: "vidToDone1", time: 800, duration: 1000, updatedAt: now },
				},
			});
			globalThis.chrome = mock.chrome;
			const ytSender = { tab: { id: 7, url: "https://www.youtube.com/watch?v=vidToDone1" } };

			// Complete from YouTube tab
			const compRes = await svc.handleShadowResumeMutation(
				{ op: "complete", videoId: "vidToDone1", time: 970, duration: 1000 },
				ytSender
			);
			assert.strictEqual(compRes.success, true);
			assert.strictEqual(compRes.completed, true);
			assert.strictEqual(compRes.activeCount, 1);
			assert.strictEqual(compRes.completedCount, 1);
			assert.strictEqual(mock.localData.shinkuShadowResume.vidToDone1.completed, true);
			assert.ok(mock.localData.shinkuShadowResume.vidToDone1.completedAt > 0);

			// Tab cannot call clear_completed
			const tabClearComp = await svc.handleShadowResumeMutation({ op: "clear_completed" }, ytSender);
			assert.strictEqual(tabClearComp.success, false, "Tab caller must not clear completed bucket");

			// Re-activating via op: "save" clears completed flag
			const reactivateRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: "vidToDone1", time: 45, duration: 1000 },
				ytSender
			);
			assert.strictEqual(reactivateRes.success, true);
			assert.strictEqual(reactivateRes.activeCount, 2);
			assert.strictEqual(reactivateRes.completedCount, 0);
			assert.strictEqual(mock.localData.shinkuShadowResume.vidToDone1.completed, undefined);

			// Mark completed again, then popup clear_completed removes only completed entries
			await svc.handleShadowResumeMutation(
				{ op: "complete", videoId: "vidToDone1", time: 980, duration: 1000 },
				ytSender
			);
			const popupClearComp = await svc.handleShadowResumeMutation({ op: "clear_completed" }, null);
			assert.strictEqual(popupClearComp.success, true);
			assert.strictEqual(popupClearComp.activeCount, 1);
			assert.strictEqual(popupClearComp.completedCount, 0);
			assert.ok(mock.localData.shinkuShadowResume.vidActive1, "clear_completed must keep active entries");
			assert.strictEqual(mock.localData.shinkuShadowResume.vidToDone1, undefined);

			// With completed-retention-days = 0, op: "complete" deletes immediately
			mock.localData.shinkuExtensionSettings["shadow-resume-settings"][
				"shadow-resume-completed-retention-days"
			] = 0;
			const zeroCompRes = await svc.handleShadowResumeMutation(
				{ op: "complete", videoId: "vidActive1", time: 990, duration: 1000 },
				ytSender
			);
			assert.strictEqual(zeroCompRes.success, true);
			assert.strictEqual(zeroCompRes.completed, false);
			assert.strictEqual(zeroCompRes.removed, true);
			assert.strictEqual(mock.localData.shinkuShadowResume.vidActive1, undefined);
		} finally {
			globalThis.chrome = prevChrome;
		}
	}

	// 10. Completed video never auto-resumes or shows toast, and re-activates when re-watched past 15s
	{
		for (const mode of ["auto", "prompt"]) {
			const dom = new JSDOM(
				`<!DOCTYPE html><html><body>
					<div id="movie_player"><video class="html5-main-video"></video></div>
				</body></html>`,
				{ url: "https://www.youtube.com/watch?v=rewatchVid1", runScripts: "outside-only" }
			);
			try {
				const video = dom.window.document.querySelector("video");
				let currentTime = 0;
				Object.defineProperty(video, "currentTime", {
					get: () => currentTime,
					set: (v) => {
						currentTime = v;
					},
					configurable: true,
				});
				Object.defineProperty(video, "duration", { get: () => 1000, configurable: true });
				Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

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
				settings["shadow-resume-settings"]["shadow-resume-mode"] = mode;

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
								rewatchVid1: {
									videoId: "rewatchVid1",
									time: 970,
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

				assert.strictEqual(currentTime, 0, `Completed video must start at 0:00 in ${mode} mode`);
				assert.strictEqual(
					dom.window.document.getElementById("shinku-shadow-resume-toast"),
					null,
					`Completed video must not show resume toast in ${mode} mode`
				);

				// Below 15s stays completed (no write)
				posted.length = 0;
				currentTime = 10;
				video.dispatchEvent(new dom.window.Event("pause"));
				assert.strictEqual(
					posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
					false,
					"Re-watch below 15s must not re-activate completed video"
				);

				// Past 15s and below completion threshold re-activates to active tracking
				currentTime = 35;
				video.dispatchEvent(new dom.window.Event("pause"));
				const reactivateMsg = posted.find(
					(m) => m?.type === "SHINKU__saveShadowResume" && !m.data?.completed && !m.data?.remove
				);
				assert.ok(reactivateMsg, `Re-watch past 15s must re-activate tracking in ${mode} mode`);
				assert.strictEqual(reactivateMsg.data.time, 35);
			} finally {
				dom.window.close();
			}
		}
	}

	// 11. 0-day completed retention deletes immediately on completion in content script
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=zeroRetVid1", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 500;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1000, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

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
			settings["shadow-resume-settings"]["shadow-resume-completed-retention-days"] = 0;

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							zeroRetVid1: { videoId: "zeroRetVid1", time: 500, duration: 1000, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			currentTime = 985;
			video.dispatchEvent(new dom.window.Event("pause"));
			const removeMsg = posted.find((m) => m?.type === "SHINKU__saveShadowResume" && m.data?.remove === true);
			assert.ok(removeMsg, "0-day completed retention must immediately delete on completion");
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume" && m.data?.completed === true),
				false,
				"0-day completed retention must not emit completed: true"
			);
		} finally {
			dom.window.close();
		}
	}
}

async function testYtStage1FixRegressions() {
	// 1. Empty string "" in numeric Shadow Resume settings falls back to defaults (never coerces to 0)
	{
		const svc = await import("../../background/yt_tools_service.js");
		const now = Date.now();
		const map = {
			active1: { videoId: "active1", time: 200, duration: 1000, updatedAt: now - 2 * 86400 * 1000 },
			done1: {
				videoId: "done1",
				time: 980,
				duration: 1000,
				updatedAt: now - 1 * 86400 * 1000,
				completed: true,
				completedAt: now - 1 * 86400 * 1000,
			},
		};
		const pruned = svc.normalizeAndPruneShadowResumeMap(map, {
			retentionDays: "",
			completedRetentionDays: "",
			now,
		});
		assert.ok(pruned.active1, 'Empty string retentionDays must fall back to default 7d, not 0');
		assert.ok(pruned.done1, 'Empty string completedRetentionDays must fall back to default 3d, not 0');
	}

	// 2. Out-of-order SHINKU__Library arriving after SHINKU__shadowResume dismisses shadow toast and applies fast resume
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=raceLibVid1", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 1;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1800, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

			runScriptInDom(dom, "yt-tools/yt_defaults.js");
			dom.window.requestAnimationFrame = () => 1;
			dom.window.cancelAnimationFrame = () => {};
			runScriptInDom(dom, "yt-tools/yt_content.js", {
				requestAnimationFrame: dom.window.requestAnimationFrame,
				cancelAnimationFrame: dom.window.cancelAnimationFrame,
			});

			const settings = JSON.parse(JSON.stringify(dom.window.SHINKU_YT_DEFAULTS));
			settings["shadow-resume-settings"]["shadow-resume-mode"] = "prompt";
			settings["video-player-settings"]["force-seek-to-saved"] = true;

			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							raceLibVid1: { videoId: "raceLibVid1", time: 300, duration: 1800, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.ok(
				dom.window.document.getElementById("shinku-shadow-resume-toast"),
				"Shadow toast renders before library arrives"
			);

			// Library arrives with active bookmark -> dismisses shadow toast and seeks to library time
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__Library",
						data: {
							raceLibVid1: { id: "raceLibVid1", currentTime: 900, done: false },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(
				dom.window.document.getElementById("shinku-shadow-resume-toast"),
				null,
				"SHINKU__Library with active bookmark must dismiss shadow resume toast"
			);
			assert.strictEqual(currentTime, 900, "applyFastResume must seek to library timestamp");
		} finally {
			dom.window.close();
		}
	}

	// 3. Disabling tools clears cached shadow resume state so re-enabling does not auto-resume cleared entries
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=toggleOff01", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 0;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1800, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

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
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							toggleOff01: { videoId: "toggleOff01", time: 500, duration: 1800, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(currentTime, 500);

			// Toggle OFF -> reset playback to 0 -> toggle ON without re-delivering shadow entry
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__toolsDisabled", data: {} },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			currentTime = 0;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__toolsEnabled", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.strictEqual(currentTime, 0, "Re-enabling tools must not auto-resume stale pre-disable shadow entry");
		} finally {
			dom.window.close();
		}
	}

	// 4. Popup: changing shadow-resume-completed-retention-days updates footer counts immediately & combined onChanged does not drop settings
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
			const onChangedListeners = [];
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuShadowResume: {
					act1: { videoId: "act1", time: 100, duration: 500, updatedAt: now },
					done1: {
						videoId: "done1",
						time: 490,
						duration: 500,
						updatedAt: now,
						completed: true,
						completedAt: now,
					},
				},
			});
			const origAddListener = mock.chrome.storage.onChanged.addListener;
			mock.chrome.storage.onChanged.addListener = (fn) => {
				onChangedListeners.push(fn);
				return origAddListener(fn);
			};
			globalThis.chrome = mock.chrome;

			const defaultsSrc = fs.readFileSync(path.join(ROOT, "yt-tools/yt_defaults.js"), "utf8");
			new Function(defaultsSrc)();

			const { createYouTubeToolsManager } = await import("../../popup/popup_youtube.js");
			const manager = createYouTubeToolsManager({});
			await manager.initialize();

			const countEl = dom.window.document.getElementById("yt-shadow-resume-count");
			const clearCompletedBtn = dom.window.document.getElementById("yt-shadow-resume-clear-completed-btn");
			assert.strictEqual(countEl.textContent, "In-progress: 1 · Completed: 1");
			assert.strictEqual(clearCompletedBtn.disabled, false);

			// Change completed-retention-days input from 3 -> 0
			const completedRetInput = dom.window.document.getElementById("yt-setting-shadow-resume-completed-retention-days");
			assert.ok(completedRetInput, "Completed retention input should exist");
			completedRetInput.value = "0";
			completedRetInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
			await new Promise((r) => setTimeout(r, 20));
			assert.strictEqual(
				countEl.textContent,
				"In-progress: 1 · Completed: 0",
				"Changing completed retention to 0 must immediately update footer count"
			);
			assert.strictEqual(clearCompletedBtn.disabled, true);

			// Combined onChanged with channel rules + settings must not skip settings sync
			const updatedSettings = JSON.parse(JSON.stringify(globalThis.SHINKU_YT_DEFAULTS));
			updatedSettings["shadow-resume-settings"]["shadow-resume-complete-percent"] = 85;
			for (const fn of onChangedListeners) {
				fn(
					{
						shinkuChannelFilterRules: { newValue: {} },
						shinkuExtensionSettings: { newValue: updatedSettings },
					},
					"local"
				);
			}
			const pctInput = dom.window.document.getElementById("yt-setting-shadow-resume-complete-percent");
			assert.strictEqual(pctInput.value, "85", "Combined storage.onChanged must still sync shinkuExtensionSettings");
		} finally {
			globalThis.document = prevDoc;
			globalThis.window = prevWin;
			globalThis.chrome = prevChrome;
			globalThis.SHINKU_YT_DEFAULTS = prevDefaults;
			globalThis.SHINKU_YT_UI_SCHEMA = prevSchema;
			dom.window.close();
		}
	}
}

async function testYtStage2AuditRegressions() {
	// 1. Outro anti-spam: crossing completion threshold emits only ONE complete (or remove when retention=0)
	//    across repeated pause, pagehide, yt-navigate-start, and SHINKU__NEW_YOUTUBE_URL flushes
	for (const completedDays of [3, 0]) {
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=outroSpam01", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 500;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1000, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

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
			settings["shadow-resume-settings"]["shadow-resume-completed-retention-days"] = completedDays;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: {
						type: "SHINKU__shadowResume",
						data: {
							outroSpam01: { videoId: "outroSpam01", time: 500, duration: 1000, updatedAt: Date.now() },
						},
					},
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			posted.length = 0;
			// Cross 95% threshold at 960s, then fire multiple outro events from 960s -> 995s
			currentTime = 960;
			video.dispatchEvent(new dom.window.Event("pause"));
			currentTime = 975;
			video.dispatchEvent(new dom.window.Event("pause"));
			currentTime = 985;
			dom.window.dispatchEvent(new dom.window.Event("pagehide"));
			currentTime = 995;
			dom.window.dispatchEvent(new dom.window.Event("yt-navigate-start"));
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__NEW_YOUTUBE_URL", videoId: "nextVideo02" },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			const shadowSaves = posted.filter((m) => m?.type === "SHINKU__saveShadowResume");
			assert.strictEqual(
				shadowSaves.length,
				1,
				`Expected exactly 1 completion write during outro (completedDays=${completedDays}), got ${shadowSaves.length}`
			);
			if (completedDays > 0) {
				assert.strictEqual(shadowSaves[0].data.completed, true);
			} else {
				assert.strictEqual(shadowSaves[0].data.remove, true);
			}
		} finally {
			dom.window.close();
		}
	}

	// 2. Same-session replay (no reload) + full storage round-trip strips completed & completedAt without double-counting
	{
		const svc = await import("../../background/yt_tools_service.js");
		const prevChrome = globalThis.chrome;
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=replayVid01", runScripts: "outside-only" }
		);
		try {
			const now = Date.now();
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuExtensionSettings: {
					"shadow-resume-settings": {
						"shadow-resume-retention-days": 7,
						"shadow-resume-completed-retention-days": 3,
					},
				},
				shinkuShadowResume: {
					replayVid01: { videoId: "replayVid01", time: 400, duration: 1000, updatedAt: now },
				},
			});
			globalThis.chrome = mock.chrome;
			const ytSender = { tab: { id: 3, url: "https://www.youtube.com/watch?v=replayVid01" } };

			const video = dom.window.document.querySelector("video");
			let currentTime = 400;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 1000, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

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
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__shadowResume", data: { ...mock.localData.shinkuShadowResume } },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			// Finish video -> mark completed in content & service
			posted.length = 0;
			currentTime = 980;
			video.dispatchEvent(new dom.window.Event("pause"));
			const compMsg = posted.find((m) => m?.type === "SHINKU__saveShadowResume" && m.data?.completed === true);
			assert.ok(compMsg, "Video should emit completed: true on finish");
			const compRes = await svc.handleShadowResumeMutation(
				{ op: "complete", videoId: compMsg.data.videoId, time: compMsg.data.time, duration: compMsg.data.duration },
				ytSender
			);
			assert.strictEqual(compRes.activeCount, 0);
			assert.strictEqual(compRes.completedCount, 1);

			// Same-session replay: seek back to 0:00, pause at 10s (stays completed), then advance to 25s (re-activates!)
			posted.length = 0;
			currentTime = 10;
			video.dispatchEvent(new dom.window.Event("pause"));
			assert.strictEqual(
				posted.some((m) => m?.type === "SHINKU__saveShadowResume"),
				false,
				"Same-session replay < 15s must keep video completed"
			);

			currentTime = 25;
			video.dispatchEvent(new dom.window.Event("pause"));
			const saveMsg = posted.find(
				(m) => m?.type === "SHINKU__saveShadowResume" && !m.data?.completed && !m.data?.remove
			);
			assert.ok(saveMsg, "Same-session replay past 15s must emit active save");
			const saveRes = await svc.handleShadowResumeMutation(
				{ op: "save", videoId: saveMsg.data.videoId, time: saveMsg.data.time, duration: saveMsg.data.duration },
				ytSender
			);
			assert.strictEqual(saveRes.activeCount, 1);
			assert.strictEqual(saveRes.completedCount, 0);
			assert.strictEqual(Object.keys(mock.localData.shinkuShadowResume).length, 1);
			assert.strictEqual(mock.localData.shinkuShadowResume.replayVid01.completed, undefined);
			assert.strictEqual(mock.localData.shinkuShadowResume.replayVid01.completedAt, undefined);
		} finally {
			globalThis.chrome = prevChrome;
			dom.window.close();
		}
	}

	// 3. Edge case: complete-remaining-sec >= duration must NOT prematurely complete at 20s; falls back to percent
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=shortRem001", runScripts: "outside-only" }
		);
		try {
			const video = dom.window.document.querySelector("video");
			let currentTime = 0;
			Object.defineProperty(video, "currentTime", {
				get: () => currentTime,
				set: (v) => {
					currentTime = v;
				},
				configurable: true,
			});
			Object.defineProperty(video, "duration", { get: () => 120, configurable: true });
			Object.defineProperty(video, "readyState", { get: () => 4, configurable: true });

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
			settings["shadow-resume-settings"]["shadow-resume-complete-percent"] = 95;
			settings["shadow-resume-settings"]["shadow-resume-complete-remaining-sec"] = 180;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__userSetting", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__shadowResume", data: {} },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);

			// At 20s on a 120s video (remaining=100 <= 180), must save active progress rather than completing immediately
			posted.length = 0;
			currentTime = 20;
			video.dispatchEvent(new dom.window.Event("pause"));
			const activeSave = posted.find(
				(m) => m?.type === "SHINKU__saveShadowResume" && !m.data?.completed && !m.data?.remove
			);
			assert.ok(activeSave, "remainingSec >= duration must not prematurely complete at 20s");

			// Reaching 95% (114s) still completes via completePercent
			posted.length = 0;
			currentTime = 115;
			video.dispatchEvent(new dom.window.Event("pause"));
			const pctComplete = posted.find(
				(m) => m?.type === "SHINKU__saveShadowResume" && m.data?.completed === true
			);
			assert.ok(pctComplete, "Video should still complete when crossing completePercent (95%)");
		} finally {
			dom.window.close();
		}
	}

	// 4. Settings backup/restore round-trip: preserves 3 new Shadow Resume settings, excludes shinkuShadowResume,
	//    and caps merged shinkuChannelFilterRules at 500
	{
		const prevChrome = globalThis.chrome;
		const { storage } = await import("../../background/storage_instance.js");
		const { nativeLink } = await import("../../utils/nativeLink.js");
		const { handleExportSettings, handleImportFromFile } = await import(
			"../../background/handlers/import_export.js"
		);
		const origGet = storage.get.bind(storage);
		const origSet = storage.set.bind(storage);
		const origWithLock = storage.withLock.bind(storage);
		const origCall = nativeLink.call.bind(nativeLink);
		try {
			const now = Date.now();
			const existingRules = {};
			for (let i = 0; i < 300; i++) {
				existingRules[`@exist${i}`] = {
					key: `@exist${i}`,
					handle: `@exist${i}`,
					name: `Exist ${i}`,
					exemptFilters: ["all"],
					source: "manual",
					updatedAt: now,
				};
			}
			const mock = createChromeMock({
				shinkuYtToolsEnabled: true,
				shinkuExtensionSettings: {
					"shadow-resume-settings": {
						"shadow-resume-master": true,
						"shadow-resume-complete-percent": 82,
						"shadow-resume-complete-remaining-sec": 45,
						"shadow-resume-completed-retention-days": 5,
					},
				},
				shinkuShadowResume: {
					activeVid: { videoId: "activeVid", time: 120, duration: 600, updatedAt: now },
					doneVid: {
						videoId: "doneVid",
						time: 590,
						duration: 600,
						updatedAt: now,
						completed: true,
						completedAt: now,
					},
				},
				shinkuChannelFilterRules: existingRules,
			});
			mock.chrome.runtime.getManifest = () => ({ version: "1.0.0" });
			mock.chrome.runtime.sendMessage = (msg, cb) => {
				const res = msg?.action === "show_popup_confirmation" ? { confirmed: true } : { success: true };
				if (typeof cb === "function") cb(res);
				return Promise.resolve(res);
			};
			mock.chrome.contextMenus = {
				removeAll: (cb) => {
					if (typeof cb === "function") cb();
				},
				create: () => {},
			};
			globalThis.chrome = mock.chrome;

			let mockAppData = {
				folders: {},
				folderOrder: [],
				settings: { uiPreferences: { global: {}, domains: {} } },
			};
			storage.get = async () => mockAppData;
			storage.set = async (next) => {
				mockAppData = next;
			};
			storage.withLock = async (fn) => fn();

			let exportedPayload = null;
			nativeLink.call = async (action, payload) => {
				if (action === "export_playlists") {
					exportedPayload = payload.data;
					return { success: true };
				}
				if (action === "import_from_file") {
					return { success: true, data: exportedPayload };
				}
				return { success: true };
			};

			await handleExportSettings({ filename: "test_settings.json" });
			assert.ok(exportedPayload?.youtubeTools, "Export should include youtubeTools");
			assert.strictEqual(
				exportedPayload.youtubeTools.settings["shadow-resume-settings"]["shadow-resume-complete-percent"],
				82
			);
			assert.strictEqual(
				exportedPayload.youtubeTools.settings["shadow-resume-settings"]["shadow-resume-complete-remaining-sec"],
				45
			);
			assert.strictEqual(
				exportedPayload.youtubeTools.settings["shadow-resume-settings"]["shadow-resume-completed-retention-days"],
				5
			);
			assert.strictEqual(
				exportedPayload.youtubeTools.shadowResume,
				undefined,
				"Ephemeral shinkuShadowResume must be excluded from settings backup"
			);

			// Prepare 300 imported rules + clear local shadow-resume settings, then import
			const importedRules = {};
			for (let i = 0; i < 300; i++) {
				importedRules[`@import${i}`] = {
					key: `@import${i}`,
					handle: `@import${i}`,
					name: `Import ${i}`,
					exemptFilters: ["shorts"],
					source: "manual",
					updatedAt: now,
				};
			}
			exportedPayload.youtubeTools.channelFilterRules = importedRules;
			mock.localData.shinkuExtensionSettings = {};

			await handleImportFromFile({ filename: "test_settings.json" });
			const restoredShadowCfg = mock.localData.shinkuExtensionSettings["shadow-resume-settings"];
			assert.strictEqual(restoredShadowCfg["shadow-resume-complete-percent"], 82);
			assert.strictEqual(restoredShadowCfg["shadow-resume-complete-remaining-sec"], 45);
			assert.strictEqual(restoredShadowCfg["shadow-resume-completed-retention-days"], 5);

			const mergedRulesCount = Object.keys(mock.localData.shinkuChannelFilterRules).length;
			assert.strictEqual(mergedRulesCount, 500, "Merged channel filter rules must be capped at MAX_CHANNEL_RULES=500");
			assert.ok(
				mock.localData.shinkuChannelFilterRules["@import0"],
				"Imported channel rules should be prioritized within the 500-entry cap"
			);
		} finally {
			storage.get = origGet;
			storage.set = origSet;
			storage.withLock = origWithLock;
			nativeLink.call = origCall;
			globalThis.chrome = prevChrome;
		}
	}

	// 5. SHINKU__toolsDisabled -> SHINKU__toolsEnabled requests SHINKU__requestShadowResume when cache was cleared
	{
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body>
				<div id="movie_player"><video class="html5-main-video"></video></div>
			</body></html>`,
			{ url: "https://www.youtube.com/watch?v=reEnable001", runScripts: "outside-only" }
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
					data: { type: "SHINKU__toolsDisabled", data: {} },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			posted.length = 0;
			dom.window.dispatchEvent(
				new dom.window.MessageEvent("message", {
					data: { type: "SHINKU__toolsEnabled", data: settings },
					source: dom.window,
					origin: dom.window.location.origin,
				})
			);
			assert.ok(
				posted.some((m) => m?.type === "SHINKU__requestShadowResume"),
				"Re-enabling tools when shadowResumeLoaded is false must request fresh shadow resume data"
			);
		} finally {
			dom.window.close();
		}
	}
}

async function main() {
	await testYtShadowResumeLibrary();
	await testYtStage1FixRegressions();
	await testYtStage2AuditRegressions();
	console.log("test_yt_tools_shadow_resume passed!");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
