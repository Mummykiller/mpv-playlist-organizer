#!/usr/bin/env python3
"""Export Shinku's YouTube Tools into a standalone Chrome extension folder.

Usage:
    python3 yt-tools/export_standalone.py [--out DIR] [--zip]

By default, writes the standalone extension to `yt-tools-standalone/` right next
to `yt-tools/`.
"""

import os
import sys

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

import argparse
import json
import re
import shutil
import zipfile
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
YT_TOOLS_DIR = ROOT_DIR / "yt-tools"
DEFAULT_OUT_DIR = ROOT_DIR / "yt-tools-standalone"

YT_TOOL_FILES = (
	"yt_defaults.js",
	"yt_diag.js",
	"yt_bridge_data.js",
	"yt_bridge_transport.js",
	"yt_bridge.js",
	"yt_core.js",
	"yt_shadow_resume.js",
	"yt_player.js",
	"yt_feed_filter.js",
	"yt_hover_guard.js",
	"yt_thumbnails.js",
	"yt_subscriptions.js",
	"yt_content.js",
)

POPUP_YT_FILES = (
	"popup_youtube.js",
	"diagnostic_log_ui.js",
	"youtube_helpers.js",
	"youtube_library.js",
	"youtube_channels.js",
	"youtube_shadow_resume.js",
	"youtube_settings.js",
)

YT_SERVICE_SUBMODULES = (
	"common.js",
	"action_icon.js",
	"registration.js",
	"library.js",
	"channels.js",
	"shadow_resume.js",
	"diagnostics.js",
)

ICON_FILES = (
	"icon16.png",
	"icon32.png",
	"icon48.png",
	"icon128.png",
)

MANIFEST = {
	"manifest_version": 3,
	"name": "Shinku's YouTube Tools",
	"version": "3.4.4",
	"description": "Standalone YouTube playback enhancements, feed clutter removal, hover-preview guard, and Watch Later library.",
	"permissions": ["storage", "unlimitedStorage", "scripting", "contextMenus"],
	"host_permissions": ["https://www.youtube.com/*", "https://m.youtube.com/*", "https://youtube.com/*"],
	"background": {
		"service_worker": "background.js",
		"type": "module",
	},
	"action": {
		"default_popup": "popup.html",
		"default_title": "Shinku's YouTube Tools",
		"default_icon": {
			"16": "images/icon16.png",
			"32": "images/icon32.png",
			"48": "images/icon48.png",
			"128": "images/icon128.png",
		},
	},
	"icons": {
		"16": "images/icon16.png",
		"32": "images/icon32.png",
		"48": "images/icon48.png",
		"128": "images/icon128.png",
	},
}

STANDALONE_BACKGROUND_JS = """import {
	syncYtToolsRegistration,
	setYtToolsEnabled,
	handleSaveYouTubeLinkToLibrary,
	handleYtLibraryMutation,
	handleShadowResumeMutation,
	handleChannelRuleMutation,
	handleSyncYouTubeSubscriptions,
	handleDiagnosticLogMessage,
	recordDiagnostic,
	YT_LIBRARY_MENU_ID,
} from "./background/yt_tools_service.js";

if (typeof self !== "undefined" && typeof self.addEventListener === "function") {
	self.addEventListener("unhandledrejection", (event) => {
		const r = event?.reason;
		recordDiagnostic({ level: "error", context: "yt_background", area: "unhandledrejection", message: r?.message || String(r || "Unhandled rejection"), stackSnippet: r?.stack || "" }).catch(() => {});
	});
}

let _menuSyncQueue = Promise.resolve();

function syncContextMenu() {
	const next = _menuSyncQueue.then(async () => {
		if (!chrome?.contextMenus) return;
		await new Promise((resolve) =>
			chrome.contextMenus.removeAll(() => {
				void chrome.runtime.lastError;
				resolve();
			})
		);
		const { shinkuYtToolsEnabled } = await chrome.storage.local.get("shinkuYtToolsEnabled");
		if (shinkuYtToolsEnabled) {
			await new Promise((resolve) => {
				chrome.contextMenus.create(
					{
						id: YT_LIBRARY_MENU_ID,
						title: "Save to Shinku YT Library",
						contexts: ["link", "page"],
						documentUrlPatterns: ["https://www.youtube.com/*", "https://m.youtube.com/*", "https://youtube.com/*"],
					},
					() => {
						void chrome.runtime.lastError;
						resolve();
					}
				);
			});
		}
	});
	_menuSyncQueue = next.catch(() => {});
	return next;
}

async function initExtension() {
	const { shinkuYtToolsEnabled } = await chrome.storage.local.get("shinkuYtToolsEnabled");
	if (shinkuYtToolsEnabled === undefined) {
		await chrome.storage.local.set({ shinkuYtToolsEnabled: true });
	}
	await syncYtToolsRegistration();
	await syncContextMenu();
}

chrome.runtime.onInstalled.addListener(() => {
	initExtension().catch((err) => console.error("[YT Tools] onInstalled failed:", err));
});

chrome.runtime.onStartup.addListener(() => {
	initExtension().catch((err) => console.error("[YT Tools] onStartup failed:", err));
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
	if (!chrome?.runtime?.id || sender?.id !== chrome.runtime.id) return false;
	if (!request || typeof request !== "object") return false;

	if (request.action === "get_yt_tools_enabled") {
		chrome.storage.local
			.get("shinkuYtToolsEnabled")
			.then(({ shinkuYtToolsEnabled }) => {
				sendResponse({ success: true, enabled: Boolean(shinkuYtToolsEnabled) });
			})
			.catch((err) => sendResponse({ success: false, error: err?.message || String(err) }));
		return true;
	}

	if (request.action === "set_yt_tools_enabled") {
		if (sender?.tab) {
			sendResponse({ success: false, error: "Forbidden: popup-only operation" });
			return false;
		}
		setYtToolsEnabled(Boolean(request.enabled))
			.then(async (res) => {
				await syncContextMenu();
				sendResponse(res);
			})
			.catch((err) => sendResponse({ success: false, error: err?.message || String(err) }));
		return true;
	}

	if (request.action === "shinku_yt_library_mutate") {
		handleYtLibraryMutation(request, sender)
			.then((res) => sendResponse(res))
			.catch((err) => sendResponse({ success: false, error: err?.message || String(err) }));
		return true;
	}

	if (request.action === "shinku_yt_shadow_resume_mutate") {
		handleShadowResumeMutation(request, sender)
			.then((res) => sendResponse(res))
			.catch((err) => sendResponse({ success: false, error: err?.message || String(err) }));
		return true;
	}

	if (request.action === "shinku_yt_channel_rule_mutate") {
		handleChannelRuleMutation(request, sender)
			.then((res) => sendResponse(res))
			.catch((err) => sendResponse({ success: false, error: err?.message || String(err) }));
		return true;
	}

	if (request.action === "shinku_yt_sync_subscriptions") {
		handleSyncYouTubeSubscriptions(sender)
			.then((res) => sendResponse(res))
			.catch((err) => sendResponse({ success: false, error: err?.message || String(err) }));
		return true;
	}

	if (request.action === "shinku_diag_record" || request.action === "shinku_diag_get" || request.action === "shinku_diag_clear") {
		handleDiagnosticLogMessage(request, sender)
			.then((res) => sendResponse(res))
			.catch((err) => sendResponse({ success: false, error: err?.message || String(err) }));
		return true;
	}

	return false;
});

if (chrome.contextMenus?.onClicked) {
	chrome.contextMenus.onClicked.addListener((info, tab) => {
		if (info.menuItemId !== YT_LIBRARY_MENU_ID) return;
		const targetUrl = info.linkUrl || info.pageUrl || tab?.url;
		if (!targetUrl) return;
		try {
			const parsed = new URL(targetUrl);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
		} catch (_err) {
			return;
		}
		handleSaveYouTubeLinkToLibrary(targetUrl, tab).catch((err) =>
			console.error("[YT Tools] Context menu save failed:", err)
		);
	});
}
"""

STANDALONE_POPUP_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>Shinku's YouTube Tools</title>
	<link rel="stylesheet" href="popup.css">
</head>
<body>
	<div id="youtube-tools-view">
		<div class="yt-tools-header">
			<div class="yt-tools-header-top">
				<label class="yt-master-toggle-label" for="yt-tools-master-enable">
					<span class="yt-toggle-switch">
						<input type="checkbox" id="yt-tools-master-enable">
						<span class="yt-toggle-slider"></span>
					</span>
					<span>Enable YouTube Tools</span>
				</label>
				<button type="button" id="yt-peek-hidden-btn" class="yt-peek-hidden-btn" aria-pressed="false" title="Temporarily reveal filtered YouTube cards with their matched filter reasons">Peek Hidden</button>
			</div>
			<div class="yt-subview-tabs" role="tablist" aria-label="YouTube Tools Views">
				<button type="button" id="yt-subview-tab-library" class="yt-subview-btn active" data-yt-subview="library" role="tab" aria-selected="true" aria-controls="yt-tools-library-panel">Library</button>
				<button type="button" id="yt-subview-tab-channels" class="yt-subview-btn" data-yt-subview="channels" role="tab" aria-selected="false" aria-controls="yt-tools-channels-panel">Channels</button>
				<button type="button" id="yt-subview-tab-settings" class="yt-subview-btn" data-yt-subview="settings" role="tab" aria-selected="false" aria-controls="yt-tools-settings-panel">Settings</button>
			</div>
		</div>

		<div id="yt-tools-disabled-notice" style="display: none;">
			YouTube Tools is currently disabled. Toggle the switch above to enable playback enhancements and feed filtering on YouTube.
		</div>

		<div id="yt-tools-library-panel" class="yt-tools-panel" role="tabpanel" aria-labelledby="yt-subview-tab-library">
			<div id="yt-library-list" class="yt-library-list"></div>
			<div id="yt-library-empty" class="yt-library-empty" style="display: none;">
				No saved YouTube videos yet.<br>
				Click the <strong>+</strong> button on a YouTube video or right-click a video link and choose <strong>Save to Shinku YT Library</strong>.
			</div>
			<div id="yt-library-done-folder" class="yt-done-folder" style="display: none;"></div>
		</div>

		<div id="yt-tools-channels-panel" class="yt-tools-panel" role="tabpanel" aria-labelledby="yt-subview-tab-channels" style="display: none;">
			<div class="yt-channels-toolbar">
				<button type="button" id="yt-sync-subs-btn" class="yt-channels-sync-btn">Sync Subscriptions</button>
				<span id="yt-sync-subs-meta" class="yt-channels-sync-meta">Not synced yet</span>
			</div>
			<div class="yt-channels-manual-row">
				<input type="text" id="yt-channel-manual-input" class="yt-channels-input" placeholder="Add @handle or channel name...">
				<button type="button" id="yt-channel-manual-add-btn" class="yt-channels-add-btn">Add</button>
			</div>
			<div class="yt-channels-filter-bar">
				<input type="text" id="yt-channel-search-input" class="yt-channels-input" placeholder="Search channels...">
				<div class="yt-channels-filter-pills" role="group" aria-label="Filter channel list">
					<button type="button" class="yt-channel-filter-pill active" data-channel-filter="all">All</button>
					<button type="button" class="yt-channel-filter-pill" data-channel-filter="protected">Protected</button>
					<button type="button" class="yt-channel-filter-pill" data-channel-filter="subscribed">Subscribed</button>
				</div>
			</div>
			<div id="yt-channels-list" class="yt-channels-list"></div>
			<div id="yt-channels-empty" class="yt-library-empty" style="display: none;">
				No channels yet. Click <strong>Sync Subscriptions</strong> with a YouTube tab open, or add a <code>@handle</code> / channel name above to filter-proof specific YouTubers.
			</div>
		</div>

		<div id="yt-tools-settings-panel" class="yt-tools-panel" role="tabpanel" aria-labelledby="yt-subview-tab-settings" style="display: none;">
			<div id="yt-frame-removal-settings" class="yt-settings-group"></div>
			<div id="yt-distraction-settings" class="yt-settings-group"></div>
			<div id="yt-video-player-settings" class="yt-settings-group"></div>
			<div id="yt-thumbnail-title-settings" class="yt-settings-group"></div>
			<div id="yt-playlist-manager-settings" class="yt-settings-group"></div>
			<div id="yt-shadow-resume-settings" class="yt-settings-group"></div>
		</div>
	</div>

	<div id="yt-status-bar" class="yt-status-bar" aria-live="polite"></div>

	<script src="yt-tools/yt_defaults.js"></script>
	<script type="module" src="popup.js"></script>
</body>
</html>
"""

STANDALONE_POPUP_JS = """import { createYouTubeToolsManager } from "./popup/popup_youtube.js";

const statusBar = document.getElementById("yt-status-bar");
let statusTimer = null;

function showStatus(text, isError = false) {
	if (!statusBar) return;
	statusBar.textContent = String(text || "");
	statusBar.classList.toggle("is-error", Boolean(isError));
	statusBar.classList.toggle("visible", Boolean(text));
	if (statusTimer !== null) {
		clearTimeout(statusTimer);
	}
	if (text) {
		statusTimer = setTimeout(() => {
			statusBar.classList.remove("visible");
			statusTimer = null;
		}, 3000);
	}
}

document.addEventListener("DOMContentLoaded", () => {
	window.addEventListener("error", (ev) => {
		const err = ev?.error;
		chrome.runtime.sendMessage({ action: "shinku_diag_record", entry: { level: "error", context: "yt_popup", area: "uncaught", message: err?.message || ev?.message || "Uncaught error", stackSnippet: err?.stack || "", urlPath: "ext:/popup.html" } }).catch(() => {});
	});
	window.addEventListener("unhandledrejection", (ev) => {
		const r = ev?.reason;
		chrome.runtime.sendMessage({ action: "shinku_diag_record", entry: { level: "error", context: "yt_popup", area: "unhandledrejection", message: r?.message || String(r || "Unhandled rejection"), stackSnippet: r?.stack || "", urlPath: "ext:/popup.html" } }).catch(() => {});
	});
	const manager = createYouTubeToolsManager({ showStatus });
	manager.initialize().catch((err) => {
		console.error("[Shinku YT Tools] Popup initialization failed:", err);
	});
});
"""

STANDALONE_CSS_BASE = """:root {
	--accent-positive: var(--accent-success);
	--surface-color: var(--bg-secondary);
	--surface-hover-color: var(--bg-tertiary);
	--border-color: var(--border-primary);
	--bg-color: var(--bg-primary);
	--text-error: var(--accent-danger);
}

* {
	box-sizing: border-box;
}

body {
	margin: 0;
	padding: 12px;
	width: 420px;
	max-height: 580px;
	overflow-y: auto;
	background-color: var(--bg-primary);
	color: var(--text-primary);
	font-family: var(--font-sans);
	font-size: 13px;
}

input[type="number"],
input[type="text"],
select {
	background-color: var(--bg-primary);
	color: var(--text-primary);
	border: 1px solid var(--border-primary);
	border-radius: var(--radius);
	outline: none;
	font-family: var(--font-sans);
}

input[type="number"]:focus,
input[type="text"]:focus,
select:focus {
	border-color: var(--accent-primary);
}

#youtube-tools-view {
	display: flex;
	flex-direction: column;
	gap: 10px;
}

.yt-status-bar {
	display: none;
	margin-top: 8px;
	padding: 6px 10px;
	border-radius: var(--radius);
	background-color: rgba(87, 242, 135, 0.12);
	border: 1px solid rgba(87, 242, 135, 0.35);
	color: var(--accent-success);
	font-size: 12px;
}

.yt-status-bar.visible {
	display: block;
}

.yt-status-bar.is-error {
	background-color: rgba(237, 66, 69, 0.14);
	border-color: rgba(237, 66, 69, 0.4);
	color: var(--accent-danger);
}
"""


YT_CSS_BEGIN = "/* BEGIN SHINKU YT TOOLS */"
YT_CSS_END = "/* END SHINKU YT TOOLS */"


def _extract_root_block(css_text: str) -> str:
	"""Extract the first top-level `:root { ... }` block using a comment/string-aware brace scanner."""
	n = len(css_text)
	pos = 0
	root_re = re.compile(r":root\s*\{")
	while pos < n:
		comment_idx = css_text.find("/*", pos)
		root_match = root_re.search(css_text, pos)
		if not root_match:
			return ""
		if comment_idx != -1 and comment_idx < root_match.start():
			end_comment = css_text.find("*/", comment_idx + 2)
			if end_comment == -1:
				return ""
			pos = end_comment + 2
			continue

		start = root_match.start()
		cursor = root_match.end()
		depth = 1
		while cursor < n:
			ch = css_text[cursor]
			if ch == "/" and cursor + 1 < n and css_text[cursor + 1] == "*":
				end_comment = css_text.find("*/", cursor + 2)
				if end_comment == -1:
					return ""
				cursor = end_comment + 2
				continue
			if ch in ('"', "'"):
				quote = ch
				cursor += 1
				while cursor < n:
					if css_text[cursor] == "\\":
						cursor += 2
						continue
					if css_text[cursor] == quote:
						cursor += 1
						break
					cursor += 1
				continue
			if ch == "{":
				depth += 1
			elif ch == "}":
				depth -= 1
				if depth == 0:
					return css_text[start : cursor + 1]
			cursor += 1
		return ""
	return ""


def build_standalone_css(popup_css_text: str) -> str:
	"""Extract :root variables and YouTube Tools styles from popup.css."""
	root_block = _extract_root_block(popup_css_text)

	begin_idx = popup_css_text.find(YT_CSS_BEGIN)
	end_idx = popup_css_text.find(YT_CSS_END, begin_idx) if begin_idx != -1 else -1
	if begin_idx != -1 and end_idx != -1:
		yt_block = popup_css_text[begin_idx : end_idx + len(YT_CSS_END)]
	else:
		yt_marker = "/* ========================================================================\n   Shinku's YouTube Tools"
		yt_idx = popup_css_text.find(yt_marker)
		if yt_idx == -1:
			yt_idx = popup_css_text.find(".yt-tools-header")
		yt_block = popup_css_text[yt_idx:] if yt_idx != -1 else ""

	return f"{root_block}\n\n{STANDALONE_CSS_BASE}\n{yt_block}".strip() + "\n"


def adapt_service_for_standalone(service_src: str) -> str:
	"""Adapt background/yt_tools_service.js for the standalone extension."""
	adapted = re.sub(
		r'^import\s*\{\s*logger\s*\}\s*from\s*["\']\.\./utils/SystemLogger\.module\.js["\'];?[ \t]*$',
		"const logger = console;",
		service_src,
		count=1,
		flags=re.MULTILINE,
	)
	adapted = re.sub(
		r"^const\s+IS_STANDALONE_BUILD\s*=\s*false;?[ \t]*$",
		"const IS_STANDALONE_BUILD = true;",
		adapted,
		count=1,
		flags=re.MULTILINE,
	)
	adapted = re.sub(
		r"(const\s+YT_ACTION_ICONS\s*=\s*\{[^}]*\})",
		lambda m: m.group(1).replace('"yt-tools/icons/icon', '"images/icon'),
		adapted,
		count=1,
		flags=re.DOTALL,
	)
	adapted = adapted.replace(
		'title: isDominant ? "Shinku\'s YouTube Tools" : "MPV Playlist Organizer",',
		'title: "Shinku\'s YouTube Tools",',
	)
	return adapted


def _validate_out_dir(out_dir: Path, force: bool = False) -> None:
	"""Refuse unsafe output directories or non-empty dirs lacking manifest.json unless forced."""
	resolved = out_dir.resolve()
	root_resolved = ROOT_DIR.resolve()
	default_out_resolved = DEFAULT_OUT_DIR.resolve()
	home_resolved = Path.home().resolve()
	fs_root = Path(resolved.anchor)
	is_inside_root = root_resolved in resolved.parents

	if (
		resolved == root_resolved
		or resolved in root_resolved.parents
		or (is_inside_root and resolved != default_out_resolved)
		or resolved == home_resolved
		or resolved == fs_root
	):
		raise ValueError(f"Refusing unsafe output directory: {resolved}")

	if resolved.exists():
		if not resolved.is_dir():
			raise ValueError(f"Output path exists and is not a directory: {resolved}")
		if any(resolved.iterdir()) and not (resolved / "manifest.json").is_file() and not force:
			raise ValueError(
				f"Refusing to overwrite non-empty directory without manifest.json: {resolved} "
				"(pass --force to override)"
			)


def export_standalone(out_dir: Path, make_zip: bool = False, force: bool = False) -> Path:
	"""Build a complete standalone YouTube Tools Chrome extension at `out_dir`."""
	out_dir = out_dir.resolve()
	_validate_out_dir(out_dir, force=force)
	if out_dir.exists():
		shutil.rmtree(out_dir)

	(out_dir / "yt-tools").mkdir(parents=True, exist_ok=True)
	(out_dir / "background" / "yt_tools").mkdir(parents=True, exist_ok=True)
	(out_dir / "popup").mkdir(parents=True, exist_ok=True)
	(out_dir / "images").mkdir(parents=True, exist_ok=True)

	# 1. Copy yt-tools runtime scripts
	for filename in YT_TOOL_FILES:
		shutil.copy2(YT_TOOLS_DIR / filename, out_dir / "yt-tools" / filename)

	# 2. Copy popup controller and sub-modules
	for filename in POPUP_YT_FILES:
		shutil.copy2(ROOT_DIR / "popup" / filename, out_dir / "popup" / filename)

	# 3. Copy background/yt_tools/*.js submodules and adapt background/yt_tools_service.js
	for filename in YT_SERVICE_SUBMODULES:
		shutil.copy2(
			ROOT_DIR / "background" / "yt_tools" / filename,
			out_dir / "background" / "yt_tools" / filename,
		)
	service_src = (ROOT_DIR / "background" / "yt_tools_service.js").read_text(encoding="utf-8")
	(out_dir / "background" / "yt_tools_service.js").write_text(
		adapt_service_for_standalone(service_src),
		encoding="utf-8",
	)

	# 4. Copy dedicated YT Tools icons (falling back to main images/ only if missing)
	for icon in ICON_FILES:
		src_icon = YT_TOOLS_DIR / "icons" / icon
		if not src_icon.exists():
			src_icon = ROOT_DIR / "images" / icon
		if src_icon.exists():
			shutil.copy2(src_icon, out_dir / "images" / icon)

	# 5. Write standalone manifest, background, popup HTML/JS/CSS
	(out_dir / "manifest.json").write_text(json.dumps(MANIFEST, indent=2) + "\n", encoding="utf-8")
	(out_dir / "background.js").write_text(STANDALONE_BACKGROUND_JS, encoding="utf-8")
	(out_dir / "popup.html").write_text(STANDALONE_POPUP_HTML, encoding="utf-8")
	(out_dir / "popup.js").write_text(STANDALONE_POPUP_JS, encoding="utf-8")

	popup_css_text = (ROOT_DIR / "popup.css").read_text(encoding="utf-8")
	(out_dir / "popup.css").write_text(build_standalone_css(popup_css_text), encoding="utf-8")

	if make_zip:
		zip_path = out_dir.parent / f"{out_dir.name}.zip"
		with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
			for file_path in sorted(out_dir.rglob("*")):
				if file_path.is_file():
					zf.write(file_path, file_path.relative_to(out_dir.parent))
		return zip_path

	return out_dir


def main() -> None:
	parser = argparse.ArgumentParser(description="Export Shinku's YouTube Tools as a standalone Chrome extension.")
	parser.add_argument("--out", type=Path, default=DEFAULT_OUT_DIR, help="Output folder path")
	parser.add_argument("--zip", action="store_true", help="Also create a .zip archive next to the output folder")
	parser.add_argument(
		"--force",
		action="store_true",
		help="Allow overwriting an existing non-empty directory lacking manifest.json",
	)
	args = parser.parse_args()

	out_dir = args.out.resolve()
	result_path = export_standalone(out_dir, make_zip=args.zip, force=args.force)
	print(f"Exported standalone YouTube Tools extension to: {out_dir}")
	if args.zip:
		print(f"Created zip archive: {result_path}")


if __name__ == "__main__":
	main()
