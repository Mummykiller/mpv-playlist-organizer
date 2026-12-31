#!/usr/bin/env python3
"""Compact git summary helper for mpv-playlist-organizer.

Outputs branch/tracking/HEAD info, categorized file status, and --stat
summaries without dumping full diff hunks unless --diff <path> is passed.
"""

import argparse
import os
import subprocess
import sys

os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
sys.dont_write_bytecode = True

TESTING_TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(TESTING_TOOLS_DIR)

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

LOCKSTEP_FILES = {
    "manifest.json",
    "native_host.py",
    "testing_tools/package.json",
    "yt-tools/export_standalone.py",
}

UNMERGED_CODES = {"DD", "AU", "UD", "UA", "DU", "AA", "UU"}


def _run_git(args: list[str], cwd: str = REPO_ROOT) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(
            ["git", *args],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        return proc.returncode, proc.stdout, proc.stderr
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 1, "", str(exc)


def _get_branch_and_tracking(cwd: str) -> str:
    rc, branch_out, _ = _run_git(["rev-parse", "--abbrev-ref", "HEAD"], cwd)
    branch = branch_out.strip() if rc == 0 and branch_out.strip() else "HEAD"
    if branch == "HEAD":
        return "HEAD (detached)"

    rc_up, up_out, _ = _run_git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], cwd)
    upstream = up_out.strip() if rc_up == 0 and up_out.strip() else ""
    if not upstream:
        return f"{branch} (no upstream)"

    rc_cnt, cnt_out, _ = _run_git(["rev-list", "--left-right", "--count", f"{upstream}...HEAD"], cwd)
    if rc_cnt == 0 and cnt_out.strip():
        parts = cnt_out.strip().split()
        if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
            behind, ahead = int(parts[0]), int(parts[1])
            if ahead == 0 and behind == 0:
                return f"{branch} (up to date with {upstream})"
            return f"{branch} (+{ahead}/-{behind} vs {upstream})"

    return f"{branch} (tracks {upstream})"


def _get_head_commit(cwd: str) -> str:
    rc, out, _ = _run_git(["log", "-1", "--oneline"], cwd)
    if rc == 0 and out.strip():
        return out.strip()
    return "(no commits)"


def _parse_porcelain_z(raw: str) -> dict[str, list[tuple[str, str]]]:
    staged: list[tuple[str, str]] = []
    unstaged: list[tuple[str, str]] = []
    untracked: list[tuple[str, str]] = []
    unmerged: list[tuple[str, str]] = []

    tokens = raw.split("\0")
    i = 0
    while i < len(tokens):
        entry = tokens[i]
        i += 1
        if not entry:
            continue
        code = entry[:2]
        path = entry[3:]

        # Renames/copies emit an extra NUL-terminated original path token.
        display_path = path
        if ("R" in code or "C" in code) and i < len(tokens):
            orig_path = tokens[i]
            i += 1
            display_path = f"{orig_path} -> {path}"

        if code == "??":
            untracked.append(("?", display_path))
        elif code in UNMERGED_CODES:
            unmerged.append((code, display_path))
        else:
            x, y = code[0], code[1]
            if x != " ":
                staged.append((x, display_path))
            if y != " ":
                unstaged.append((y, display_path))

    return {
        "staged": staged,
        "unstaged": unstaged,
        "untracked": untracked,
        "unmerged": unmerged,
    }


def _extract_paths(entries: list[tuple[str, str]]) -> set[str]:
    paths: set[str] = set()
    for _, display_path in entries:
        if " -> " in display_path:
            _, new_path = display_path.split(" -> ", 1)
            paths.add(new_path.replace("\\", "/"))
        else:
            paths.add(display_path.replace("\\", "/"))
    return paths


def _format_section(title: str, items: list[tuple[str, str]], max_files: int) -> list[str]:
    if not items:
        return []
    lines = [f"{title} ({len(items)}):"]
    shown = items[:max_files]
    for code, path in shown:
        lines.append(f"  {code} {path}")
    if len(items) > max_files:
        lines.append(f"  ... (+{len(items) - max_files} more)")
    return lines


def _build_notes(changed_paths: set[str]) -> list[str]:
    notes: list[str] = []
    mod_generated = sorted(changed_paths & GENERATED_FILES)
    if mod_generated:
        notes.append(
            "  [generated] "
            + ", ".join(mod_generated)
            + " (generated outputs; edit *.module.js or bridge_contract generator)"
        )

    mod_lockstep = sorted(changed_paths & LOCKSTEP_FILES)
    if mod_lockstep:
        notes.append(
            f"  [lockstep] {', '.join(mod_lockstep)} "
            f"({len(mod_lockstep)}/{len(LOCKSTEP_FILES)} version lockstep files; "
            "use testing_tools/bump_version.py)"
        )

    mod_modules = sorted(p for p in changed_paths if p.startswith("utils/") and p.endswith(".module.js"))
    if mod_modules:
        missing_out = []
        for mod in mod_modules:
            expected = mod.removesuffix(".module.js") + ".js"
            if expected in GENERATED_FILES and expected not in changed_paths:
                missing_out.append(expected)
        if missing_out:
            notes.append(
                "  [build] transpiled outputs not yet updated: "
                + ", ".join(missing_out)
                + " (run testing_tools/generate_js.py)"
            )

    return notes


def build_brief(
    cwd: str = REPO_ROOT,
    max_files: int = 50,
    diff_paths: list[str] | None = None,
    staged_only: bool = False,
) -> tuple[int, str]:
    rc, status_out, status_err = _run_git(["status", "--porcelain=v1", "-z", "-uall"], cwd)
    if rc != 0:
        return rc, f"git_brief error: {status_err.strip() or 'failed to run git status'}"

    branch_info = _get_branch_and_tracking(cwd)
    head_info = _get_head_commit(cwd)
    parsed = _parse_porcelain_z(status_out)

    lines: list[str] = [
        f"Branch: {branch_info}",
        f"HEAD:   {head_info}",
    ]

    has_changes = any(parsed[k] for k in ("staged", "unstaged", "untracked", "unmerged"))
    if not has_changes:
        lines.append("Status: clean")
    else:
        for label, key in (
            ("Unmerged", "unmerged"),
            ("Staged", "staged"),
            ("Unstaged", "unstaged"),
            ("Untracked", "untracked"),
        ):
            lines.extend(_format_section(label, parsed[key], max_files))

        if parsed["staged"]:
            rc_s, stat_s, _ = _run_git(["diff", "--cached", "--stat", "--stat-width=100"], cwd)
            if rc_s == 0 and stat_s.strip():
                lines.append("Staged stat:")
                lines.extend(f"  {line}" for line in stat_s.rstrip().splitlines())

        if parsed["unstaged"]:
            rc_u, stat_u, _ = _run_git(["diff", "--stat", "--stat-width=100"], cwd)
            if rc_u == 0 and stat_u.strip():
                lines.append("Unstaged stat:")
                lines.extend(f"  {line}" for line in stat_u.rstrip().splitlines())

        changed_paths = (
            _extract_paths(parsed["staged"])
            | _extract_paths(parsed["unstaged"])
            | _extract_paths(parsed["untracked"])
            | _extract_paths(parsed["unmerged"])
        )
        notes = _build_notes(changed_paths)
        if notes:
            lines.append("Notes:")
            lines.extend(notes)

    if diff_paths:
        for rel_path in diff_paths:
            if staged_only:
                rc_d, diff_out, _ = _run_git(["diff", "--cached", "--", rel_path], cwd)
                if rc_d == 0 and diff_out.strip():
                    lines.append(f"--- Staged diff: {rel_path} ---")
                    lines.append(diff_out.rstrip())
                else:
                    lines.append(f"--- Staged diff: {rel_path} (no changes) ---")
            else:
                emitted = False
                rc_ds, diff_s, _ = _run_git(["diff", "--cached", "--", rel_path], cwd)
                if rc_ds == 0 and diff_s.strip():
                    lines.append(f"--- Staged diff: {rel_path} ---")
                    lines.append(diff_s.rstrip())
                    emitted = True
                rc_du, diff_u, _ = _run_git(["diff", "--", rel_path], cwd)
                if rc_du == 0 and diff_u.strip():
                    lines.append(f"--- Unstaged diff: {rel_path} ---")
                    lines.append(diff_u.rstrip())
                    emitted = True
                if not emitted:
                    lines.append(f"--- Diff: {rel_path} (no diff; untracked or clean) ---")

    return 0, "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Compact git status & --stat summary for mpv-playlist-organizer."
    )
    parser.add_argument(
        "--diff",
        nargs="+",
        metavar="FILE",
        help="Show full diff hunks for the specified file path(s).",
    )
    parser.add_argument(
        "--staged",
        action="store_true",
        help="With --diff, restrict diff output to staged changes only.",
    )
    parser.add_argument(
        "--max-files",
        type=int,
        default=50,
        help="Maximum files listed per status section (default: 50).",
    )
    args = parser.parse_args(argv)
    rc, output = build_brief(
        cwd=REPO_ROOT,
        max_files=max(1, args.max_files),
        diff_paths=args.diff,
        staged_only=args.staged,
    )
    print(output)
    return rc


if __name__ == "__main__":
    sys.exit(main())
