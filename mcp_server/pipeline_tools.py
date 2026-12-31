"""MPV argv/M3U dry-run and headless Lua/IPC pipeline verification MCP tools."""

import json
import math
import os
import re
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
from typing import Any

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

import common
import ipc_tools

_LUA_ERR_RE = re.compile(r"(?:lua error|error loading|stack traceback|syntax error)", re.IGNORECASE)

_DRY_RUN_SUBPROCESS_SCRIPT = r"""
import contextlib, io, json, os, sys

payload = json.loads(sys.stdin.read())
repo_root = payload["repo_root"]
tmp_dir = payload["tmp_dir"]
items = payload["items"]
options = payload["options"]

sys.path.insert(0, repo_root)
try:
    with contextlib.redirect_stdout(io.StringIO()):
        import file_io
        import services
        from utils import session_ipc_ops

        tmp_data_dir = os.path.join(tmp_dir, "data")
        tmp_flag_dir = os.path.join(tmp_data_dir, "flags")
        os.makedirs(tmp_flag_dir, exist_ok=True)

        file_io.TEMP_DIR = tmp_dir
        file_io.initialize_paths(tmp_data_dir)

        m3u_content = session_ipc_ops.generate_m3u_content(items)
        first = items[0]
        cmd_urls = [it["url"] for it in items]
        use_ipc = bool(options.get("with_ipc", True))
        load_scripts = bool(options.get("load_scripts", True))
        ipc_path = os.path.join(tmp_dir, "mpv-dryrun.sock") if use_ipc else None

        argv, has_terminal = services.construct_mpv_command(
            mpv_exe=str(options.get("mpv_exe") or "mpv"),
            ipc_path=ipc_path,
            url=cmd_urls if len(cmd_urls) > 1 else cmd_urls[0],
            is_youtube=bool(options.get("is_youtube", False)),
            ytdl_raw_options=options.get("ytdl_raw_options"),
            geometry=options.get("geometry"),
            custom_width=options.get("custom_width"),
            custom_height=options.get("custom_height"),
            custom_mpv_flags=options.get("custom_mpv_flags"),
            automatic_mpv_flags=options.get("automatic_mpv_flags"),
            headers=options.get("headers"),
            disable_http_persistent=bool(options.get("disable_http_persistent", False)),
            start_paused=bool(options.get("start_paused", False)),
            script_dir=repo_root if load_scripts else None,
            load_on_completion_script=load_scripts,
            title=options.get("title") or first.get("title"),
            use_ytdl_mpv=bool(options.get("use_ytdl_mpv", False)),
            is_youtube_override=bool(options.get("is_youtube_override", False)),
            idle=bool(options.get("idle", False)),
            force_terminal=bool(options.get("force_terminal", False)),
            settings=options.get("settings") if isinstance(options.get("settings"), dict) else None,
            flag_dir=tmp_flag_dir if load_scripts else None,
            playlist_start_index=options.get("playlist_start_index"),
            cookies_browser=options.get("cookies_browser"),
            cookies_file=options.get("cookies_file"),
            start_time=options.get("start_time"),
        )
    sys.stdout.write(json.dumps({
        "ok": True,
        "has_terminal_flag": bool(has_terminal),
        "argv": [str(a) for a in argv],
        "m3u_content": m3u_content,
    }))
except Exception as exc:
    sys.stdout.write(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}))
"""


def _normalize_dry_run_urls(urls: list[Any] | None) -> tuple[list[dict[str, Any]] | None, str | None]:
    if urls is None:
        return [
            {"id": "dryrun-1", "title": "Sample Stream", "url": "https://example.com/sample.mp4"}
        ], None
    if not isinstance(urls, list) or not urls:
        return None, "urls must be a non-empty list when provided"
    if len(urls) > 50:
        return None, "Maximum 50 URLs supported in dry_run"

    items: list[dict[str, Any]] = []
    for idx, entry in enumerate(urls, start=1):
        if isinstance(entry, str):
            stripped = entry.strip()
            if stripped.startswith("{"):
                try:
                    parsed_entry = json.loads(stripped)
                except json.JSONDecodeError as exc:
                    return None, f"Invalid JSON url entry at index {idx - 1}: {exc}"
                if isinstance(parsed_entry, dict) and isinstance(parsed_entry.get("url"), str):
                    item = dict(parsed_entry)
                    item.setdefault("title", item["url"])
                    items.append(item)
                else:
                    return None, f"Invalid url entry at index {idx - 1}: expected string or object with 'url'"
            else:
                items.append({"id": f"dryrun-{idx}", "title": f"Item {idx}", "url": entry})
        elif isinstance(entry, dict) and isinstance(entry.get("url"), str):
            item = dict(entry)
            item.setdefault("title", item["url"])
            items.append(item)
        else:
            return None, f"Invalid url entry at index {idx - 1}: expected string or object with 'url'"
    return items, None


def _run_mpv_dry_run(urls: list[Any] | None, options: dict[str, Any]) -> dict[str, Any]:
    items, err = _normalize_dry_run_urls(urls)
    if err or items is None:
        return {"ok": False, "mode": "dry_run", "error": err}

    with tempfile.TemporaryDirectory(prefix="mpv_dryrun_") as tmp_dir:
        tmp_data_dir = os.path.join(tmp_dir, "data")
        env, _xdg_data = common._isolated_env(tmp_dir)
        try:
            req_json = json.dumps(
                {
                    "repo_root": common.REPO_ROOT,
                    "tmp_dir": tmp_dir,
                    "items": items,
                    "options": options,
                }
            )
        except (TypeError, ValueError) as exc:
            return {"ok": False, "mode": "dry_run", "error": f"Invalid options: {exc}"}

        try:
            proc = subprocess.run(
                [common._python_bin(), "-B", "-c", _DRY_RUN_SUBPROCESS_SCRIPT],
                input=req_json,
                cwd=common.REPO_ROOT,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
        except subprocess.TimeoutExpired:
            return {"ok": False, "mode": "dry_run", "error": "Dry-run builder subprocess timed out"}
        except OSError as exc:
            return {"ok": False, "mode": "dry_run", "error": f"Failed to launch dry-run subprocess: {exc}"}

        if proc.returncode != 0:
            err_msg = common.strip_ansi(common._combine_output(proc.stdout, proc.stderr)) or f"exit code {proc.returncode}"
            return {"ok": False, "mode": "dry_run", "error": f"Dry-run subprocess failed: {err_msg}"}

        try:
            sub_res = json.loads(proc.stdout)
        except json.JSONDecodeError as exc:
            return {"ok": False, "mode": "dry_run", "error": f"Invalid dry-run subprocess output: {exc}"}

        if not sub_res.get("ok"):
            return {"ok": False, "mode": "dry_run", "error": str(sub_res.get("error") or "Dry-run builder error")}

        argv = sub_res["argv"]
        has_terminal = sub_res["has_terminal_flag"]
        m3u_content = sub_res["m3u_content"]

        masked_argv = [
            common._mask_text(str(arg), data_dir=tmp_data_dir).replace(tmp_dir, "<DRYRUN_TMP>")
            for arg in argv
        ]
        masked_m3u_raw = common._mask_text(m3u_content, data_dir=tmp_data_dir).replace(tmp_dir, "<DRYRUN_TMP>")
        m3u_lines = masked_m3u_raw.splitlines()
        m3u_truncated = len(m3u_lines) > 200
        masked_m3u = "\n".join(m3u_lines[:200])

        return {
            "ok": True,
            "mode": "dry_run",
            "items_count": len(items),
            "has_terminal_flag": bool(has_terminal),
            "argv": masked_argv,
            "m3u_content": masked_m3u,
            "m3u_truncated": m3u_truncated,
        }


def _run_mpv_headless(options: dict[str, Any]) -> dict[str, Any]:
    raw_timeout = options.get("timeout", 4.0)
    if isinstance(raw_timeout, bool):
        return {"ok": False, "mode": "headless", "error": f"Invalid timeout {raw_timeout!r}: must be a number"}
    try:
        timeout_val = float(raw_timeout)
    except (TypeError, ValueError):
        return {"ok": False, "mode": "headless", "error": f"Invalid timeout {raw_timeout!r}: must be a number"}
    if not math.isfinite(timeout_val):
        return {"ok": False, "mode": "headless", "error": f"Invalid timeout {raw_timeout!r}: must be finite"}
    timeout = max(1.0, min(timeout_val, 5.0))

    mpv_bin = shutil.which("mpv")
    if not mpv_bin:
        return {"ok": False, "mode": "headless", "error": "mpv binary not found in PATH"}
    lua_dir = os.path.join(common.REPO_ROOT, "mpv_scripts")
    lua_files = (
        sorted(os.path.join(lua_dir, f) for f in os.listdir(lua_dir) if f.endswith(".lua"))
        if os.path.isdir(lua_dir)
        else []
    )

    with tempfile.TemporaryDirectory(prefix="mpv_headless_") as tmp_dir:
        sock_path = os.path.join(tmp_dir, "mpv-headless.sock")
        flag_dir = os.path.join(tmp_dir, "flags")
        os.makedirs(flag_dir, exist_ok=True)
        env, xdg_data = common._isolated_env(tmp_dir)

        cmd = [
            mpv_bin,
            "--no-config",
            "--idle=yes",
            "--vo=null",
            "--ao=null",
            "--no-terminal",
            "--msg-level=all=warn,cplayer=status,script=info",
            f"--input-ipc-server={sock_path}",
            f"--script-opts=on_completion-flag_dir={flag_dir}",
            *[f"--script={p}" for p in lua_files],
        ]

        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
            cwd=common.REPO_ROOT,
            start_new_session=True,
        )

        ipc_connected = False
        pid_verified = False
        props: dict[str, Any] = {}
        ipc_errors: dict[str, str] = {}
        exit_code: int | None = None
        stdout_txt = ""
        stderr_txt = ""

        try:
            sock_deadline = time.monotonic() + min(2.5, timeout)
            while time.monotonic() < sock_deadline:
                if proc.poll() is not None:
                    break
                if os.path.exists(sock_path):
                    try:
                        if stat.S_ISSOCK(os.stat(sock_path).st_mode):
                            ipc_connected = True
                            break
                    except OSError as exc:
                        common.logger.debug("headless socket stat retry: %s", exc)
                time.sleep(0.05)

            if ipc_connected:
                try:
                    ipc_res = ipc_tools._query_mpv_properties(
                        sock_path,
                        ["mpv-version", "idle-active", "pid", "playlist-count", "pause"],
                        timeout=1.5,
                    )
                    props = ipc_res["values"]
                    ipc_errors = ipc_res["errors"]
                    pid_verified = props.get("pid") == proc.pid
                except OSError as exc:
                    ipc_errors["query"] = str(exc)

                try:
                    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                        sock.settimeout(1.0)
                        sock.connect(sock_path)
                        sock.sendall(b'{"command":["quit"],"request_id":99}\n')
                except OSError as exc:
                    common.logger.debug("headless mpv quit IPC send: %s", exc)

            try:
                stdout_txt, stderr_txt = proc.communicate(timeout=1.5)
                exit_code = proc.returncode
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    stdout_txt, stderr_txt = proc.communicate(timeout=1.0)
                    exit_code = proc.returncode
                except subprocess.TimeoutExpired:
                    proc.kill()
                    stdout_txt, stderr_txt = proc.communicate(timeout=1.0)
                    exit_code = proc.returncode
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=1.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=1.0)
            for stream in (proc.stdout, proc.stderr):
                if stream and not stream.closed:
                    try:
                        stream.close()
                    except OSError as exc:
                        common.logger.debug("Error closing headless mpv stream: %s", exc)
            if os.path.exists(sock_path):
                try:
                    os.remove(sock_path)
                except OSError as exc:
                    common.logger.debug("Error removing headless socket: %s", exc)

        combined = common.strip_ansi(f"{stdout_txt}\n{stderr_txt}")
        masked_combined = common._mask_text(combined, data_dir=xdg_data).replace(tmp_dir, "<HEADLESS_TMP>")
        lua_errors = [ln.strip() for ln in masked_combined.splitlines() if _LUA_ERR_RE.search(ln)]
        tail_lines, truncated, _total = common._trim_lines(masked_combined, limit=40)

        ok = ipc_connected and pid_verified and not lua_errors
        return {
            "ok": ok,
            "mode": "headless",
            "ipc_connected": ipc_connected,
            "pid_verified": pid_verified,
            "scripts_loaded": [os.path.basename(p) for p in lua_files],
            "lua_errors": lua_errors[:20],
            "properties": props,
            **({"ipc_errors": ipc_errors} if ipc_errors else {}),
            "exit_code": exit_code,
            "output_tail": tail_lines,
            "truncated": truncated,
        }


def test_mpv_pipeline(
    mode: str = "dry_run",
    urls: list[Any] | None = None,
    options: dict[str, Any] | str | None = None,
) -> dict[str, Any]:
    if mode not in {"dry_run", "headless"}:
        return {"ok": False, "error": f"Invalid mode '{mode}'. Allowed: ['dry_run', 'headless']"}
    parsed_opts: dict[str, Any] = {}
    if isinstance(options, str):
        stripped_opts = options.strip()
        if stripped_opts:
            try:
                loaded_opts = json.loads(stripped_opts)
            except json.JSONDecodeError as exc:
                return {"ok": False, "mode": mode, "error": f"Invalid JSON options: {exc}"}
            if not isinstance(loaded_opts, dict):
                return {"ok": False, "mode": mode, "error": "options must be a JSON object when provided"}
            parsed_opts = loaded_opts
    elif options is not None:
        if not isinstance(options, dict):
            return {"ok": False, "error": "options must be a JSON object when provided"}
        parsed_opts = options

    if mode == "dry_run":
        return _run_mpv_dry_run(urls=urls, options=parsed_opts)
    return _run_mpv_headless(options=parsed_opts)
