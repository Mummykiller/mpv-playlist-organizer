"""Read-only MCP helper for inspecting the aggregated browser diagnostics snapshot."""

import json
import os
import sys
from typing import Any

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

import tools_impl

BROWSER_DIAGNOSTICS_FILENAME = "browser_diagnostics.json"
MAX_LIMIT = 150


def inspect_browser_diagnostics(
    lines: int = 50,
    grep: str | None = None,
    level: str | None = None,
    context: str | None = None,
    area: str | None = None,
    data_dir: str | None = None,
) -> dict[str, Any]:
    """Reads and filters `<DATA_DIR>/browser_diagnostics.json` without creating dirs or mutating state."""
    resolved_dir = data_dir or tools_impl._resolve_data_dir()
    snapshot_path = os.path.join(resolved_dir, BROWSER_DIAGNOSTICS_FILENAME)
    limit = max(1, min(MAX_LIMIT, int(lines or 50)))

    if not os.path.isfile(snapshot_path):
        return {
            "ok": True,
            "target": "browser_diagnostics",
            "snapshot_exists": False,
            "path": "<DATA_DIR>/browser_diagnostics.json",
            "counts": {"errors": 0, "warnings": 0, "unique": 0, "totalOccurrences": 0},
            "entries": [],
            "note": (
                "No browser diagnostics snapshot found yet. Trigger a browser session with "
                "native host connected or export JSON from the popup Diagnostics card."
            ),
        }

    try:
        with open(snapshot_path, "r", encoding="utf-8", errors="replace") as fh:
            raw = json.load(fh)
    except (OSError, json.JSONDecodeError) as exc:
        return {
            "ok": False,
            "target": "browser_diagnostics",
            "snapshot_exists": True,
            "error": tools_impl._mask_text(f"Failed to read snapshot: {exc}", data_dir=resolved_dir),
        }

    if not isinstance(raw, dict):
        return {
            "ok": False,
            "target": "browser_diagnostics",
            "snapshot_exists": True,
            "error": "Browser diagnostics snapshot is not a JSON object",
        }

    raw_entries = raw.get("entries")
    entries: list[dict[str, Any]] = [e for e in raw_entries if isinstance(e, dict)] if isinstance(raw_entries, list) else []

    level_filter = str(level).strip().lower() if level else None
    if level_filter == "warning":
        level_filter = "warn"
    context_filter = str(context).strip().lower() if context else None
    area_filter = str(area).strip().lower() if area else None
    grep_filter = str(grep).strip().lower() if grep else None

    filtered: list[dict[str, Any]] = []
    for entry in entries:
        e_level = str(entry.get("level", "")).lower()
        e_ctx = str(entry.get("context", "")).lower()
        e_area = str(entry.get("area", "")).lower()
        e_msg = str(entry.get("message", "")).lower()
        e_stack = str(entry.get("stackSnippet") or entry.get("stack_snippet") or "").lower()

        if level_filter and e_level != level_filter:
            continue
        if context_filter and context_filter not in e_ctx:
            continue
        if area_filter and area_filter not in e_area:
            continue
        if grep_filter and grep_filter not in f"{e_ctx} {e_area} {e_msg} {e_stack}":
            continue

        filtered.append(tools_impl._redact_obj(entry, data_dir=resolved_dir))

    truncated = len(filtered) > limit
    returned = filtered[:limit]

    err_count = sum(1 for e in entries if str(e.get("level", "")).lower() == "error")
    warn_count = len(entries) - err_count
    total_occ = sum(int(e.get("count", 1) or 1) for e in entries)

    return {
        "ok": True,
        "target": "browser_diagnostics",
        "snapshot_exists": True,
        "path": "<DATA_DIR>/browser_diagnostics.json",
        "exportedAt": raw.get("exportedAt") or raw.get("exported_at"),
        "counts": {
            "errors": err_count,
            "warnings": warn_count,
            "unique": len(entries),
            "totalOccurrences": total_occ,
        },
        "matched": len(filtered),
        "truncated": truncated,
        "entries": returned,
    }
