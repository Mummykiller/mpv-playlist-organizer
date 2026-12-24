#!/usr/bin/env python3
"""Synchronized Semantic Versioning CLI & drift checker for MPV Playlist Organizer.

Usage:
    PYTHONDONTWRITEBYTECODE=1 python3 -B testing_tools/bump_version.py patch|minor|major [--by N]
    PYTHONDONTWRITEBYTECODE=1 python3 -B testing_tools/bump_version.py --set X.Y.Z
    PYTHONDONTWRITEBYTECODE=1 python3 -B testing_tools/bump_version.py --check
"""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
sys.dont_write_bytecode = True

REPO_ROOT = Path(__file__).resolve().parent.parent
SEMVER_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")

EXPORT_STANDALONE_VER_RE = re.compile(r'("version"\s*:\s*")(\d+\.\d+\.\d+)(")')
HOST_VERSION_RE = re.compile(r'^(HOST_VERSION\s*=\s*")(\d+\.\d+\.\d+)(")', re.MULTILINE)


def parse_semver(version: str) -> tuple[int, int, int]:
    match = SEMVER_RE.match(str(version).strip())
    if not match:
        raise ValueError(f"Invalid SemVer string: {version!r} (expected X.Y.Z)")
    return int(match.group(1)), int(match.group(2)), int(match.group(3))


def bump_semver(version: str, part: str, by: int = 1) -> str:
    if by < 1:
        raise ValueError("--by must be >= 1")
    major, minor, patch = parse_semver(version)
    if part == "major":
        return f"{major + by}.0.0"
    if part == "minor":
        return f"{major}.{minor + by}.0"
    if part == "patch":
        return f"{major}.{minor}.{patch + by}"
    raise ValueError(f"Invalid bump part: {part!r} (expected major, minor, or patch)")


def _read_json_version(path: Path) -> str | None:
    if not path.is_file():
        return None
    data = json.loads(path.read_text(encoding="utf-8"))
    val = data.get("version")
    return str(val) if isinstance(val, str) else None


def _read_regex_version(path: Path, pattern: re.Pattern[str]) -> str | None:
    if not path.is_file():
        return None
    match = pattern.search(path.read_text(encoding="utf-8"))
    return match.group(2) if match else None


def read_tracked_versions(repo_root: Path | str = REPO_ROOT) -> dict[str, str | None]:
    root = Path(repo_root)
    versions: dict[str, str | None] = {
        "manifest.json": _read_json_version(root / "manifest.json"),
        "yt-tools/export_standalone.py": _read_regex_version(
            root / "yt-tools" / "export_standalone.py", EXPORT_STANDALONE_VER_RE
        ),
        "native_host.py": _read_regex_version(root / "native_host.py", HOST_VERSION_RE),
        "testing_tools/package.json": _read_json_version(root / "testing_tools" / "package.json"),
    }
    standalone_manifest = root / "yt-tools-standalone" / "manifest.json"
    if standalone_manifest.is_file():
        versions["yt-tools-standalone/manifest.json"] = _read_json_version(standalone_manifest)
    return versions


def check_version_sync(repo_root: Path | str = REPO_ROOT) -> dict[str, Any]:
    versions = read_tracked_versions(repo_root)
    canonical = versions.get("manifest.json")
    mismatches: dict[str, str | None] = {}
    if not canonical or not SEMVER_RE.match(canonical):
        return {
            "ok": False,
            "canonical": canonical,
            "versions": versions,
            "mismatches": {"manifest.json": canonical},
        }
    for rel, ver in versions.items():
        if ver != canonical:
            mismatches[rel] = ver
    return {
        "ok": len(mismatches) == 0,
        "canonical": canonical,
        "versions": versions,
        "mismatches": mismatches,
    }


def _replace_json_version(path: Path, new_version: str) -> bool:
    if not path.is_file():
        return False
    text = path.read_text(encoding="utf-8")
    updated, count = re.subn(
        r'("version"\s*:\s*")\d+\.\d+\.\d+(")',
        rf"\g<1>{new_version}\g<2>",
        text,
        count=1,
    )
    if count != 1:
        raise RuntimeError(f"Could not locate version field in {path}")
    if updated != text:
        path.write_text(updated, encoding="utf-8")
        return True
    return False


def _replace_regex_version(path: Path, pattern: re.Pattern[str], new_version: str) -> bool:
    if not path.is_file():
        return False
    text = path.read_text(encoding="utf-8")
    updated, count = pattern.subn(rf"\g<1>{new_version}\g<3>", text, count=1)
    if count != 1:
        raise RuntimeError(f"Could not locate version pattern in {path}")
    if updated != text:
        path.write_text(updated, encoding="utf-8")
        return True
    return False


def bump_project_version(
    repo_root: Path | str = REPO_ROOT,
    *,
    part: str | None = None,
    by: int = 1,
    explicit: str | None = None,
    dry_run: bool = False,
    reexport_standalone: bool = True,
) -> dict[str, Any]:
    root = Path(repo_root)
    versions = read_tracked_versions(root)
    old_version = versions.get("manifest.json")
    if not old_version:
        raise RuntimeError("manifest.json is missing a valid version field")

    if explicit is not None:
        parse_semver(explicit)
        new_version = explicit.strip()
    elif part:
        new_version = bump_semver(old_version, part, by=by)
    else:
        raise ValueError("Provide either a bump part (patch|minor|major) or --set X.Y.Z")

    updated_files: list[str] = []
    if not dry_run:
        if _replace_json_version(root / "manifest.json", new_version):
            updated_files.append("manifest.json")
        if _replace_regex_version(root / "yt-tools" / "export_standalone.py", EXPORT_STANDALONE_VER_RE, new_version):
            updated_files.append("yt-tools/export_standalone.py")
        if _replace_regex_version(root / "native_host.py", HOST_VERSION_RE, new_version):
            updated_files.append("native_host.py")
        if _replace_json_version(root / "testing_tools" / "package.json", new_version):
            updated_files.append("testing_tools/package.json")

        export_script = root / "yt-tools" / "export_standalone.py"
        if reexport_standalone and export_script.is_file():
            env = os.environ.copy()
            env["PYTHONDONTWRITEBYTECODE"] = "1"
            subprocess.run([sys.executable, "-B", str(export_script)], cwd=str(root), env=env, check=True)
            updated_files.append("yt-tools-standalone/manifest.json")

    return {
        "old_version": old_version,
        "new_version": new_version,
        "dry_run": dry_run,
        "updated_files": updated_files,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Bump or verify synchronized project SemVer versions.")
    parser.add_argument("part", nargs="?", choices=("patch", "minor", "major"), help="SemVer component to increment")
    parser.add_argument("--by", type=int, default=1, help="Increment amount (default: 1)")
    parser.add_argument("--set", dest="explicit", help="Set an explicit X.Y.Z version")
    parser.add_argument("--dry-run", action="store_true", help="Preview old -> new version without writing")
    parser.add_argument("--no-export", action="store_true", help="Skip re-exporting yt-tools-standalone/")
    parser.add_argument("--check", action="store_true", help="Verify all tracked version declarations are in sync")
    args = parser.parse_args(argv)

    if args.check:
        res = check_version_sync(REPO_ROOT)
        if res["ok"]:
            print(f"OK: All tracked versions match v{res['canonical']}")
            return 0
        print(f"MISMATCH (canonical={res['canonical']}): {res['mismatches']}", file=sys.stderr)
        return 1

    if not args.part and not args.explicit:
        parser.error("Specify one of: patch, minor, major, --set X.Y.Z, or --check")

    res = bump_project_version(
        REPO_ROOT,
        part=args.part,
        by=args.by,
        explicit=args.explicit,
        dry_run=args.dry_run,
        reexport_standalone=not args.no_export,
    )
    prefix = "[DRY RUN] " if res["dry_run"] else ""
    print(f"{prefix}Version bump: {res['old_version']} -> {res['new_version']}")
    if res["updated_files"]:
        print("Updated:", ", ".join(res["updated_files"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
