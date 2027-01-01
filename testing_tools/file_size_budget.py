#!/usr/bin/env python3
"""File-size budget guardrail with 3-tier thresholds and ratchet allowlist."""

import json
import os
import subprocess
import sys
from typing import Any

os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
sys.dont_write_bytecode = True

TESTING_TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(TESTING_TOOLS_DIR)
DEFAULT_ALLOWLIST_PATH = os.path.join(TESTING_TOOLS_DIR, "file_size_allowlist.json")

SCANNED_EXTENSIONS = (".js", ".py", ".css", ".html")

SKIP_DIRS = {
    ".git",
    "node_modules",
    ".venv",
    "__pycache__",
    ".ruff_cache",
    "mpv-playlist-organizer-release",
    "yt-tools-legacy",
    "yt-tools-standalone",
    "data",
    "flags",
}

# Tracked generated outputs whose hand-written sources are already checked.
GENERATED_FILES = {
    "testing_tools/scripts/bridge_contract.js",
    "utils/SystemLogger.js",
    "utils/anilist_renderer.js",
    "utils/commUtils.js",
    "utils/security.js",
    "utils/nativeConnection.js",
    "utils/MpvInterface.js",
    "utils/domUtils.js",
}

DEFAULT_TIGHT_THRESHOLD = 15

# 3-tier line-count scale: (tier_name, warn_threshold, fail_threshold)
TIER_PRODUCTION = ("production", 400, 700)
TIER_TEST_SCRIPT = ("test_script", 600, 1000)
TIER_MARKUP_STYLE = ("css_html", 500, 1000)


def classify_tier(rel_path: str) -> tuple[str, int, int]:
    """Returns (tier_name, warn_limit, fail_limit) for a repo-relative path."""
    norm = rel_path.replace("\\", "/")
    if norm.endswith((".css", ".html")):
        return TIER_MARKUP_STYLE
    if norm.startswith("testing_tools/scripts/"):
        return TIER_TEST_SCRIPT
    return TIER_PRODUCTION


def _is_excluded_path(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    if norm in GENERATED_FILES:
        return True
    parts = norm.split("/")
    return any(part in SKIP_DIRS for part in parts[:-1])


def discover_candidate_files(root_dir: str, use_git: bool = True) -> list[str]:
    """Discovers tracked + non-gitignored .js/.py/.css/.html files relative to root_dir."""
    rel_paths: list[str] = []
    used_git = False

    if use_git and os.path.exists(os.path.join(root_dir, ".git")):
        try:
            proc = subprocess.run(
                ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
                cwd=root_dir,
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            if proc.returncode == 0:
                used_git = True
                for line in proc.stdout.splitlines():
                    rel = line.strip().replace("\\", "/")
                    if not rel or not rel.endswith(SCANNED_EXTENSIONS):
                        continue
                    if _is_excluded_path(rel):
                        continue
                    if os.path.isfile(os.path.join(root_dir, rel)):
                        rel_paths.append(rel)
        except (OSError, subprocess.TimeoutExpired):
            used_git = False

    if not used_git:
        for dirpath, dirnames, filenames in os.walk(root_dir):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
            for fname in sorted(filenames):
                if not fname.endswith(SCANNED_EXTENSIONS):
                    continue
                full = os.path.join(dirpath, fname)
                rel = os.path.relpath(full, root_dir).replace("\\", "/")
                if not _is_excluded_path(rel):
                    rel_paths.append(rel)

    return sorted(set(rel_paths))


def count_lines(file_path: str) -> int:
    """Counts lines in a file (matching editor line numbers)."""
    with open(file_path, "rb") as handle:
        return sum(1 for _ in handle)


def load_allowlist(allowlist_path: str = DEFAULT_ALLOWLIST_PATH) -> dict[str, int]:
    """Loads the {rel_path: max_lines} ratchet allowlist JSON."""
    if not os.path.isfile(allowlist_path):
        return {}
    with open(allowlist_path, "r", encoding="utf-8") as handle:
        raw = json.load(handle)
    if not isinstance(raw, dict):
        raise ValueError(f"Allowlist must be a JSON object mapping path -> max_lines: {allowlist_path}")
    parsed: dict[str, int] = {}
    for key, val in raw.items():
        if not isinstance(key, str) or isinstance(val, bool) or not isinstance(val, int) or val < 1:
            raise ValueError(f"Invalid allowlist entry {key!r}: {val!r} (expected positive integer)")
        parsed[key.replace("\\", "/")] = val
    return parsed


def evaluate_file_size_budget(
    root_dir: str = REPO_ROOT,
    allowlist: dict[str, int] | None = None,
    allowlist_path: str | None = DEFAULT_ALLOWLIST_PATH,
    use_git: bool = True,
    tight_threshold: int | None = None,
) -> dict[str, Any]:
    """Scans repo files against the 3-tier budget and ratchet allowlist."""
    if allowlist is None:
        try:
            resolved_allowlist = load_allowlist(allowlist_path) if allowlist_path else {}
        except (OSError, ValueError, json.JSONDecodeError) as exc:
            return {
                "ok": False,
                "error": f"Failed to load file-size allowlist: {exc}",
                "checked": 0,
                "failed": [],
                "warned": [],
                "allowlisted": [],
                "hints": [],
            }
    else:
        resolved_allowlist = {k.replace("\\", "/"): int(v) for k, v in allowlist.items()}

    files = discover_candidate_files(root_dir, use_git=use_git)
    seen_files = set(files)

    failed: list[dict[str, Any]] = []
    warned: list[dict[str, Any]] = []
    allowlisted: list[dict[str, Any]] = []
    hints: list[dict[str, Any]] = []
    tight: list[dict[str, Any]] = []

    for rel in files:
        full = os.path.join(root_dir, rel)
        lines = count_lines(full)
        tier, warn_limit, fail_limit = classify_tier(rel)
        is_allowlisted = rel in resolved_allowlist
        effective_cap = resolved_allowlist[rel] if is_allowlisted else fail_limit

        if tight_threshold is not None and lines <= effective_cap:
            remaining = effective_cap - lines
            if remaining <= tight_threshold:
                tight.append(
                    {
                        "path": rel,
                        "lines": lines,
                        "cap": effective_cap,
                        "remaining": remaining,
                        "allowlisted": is_allowlisted,
                        "tier": tier,
                    }
                )

        if is_allowlisted:
            ceiling = resolved_allowlist[rel]
            if lines > ceiling:
                failed.append(
                    {
                        "path": rel,
                        "lines": lines,
                        "limit": ceiling,
                        "standard_fail": fail_limit,
                        "band": "ratchet_fail",
                        "tier": tier,
                    }
                )
            elif lines <= fail_limit:
                hints.append(
                    {
                        "path": rel,
                        "lines": lines,
                        "allowlist_limit": ceiling,
                        "standard_fail": fail_limit,
                        "message": (
                            f"{rel} ({lines} lines) is now <= standard cap ({fail_limit}); "
                            "remove from file_size_allowlist.json"
                        ),
                    }
                )
                if lines > warn_limit:
                    warned.append(
                        {
                            "path": rel,
                            "lines": lines,
                            "limit": warn_limit,
                            "fail_limit": fail_limit,
                            "band": "warn",
                            "tier": tier,
                        }
                    )
            else:
                allowlisted.append(
                    {
                        "path": rel,
                        "lines": lines,
                        "limit": ceiling,
                        "standard_fail": fail_limit,
                        "band": "allowlist",
                        "tier": tier,
                    }
                )
        else:
            if lines > fail_limit:
                failed.append(
                    {
                        "path": rel,
                        "lines": lines,
                        "limit": fail_limit,
                        "band": "fail",
                        "tier": tier,
                    }
                )
            elif lines > warn_limit:
                warned.append(
                    {
                        "path": rel,
                        "lines": lines,
                        "limit": warn_limit,
                        "fail_limit": fail_limit,
                        "band": "warn",
                        "tier": tier,
                    }
                )

    for rel, ceiling in sorted(resolved_allowlist.items()):
        if rel not in seen_files:
            hints.append(
                {
                    "path": rel,
                    "lines": 0,
                    "allowlist_limit": ceiling,
                    "standard_fail": classify_tier(rel)[2],
                    "message": f"{rel} is no longer present; remove from file_size_allowlist.json",
                }
            )

    failed.sort(key=lambda item: (-item["lines"], item["path"]))
    warned.sort(key=lambda item: (-item["lines"], item["path"]))
    allowlisted.sort(key=lambda item: (-item["lines"], item["path"]))
    tight.sort(key=lambda item: (item["remaining"], -item["lines"], item["path"]))

    result: dict[str, Any] = {
        "ok": len(failed) == 0,
        "checked": len(files),
        "failed": failed,
        "warned": warned,
        "allowlisted": allowlisted,
        "hints": hints,
    }
    if tight_threshold is not None:
        result["tight_threshold"] = tight_threshold
        result["tight"] = tight
    return result


def format_report(result: dict[str, Any], include_allowlisted: bool = False) -> str:
    """Formats a clear summary of failed, warned, allowlisted, and hint entries."""
    lines: list[str] = []
    if result.get("error"):
        lines.append(f"File-size budget error: {result['error']}")
        return "\n".join(lines)

    failed = result.get("failed", [])
    warned = result.get("warned", [])
    allowlisted = result.get("allowlisted", [])
    hints = result.get("hints", [])

    if failed:
        lines.append(f"File-size budget FAILED ({len(failed)} file(s)):")
        for item in failed:
            lines.append(
                f"  - {item['path']}: {item['lines']} lines (limit {item['limit']}, band={item['band']}, tier={item['tier']})"
            )

    if warned:
        lines.append(f"File-size budget WARN ({len(warned)} file(s)):")
        for item in warned:
            lines.append(
                f"  - {item['path']}: {item['lines']} lines (limit {item['limit']}, band={item['band']}, tier={item['tier']})"
            )

    if include_allowlisted and allowlisted:
        lines.append(f"File-size budget ALLOWLIST ({len(allowlisted)} file(s)):")
        for item in allowlisted:
            lines.append(
                f"  - {item['path']}: {item['lines']} lines (ceiling {item['limit']}, standard cap {item['standard_fail']}, band={item['band']})"
            )

    if hints:
        lines.append(f"File-size allowlist cleanup hints ({len(hints)}):")
        for hint in hints:
            lines.append(f"  - {hint['message']}")

    if "tight" in result:
        tight = result.get("tight", [])
        threshold = result.get("tight_threshold", DEFAULT_TIGHT_THRESHOLD)
        if tight:
            lines.append(f"File-size budget TIGHT (within {threshold} lines of cap, {len(tight)} file(s)):")
            for item in tight:
                suffix = ", allowlisted" if item.get("allowlisted") else ""
                lines.append(
                    f"  - {item['path']}: {item['lines']} / {item['cap']} ({item['remaining']} remaining{suffix})"
                )
        else:
            lines.append(f"File-size budget TIGHT (within {threshold} lines of cap): 0 file(s).")

    return "\n".join(lines)


def _parse_tight_arg(args: list[str]) -> int | None:
    """Parses optional --tight [N] or --tight=N from CLI args."""
    for idx, arg in enumerate(args):
        if arg == "--tight":
            if idx + 1 < len(args):
                next_arg = args[idx + 1]
                is_neg_int = next_arg.startswith("-") and next_arg[1:].isdigit()
                if not next_arg.startswith("-") or is_neg_int:
                    try:
                        val = int(next_arg)
                    except ValueError as exc:
                        raise ValueError(
                            f"Invalid --tight threshold {next_arg!r}: expected non-negative integer"
                        ) from exc
                    if val < 0:
                        raise ValueError(
                            f"Invalid --tight threshold {next_arg!r}: expected non-negative integer"
                        )
                    return val
            return DEFAULT_TIGHT_THRESHOLD
        if arg.startswith("--tight="):
            raw = arg.split("=", 1)[1]
            try:
                val = int(raw)
            except ValueError as exc:
                raise ValueError(f"Invalid --tight threshold {raw!r}: expected non-negative integer") from exc
            if val < 0:
                raise ValueError(f"Invalid --tight threshold {raw!r}: expected non-negative integer")
            return val
    return None


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    as_json = "--json" in args
    verbose = "--verbose" in args or "-v" in args

    try:
        tight_threshold = _parse_tight_arg(args)
    except ValueError as exc:
        print(f"File-size budget error: {exc}", file=sys.stderr)
        return 2

    result = evaluate_file_size_budget(REPO_ROOT, tight_threshold=tight_threshold)
    if as_json:
        print(json.dumps(result, indent=2))
    else:
        report = format_report(result, include_allowlisted=verbose)
        if report:
            print(report)
        elif verbose:
            print(f"File-size budget OK ({result['checked']} files checked).")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
