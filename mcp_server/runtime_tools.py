"""Read-only runtime diagnostic MCP tools (logs, state, registration, and unified inspect_runtime)."""

import collections
import contextlib
import io
import os
import re
import sys
from typing import Any

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

import common
import ipc_tools

EXT_ORIGIN_RE = re.compile(r"^chrome-extension://[a-p]{32}/$")

LOG_FILES = {
    "native_host": "native_host.log",
    "ipc_events": "ipc_events.log",
    "browser_errors": "browser_errors.log",
    "crash": "native_host_crash.log",
}

LINUX_NATIVE_HOST_DIRS = {
    "Google Chrome": "~/.config/google-chrome/NativeMessagingHosts",
    "Chromium": "~/.config/chromium/NativeMessagingHosts",
    "Brave": "~/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts",
    "Microsoft Edge": "~/.config/microsoft-edge/NativeMessagingHosts",
    "Vivaldi": "~/.config/vivaldi/NativeMessagingHosts",
    "Opera": "~/.config/opera/NativeMessagingHosts",
}

HOST_NAME = "com.mpv_playlist_organizer.handler"


def _tail_one_log(
    path: str,
    data_dir: str,
    max_lines: int,
    grep: str | None,
    level: str | None,
) -> dict[str, Any]:
    if not os.path.isfile(path):
        return {"exists": False, "total_matched": 0, "returned": 0, "truncated": False, "lines": []}

    grep_l = grep.lower() if grep else None
    level_u = level.upper() if level else None
    matched: collections.deque[str] = collections.deque(maxlen=max_lines)
    total = 0
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        for raw_line in fh:
            line = raw_line.rstrip("\r\n")
            if level_u and f" - {level_u} - " not in line and not re.search(rf"\b{re.escape(level_u)}\b", line):
                continue
            if grep_l and grep_l not in line.lower():
                continue
            total += 1
            matched.append(line)

    sliced = [common._mask_text(line, data_dir=data_dir) for line in matched]
    return {
        "exists": True,
        "total_matched": total,
        "returned": len(sliced),
        "truncated": total > max_lines,
        "lines": sliced,
    }


def tail_logs(
    log: str = "native_host",
    lines: int = 50,
    grep: str | None = None,
    level: str | None = None,
) -> dict[str, Any]:
    allowed_logs = set(LOG_FILES) | {"all"}
    if log not in allowed_logs:
        return {"ok": False, "error": f"Invalid log '{log}'. Allowed: {sorted(allowed_logs)}"}

    clamped = max(1, min(int(lines), 200))
    data_dir = common._resolve_data_dir()

    if log == "all":
        per_log_cap = max(1, min(clamped, 50))
        logs_out = {
            name: _tail_one_log(os.path.join(data_dir, fname), data_dir, per_log_cap, grep, level)
            for name, fname in LOG_FILES.items()
        }
        return {"ok": True, "log": "all", "logs": logs_out}

    info = _tail_one_log(os.path.join(data_dir, LOG_FILES[log]), data_dir, clamped, grep, level)
    return {"ok": True, "log": log, **info}


def _load_folders_readonly(data_dir: str) -> dict[str, Any]:
    index_data, _ = common._read_json_safe(os.path.join(data_dir, "index.json"))
    if isinstance(index_data, dict):
        return index_data
    folders_data, _ = common._read_json_safe(os.path.join(data_dir, "folders.json"))
    if isinstance(folders_data, dict):
        return folders_data
    return {}


def _resolve_safe_shard_path(data_dir: str, folder_id: str) -> str | None:
    """Mirrors file_io._get_safe_shard_path naming and containment logic without mutating globals."""
    if not folder_id or not isinstance(folder_id, str):
        return None
    clean_id = folder_id
    if "/" in clean_id or "\\" in clean_id or ".." in clean_id or clean_id in (".", ".."):
        common._ensure_repo_on_path()
        with contextlib.redirect_stdout(io.StringIO()):
            import file_io

            clean_id = file_io.sanitize_folder_name(clean_id).replace("..", "").strip(". ")
    if not clean_id:
        return None
    playlists_dir = os.path.join(data_dir, "playlists")
    playlists_real = os.path.realpath(playlists_dir)
    shard_path = os.path.join(playlists_dir, f"{clean_id}.json")
    shard_real = os.path.realpath(shard_path)
    try:
        in_dir = os.path.commonpath([playlists_real, shard_real]) == playlists_real
    except ValueError:
        in_dir = False
    if not in_dir or os.path.dirname(shard_real) != playlists_real:
        return None
    return shard_path


def _folder_item_count(data_dir: str, folder_id: str, meta: Any) -> int:
    if isinstance(meta, dict):
        if isinstance(meta.get("playlist"), list):
            return len(meta["playlist"])
        if isinstance(meta.get("count"), int):
            return meta["count"]
        if isinstance(meta.get("item_count"), int):
            return meta["item_count"]
    shard_path = _resolve_safe_shard_path(data_dir, folder_id)
    if not shard_path:
        return 0
    shard, _ = common._read_json_safe(shard_path)
    if isinstance(shard, list):
        return len(shard)
    if isinstance(shard, dict) and isinstance(shard.get("playlist"), list):
        return len(shard["playlist"])
    return 0


def _load_folder_urls(data_dir: str, folder_name: str) -> dict[str, Any]:
    index_data = _load_folders_readonly(data_dir)
    canonical = next((k for k in index_data if k.lower() == folder_name.lower()), None)
    if canonical is None:
        return {"found": False, "folder": folder_name}

    meta = index_data.get(canonical)
    items: list[Any] = []
    if isinstance(meta, dict) and isinstance(meta.get("playlist"), list):
        items = meta["playlist"]
    else:
        shard_path = _resolve_safe_shard_path(data_dir, canonical)
        shard, _ = common._read_json_safe(shard_path) if shard_path else (None, None)
        if isinstance(shard, list):
            items = shard
        elif isinstance(shard, dict) and isinstance(shard.get("playlist"), list):
            items = shard["playlist"]

    scrubbed_urls: list[dict[str, Any]] = []
    for item in items[:100]:
        if isinstance(item, dict):
            scrubbed_urls.append(
                {
                    "id": item.get("id"),
                    "title": item.get("title"),
                    "url": common._mask_text(str(item.get("url", "")), data_dir=data_dir),
                    "watched": item.get("watched"),
                }
            )
        else:
            scrubbed_urls.append({"url": common._mask_text(str(item), data_dir=data_dir)})
    return {
        "found": True,
        "folder": canonical,
        "total": len(items),
        "truncated": len(items) > 100,
        "items": scrubbed_urls,
    }


def inspect_runtime_state(
    sections: list[str] | None = None,
    include_urls_for_folder: str | None = None,
) -> dict[str, Any]:
    valid_sections = {"session", "config", "counts", "flags", "playlists"}
    req_sections = sections if sections is not None else ["session", "config", "counts"]
    bad = [s for s in req_sections if s not in valid_sections]
    if bad:
        return {"ok": False, "error": f"Invalid sections {bad}. Allowed: {sorted(valid_sections)}"}

    data_dir = common._resolve_data_dir()
    out: dict[str, Any] = {"ok": True, "data_dir_exists": os.path.isdir(data_dir)}

    if "session" in req_sections:
        data, err = common._read_json_safe(os.path.join(data_dir, "session.json"))
        out["session"] = {"exists": data is not None, "error": err, "data": common._redact_obj(data, data_dir)}

    if "config" in req_sections:
        data, err = common._read_json_safe(os.path.join(data_dir, "config.json"))
        out["config"] = {"exists": data is not None, "error": err, "data": common._redact_obj(data, data_dir)}

    flags_dir = os.path.join(data_dir, "flags")
    playlists_dir = os.path.join(data_dir, "playlists")
    flag_files = sorted(os.listdir(flags_dir)) if os.path.isdir(flags_dir) else []
    playlist_files = sorted(os.listdir(playlists_dir)) if os.path.isdir(playlists_dir) else []

    if "counts" in req_sections:
        folders = _load_folders_readonly(data_dir)
        folder_summaries = [
            {"name": name, "count": _folder_item_count(data_dir, name, meta)}
            for name, meta in sorted(folders.items())
        ]
        out["counts"] = {
            "folders_count": len(folder_summaries),
            "total_items": sum(f["count"] for f in folder_summaries),
            "folders": folder_summaries[:50],
            "folders_truncated": len(folder_summaries) > 50,
            "flags_count": len(flag_files),
            "playlists_count": len(playlist_files),
        }

    if "flags" in req_sections:
        out["flags"] = {
            "count": len(flag_files),
            "files": flag_files[:50],
            "truncated": len(flag_files) > 50,
        }

    if "playlists" in req_sections:
        out["playlists"] = {
            "count": len(playlist_files),
            "files": playlist_files[:50],
            "truncated": len(playlist_files) > 50,
        }

    if include_urls_for_folder:
        out["folder_urls"] = _load_folder_urls(data_dir, include_urls_for_folder)

    return out


def check_native_host_registration() -> dict[str, Any]:
    data_dir = common._resolve_data_dir()
    wrapper_path = os.path.join(common.REPO_ROOT, "run_native_host.sh")
    wrapper_exists = os.path.isfile(wrapper_path)
    wrapper_exec = wrapper_exists and os.access(wrapper_path, os.X_OK)
    wrapper_points_native = False
    if wrapper_exists:
        with open(wrapper_path, "r", encoding="utf-8", errors="replace") as fh:
            wrapper_points_native = "native_host.py" in fh.read()

    manifest_path = os.path.join(data_dir, f"{HOST_NAME}-chrome.json")
    manifest_data, manifest_err = common._read_json_safe(manifest_path)
    manifest_valid = False
    manifest_issues: list[str] = []
    if manifest_data is None:
        manifest_issues.append(manifest_err or "manifest_missing")
    elif not isinstance(manifest_data, dict):
        manifest_issues.append("manifest_not_object")
    else:
        if manifest_data.get("name") != HOST_NAME:
            manifest_issues.append("invalid_name")
        if manifest_data.get("type") != "stdio":
            manifest_issues.append("invalid_type")
        m_path = manifest_data.get("path", "")
        if not m_path or os.path.realpath(str(m_path)) != os.path.realpath(wrapper_path):
            manifest_issues.append("path_mismatch")
        origins = manifest_data.get("allowed_origins")
        if not isinstance(origins, list) or not origins or not all(
            isinstance(o, str) and EXT_ORIGIN_RE.match(o) for o in origins
        ):
            manifest_issues.append("invalid_allowed_origins")
        manifest_valid = len(manifest_issues) == 0

    browsers: dict[str, Any] = {}
    linked_count = 0
    for browser, dir_tpl in LINUX_NATIVE_HOST_DIRS.items():
        expanded_dir = os.path.expanduser(dir_tpl)
        link_path = os.path.join(expanded_dir, f"{HOST_NAME}.json")
        is_link = os.path.islink(link_path)
        exists = os.path.exists(link_path)
        target = os.readlink(link_path) if is_link else None
        points_to_manifest = bool(
            exists and os.path.realpath(link_path) == os.path.realpath(manifest_path)
        )
        if points_to_manifest:
            linked_count += 1
        browsers[browser] = {
            "dir_exists": os.path.isdir(expanded_dir),
            "symlink_present": is_link,
            "target_valid": points_to_manifest,
            **({"target": common._mask_text(target, data_dir=data_dir)} if target else {}),
        }

    ok = wrapper_exists and wrapper_exec and wrapper_points_native and manifest_valid and linked_count > 0
    return {
        "ok": ok,
        "wrapper": {
            "exists": wrapper_exists,
            "executable": wrapper_exec,
            "references_native_host": wrapper_points_native,
        },
        "manifest": {
            "exists": manifest_data is not None,
            "valid": manifest_valid,
            "issues": manifest_issues,
            "allowed_origins": manifest_data.get("allowed_origins") if isinstance(manifest_data, dict) else None,
        },
        "browsers": browsers,
        "linked_browsers": linked_count,
    }


def inspect_runtime(
    target: str = "state",
    log: str = "native_host",
    lines: int = 50,
    grep: str | None = None,
    level: str | None = None,
    sections: list[str] | None = None,
    include_urls_for_folder: str | None = None,
    ipc_action: str = "list",
    socket_path: str | None = None,
    property_name: str | None = None,
) -> dict[str, Any]:
    if target == "logs":
        res = tail_logs(log=log, lines=lines, grep=grep, level=level)
    elif target == "state":
        res = inspect_runtime_state(sections=sections, include_urls_for_folder=include_urls_for_folder)
    elif target == "registration":
        res = check_native_host_registration()
    elif target == "ipc":
        res = ipc_tools.probe_mpv_ipc(action=ipc_action, socket_path=socket_path, property_name=property_name)
    else:
        return {
            "ok": False,
            "error": f"Invalid target '{target}'. Allowed: ['ipc', 'logs', 'registration', 'state']",
        }
    return {"target": target, **res}
