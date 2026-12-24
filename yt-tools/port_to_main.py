#!/usr/bin/env python3
"""Port a standalone Shinku's YouTube Tools extension back into the main MPV Playlist Organizer extension.

Usage:
    python3 yt-tools/port_to_main.py [--source DIR] [--dry-run]

By default, ports from `yt-tools-standalone/` into the repository root.
"""

from __future__ import annotations

import os
import sys

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

import argparse
import re
import shutil
import textwrap
from collections.abc import Iterator
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_SOURCE_DIR = ROOT_DIR / "yt-tools-standalone"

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

REQUIRED_FILES = (
	*(f"yt-tools/{name}" for name in YT_TOOL_FILES),
	*(f"popup/{name}" for name in POPUP_YT_FILES),
	*(f"background/yt_tools/{name}" for name in YT_SERVICE_SUBMODULES),
	"background/yt_tools_service.js",
)


def validate_source_dir(source_dir: Path) -> None:
	"""Ensure `source_dir` contains all required standalone YouTube Tools files."""
	if not source_dir.is_dir():
		raise FileNotFoundError(f"Standalone source directory not found: {source_dir}")
	missing = [rel for rel in REQUIRED_FILES if not (source_dir / rel).is_file()]
	if missing:
		raise FileNotFoundError(
			f"Standalone source directory {source_dir} is missing required file(s): {', '.join(missing)}"
		)


YT_CSS_BEGIN = "/* BEGIN SHINKU YT TOOLS */"
YT_CSS_END = "/* END SHINKU YT TOOLS */"


def adapt_service_for_main(service_src: str) -> str:
	"""Restore main-extension imports, icon paths, and title in background/yt_tools_service.js."""
	target_import = 'import { logger } from "../utils/SystemLogger.module.js";'
	adapted = service_src
	if target_import not in adapted:
		adapted = re.sub(
			r"^const\s+logger\s*=\s*console;?[ \t]*$",
			target_import,
			adapted,
			count=1,
			flags=re.MULTILINE,
		)
	adapted = re.sub(
		r"^const\s+IS_STANDALONE_BUILD\s*=\s*true;?[ \t]*$",
		"const IS_STANDALONE_BUILD = false;",
		adapted,
		count=1,
		flags=re.MULTILINE,
	)
	adapted = re.sub(
		r"(const\s+YT_ACTION_ICONS\s*=\s*\{[^}]*\})",
		lambda m: m.group(1).replace('"images/icon', '"yt-tools/icons/icon'),
		adapted,
		count=1,
		flags=re.DOTALL,
	)
	adapted = adapted.replace(
		'title: "Shinku\'s YouTube Tools",',
		'title: isDominant ? "Shinku\'s YouTube Tools" : "MPV Playlist Organizer",',
	)
	return adapted


def _iter_html_tags(html: str, start: int = 0) -> Iterator[tuple[bool, str, int, int, str]]:
	"""Yield (is_close, tag_name, tag_start, tag_end, tag_text) skipping comments and quoted attributes."""
	n = len(html)
	pos = start
	while pos < n:
		lt = html.find("<", pos)
		if lt == -1:
			break
		if html.startswith("<!--", lt):
			end_comment = html.find("-->", lt + 4)
			if end_comment == -1:
				break
			pos = end_comment + 3
			continue
		if html.startswith("<!", lt) or html.startswith("<?", lt):
			gt = html.find(">", lt + 2)
			if gt == -1:
				break
			pos = gt + 1
			continue

		cursor = lt + 1
		is_close = False
		if cursor < n and html[cursor] == "/":
			is_close = True
			cursor += 1
		name_start = cursor
		while cursor < n and (html[cursor].isalnum() or html[cursor] in "-_"):
			cursor += 1
		if cursor == name_start:
			pos = lt + 1
			continue
		tag_name = html[name_start:cursor].lower()

		quote: str | None = None
		gt = -1
		while cursor < n:
			ch = html[cursor]
			if quote is not None:
				if ch == quote:
					quote = None
			elif ch in ('"', "'"):
				quote = ch
			elif ch == ">":
				gt = cursor
				break
			cursor += 1
		if gt == -1:
			break
		tag_end = gt + 1
		yield (is_close, tag_name, lt, tag_end, html[lt:tag_end])
		pos = tag_end


def _find_settings_panel_span(html: str) -> tuple[int, int] | None:
	"""Return (inner_start, inner_end) offsets for `#yt-tools-settings-panel` using balanced div matching."""
	id_re = re.compile(r"""\bid\s*=\s*(?:"yt-tools-settings-panel"|'yt-tools-settings-panel')""", re.IGNORECASE)
	tags = _iter_html_tags(html)
	inner_start: int | None = None
	for is_close, tag_name, _tag_start, tag_end, tag_text in tags:
		if not is_close and tag_name == "div" and id_re.search(tag_text):
			inner_start = tag_end
			break
	if inner_start is None:
		return None

	depth = 1
	for is_close, tag_name, tag_start, _tag_end, _tag_text in tags:
		if tag_name != "div":
			continue
		if is_close:
			depth -= 1
			if depth == 0:
				return (inner_start, tag_start)
		else:
			depth += 1
	return None


def sync_settings_panel_html(src_html: str, dst_html: str) -> str:
	"""Sync the inner category containers of `#yt-tools-settings-panel` into main `popup.html`."""
	src_span = _find_settings_panel_span(src_html)
	dst_span = _find_settings_panel_span(dst_html)
	if not src_span or not dst_span:
		return dst_html

	closing_line_start = dst_html.rfind("\n", 0, dst_span[1]) + 1
	closing_indent = dst_html[closing_line_start : dst_span[1]]
	if closing_indent.strip():
		closing_indent = ""

	dst_inner = dst_html[dst_span[0] : dst_span[1]]
	inner_indent: str | None = None
	for line in dst_inner.splitlines():
		if line.strip():
			inner_indent = line[: len(line) - len(line.lstrip())]
			break
	if inner_indent is None:
		inner_indent = closing_indent + ("\t" if "\t" in closing_indent else "    ")

	src_lines = src_html[src_span[0] : src_span[1]].splitlines()
	while src_lines and not src_lines[0].strip():
		src_lines.pop(0)
	while src_lines and not src_lines[-1].strip():
		src_lines.pop()

	if not src_lines:
		formatted_inner = f"\n{closing_indent}"
	else:
		dedented = textwrap.dedent("\n".join(src_lines)).splitlines()
		reindented = [f"{inner_indent}{line}" if line.strip() else "" for line in dedented]
		formatted_inner = "\n" + "\n".join(reindented) + f"\n{closing_indent}"
	return dst_html[: dst_span[0]] + formatted_inner + dst_html[dst_span[1] :]


def extract_yt_css_section(css_text: str) -> str:
	"""Locate the YouTube Tools CSS section using explicit delimiters or legacy markers."""
	begin_idx = css_text.find(YT_CSS_BEGIN)
	end_idx = css_text.find(YT_CSS_END, begin_idx) if begin_idx != -1 else -1
	if begin_idx != -1 and end_idx != -1:
		return css_text[begin_idx : end_idx + len(YT_CSS_END)]
	marker = "/* ========================================================================\n   Shinku's YouTube Tools"
	idx = css_text.find(marker)
	if idx == -1:
		idx = css_text.find(".yt-tools-header")
	return css_text[idx:] if idx != -1 else ""


def sync_popup_css(src_css: str, dst_css: str) -> str:
	"""Sync the YouTube Tools CSS section from standalone `popup.css` into main `popup.css`."""
	src_section = extract_yt_css_section(src_css)
	if not src_section:
		return dst_css

	dst_begin = dst_css.find(YT_CSS_BEGIN)
	dst_end = dst_css.find(YT_CSS_END, dst_begin) if dst_begin != -1 else -1
	if dst_begin == -1 or dst_end == -1:
		raise ValueError(
			f"Destination popup.css is missing required markers {YT_CSS_BEGIN!r} / {YT_CSS_END!r}; "
			"refusing to replace YouTube Tools CSS section."
		)
	replacement = src_section.strip()
	if not replacement.startswith(YT_CSS_BEGIN):
		replacement = f"{YT_CSS_BEGIN}\n{replacement}"
	if not replacement.endswith(YT_CSS_END):
		replacement = f"{replacement}\n{YT_CSS_END}"
	return dst_css[:dst_begin] + replacement + dst_css[dst_end + len(YT_CSS_END) :]


def port_to_main(source_dir: Path, root_dir: Path = ROOT_DIR, dry_run: bool = False) -> list[str]:
	"""Port standalone YouTube Tools files from `source_dir` into `root_dir`.

	Returns a list of repo-relative paths that were updated (or would be updated in dry-run mode).
	"""
	validate_source_dir(source_dir)
	actions: list[str] = []

	def record_copy_bytes(src_path: Path, dst_path: Path) -> None:
		rel = str(dst_path.relative_to(root_dir))
		src_bytes = src_path.read_bytes()
		if dst_path.exists() and dst_path.read_bytes() == src_bytes:
			return
		actions.append(rel)
		if not dry_run:
			dst_path.parent.mkdir(parents=True, exist_ok=True)
			shutil.copy2(src_path, dst_path)

	def record_write_text(dst_path: Path, content: str) -> None:
		rel = str(dst_path.relative_to(root_dir))
		if dst_path.exists() and dst_path.read_text(encoding="utf-8") == content:
			return
		actions.append(rel)
		if not dry_run:
			dst_path.parent.mkdir(parents=True, exist_ok=True)
			dst_path.write_text(content, encoding="utf-8")

	# 1. Port yt-tools/*.js
	for filename in YT_TOOL_FILES:
		record_copy_bytes(source_dir / "yt-tools" / filename, root_dir / "yt-tools" / filename)

	# 2. Port icons (prefer images/icon*.png, fallback to icons/icon*.png)
	for icon in ICON_FILES:
		src_icon = source_dir / "images" / icon
		if not src_icon.is_file():
			src_icon = source_dir / "icons" / icon
		if src_icon.is_file():
			record_copy_bytes(src_icon, root_dir / "yt-tools" / "icons" / icon)

	# 3. Port popup/popup_youtube.js and popup/youtube_*.js
	for filename in POPUP_YT_FILES:
		record_copy_bytes(source_dir / "popup" / filename, root_dir / "popup" / filename)

	# 4. Port background/yt_tools/*.js submodules & adapt background/yt_tools_service.js
	for filename in YT_SERVICE_SUBMODULES:
		record_copy_bytes(
			source_dir / "background" / "yt_tools" / filename,
			root_dir / "background" / "yt_tools" / filename,
		)
	service_src = (source_dir / "background" / "yt_tools_service.js").read_text(encoding="utf-8")
	record_write_text(
		root_dir / "background" / "yt_tools_service.js",
		adapt_service_for_main(service_src),
	)

	# 5. Sync #yt-tools-settings-panel containers in popup.html
	src_html_path = source_dir / "popup.html"
	dst_html_path = root_dir / "popup.html"
	if src_html_path.is_file() and dst_html_path.is_file():
		updated_html = sync_settings_panel_html(
			src_html_path.read_text(encoding="utf-8"),
			dst_html_path.read_text(encoding="utf-8"),
		)
		record_write_text(dst_html_path, updated_html)

	# 6. Sync YouTube Tools CSS section in popup.css
	src_css_path = source_dir / "popup.css"
	dst_css_path = root_dir / "popup.css"
	if src_css_path.is_file() and dst_css_path.is_file():
		updated_css = sync_popup_css(
			src_css_path.read_text(encoding="utf-8"),
			dst_css_path.read_text(encoding="utf-8"),
		)
		record_write_text(dst_css_path, updated_css)

	return actions


def main() -> None:
	parser = argparse.ArgumentParser(
		description="Port standalone Shinku's YouTube Tools into the main MPV Playlist Organizer extension."
	)
	parser.add_argument(
		"--source",
		type=Path,
		default=DEFAULT_SOURCE_DIR,
		help="Path to the standalone YouTube Tools directory",
	)
	parser.add_argument(
		"--dry-run",
		action="store_true",
		help="Show which files would be updated without writing changes",
	)
	args = parser.parse_args()

	source_dir = args.source.resolve()
	actions = port_to_main(source_dir, root_dir=ROOT_DIR, dry_run=args.dry_run)
	mode = "Would update" if args.dry_run else "Updated"
	if actions:
		print(f"{mode} {len(actions)} file(s) from {source_dir}:")
		for rel in actions:
			print(f"  - {rel}")
	else:
		print(f"Main extension is already in sync with {source_dir}.")


if __name__ == "__main__":
	main()
