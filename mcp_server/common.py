"""Shared environment, subprocess, JSON, and redaction helpers for MCP tool modules."""

import contextlib
import io
import json
import logging
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
from typing import Any

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

logger = logging.getLogger("mpv_mcp")

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TESTING_TOOLS_DIR = os.path.join(REPO_ROOT, "testing_tools")

ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
SKIP_DIRS = {
    ".git",
    "__pycache__",
    "node_modules",
    ".venv",
    "yt-tools-legacy",
    "yt-tools-standalone",
    "mpv-playlist-organizer-release",
}

SENSITIVE_KEY_PARTS = (
    "token",
    "cookie",
    "secret",
    "password",
    "passwd",
    "auth",
    "api_key",
    "apikey",
    "bearer",
    "session_key",
)


def compact_json(data: Any) -> str:
    return json.dumps(data, separators=(",", ":"), ensure_ascii=False, default=str)


def strip_ansi(text: str) -> str:
    return ANSI_RE.sub("", text or "")


def _repo_env() -> dict[str, str]:
    env = os.environ.copy()
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["NO_COLOR"] = "1"
    return env


def _python_bin() -> str:
    return shutil.which("python3") or sys.executable


def _ensure_repo_on_path() -> None:
    if REPO_ROOT not in sys.path:
        sys.path.insert(0, REPO_ROOT)


def _resolve_data_dir() -> str:
    """Computes platform DATA_DIR from environment without importing file_io or creating dirs."""
    app_name = "MPVPlaylistOrganizer"
    system = platform.system()
    if system == "Windows":
        base = os.environ.get("APPDATA") or os.path.expanduser("~\\AppData\\Roaming")
    elif system == "Darwin":
        base = os.path.expanduser("~/Library/Application Support")
    else:
        base = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    return os.path.join(base, app_name)


def _isolated_env(tmp_dir: str) -> tuple[dict[str, str], str]:
    """Builds a subprocess environment isolated from live user DATA_DIR, runtime, and temp dirs."""
    xdg_data = os.path.join(tmp_dir, "xdg_data")
    xdg_runtime = os.path.join(tmp_dir, "xdg_runtime")
    appdata = os.path.join(tmp_dir, "appdata")
    localappdata = os.path.join(tmp_dir, "localappdata")
    tmp_sub = os.path.join(tmp_dir, "tmp")
    os.makedirs(xdg_data, exist_ok=True)
    os.makedirs(xdg_runtime, mode=0o700, exist_ok=True)
    os.makedirs(appdata, exist_ok=True)
    os.makedirs(localappdata, exist_ok=True)
    os.makedirs(tmp_sub, exist_ok=True)

    env = _repo_env()
    env["XDG_DATA_HOME"] = xdg_data
    env["HOME"] = tmp_dir
    env["APPDATA"] = appdata
    env["LOCALAPPDATA"] = localappdata
    env["USERPROFILE"] = tmp_dir
    env["XDG_RUNTIME_DIR"] = xdg_runtime
    env["TMPDIR"] = tmp_sub
    env["TEMP"] = tmp_sub
    env["TMP"] = tmp_sub
    return env, xdg_data


def _combine_output(out: str, err: str) -> str:
    return "\n".join(part.strip() for part in (out, err) if part and part.strip())


def _mask_text(text: str, data_dir: str | None = None) -> str:
    _ensure_repo_on_path()
    with contextlib.redirect_stdout(io.StringIO()):
        from utils import security

        masked = security.mask_path(text, data_dir=data_dir, script_dir=REPO_ROOT)
    masked = re.sub(r"(?i)(MPV_PLAYLIST_TOKEN\s*[=:]\s*)[^\s'\"&]+", r"\1[REDACTED]", masked)
    masked = re.sub(r"(?i)((?:authorization|cookie)\s*:\s*)[^\r\n]+", r"\1[REDACTED]", masked)
    return masked


def _redact_obj(obj: Any, data_dir: str | None = None) -> Any:
    if isinstance(obj, dict):
        out: dict[str, Any] = {}
        for k, v in obj.items():
            k_str = str(k).lower()
            if any(part in k_str for part in SENSITIVE_KEY_PARTS):
                out[k] = "[REDACTED]"
            else:
                out[k] = _redact_obj(v, data_dir=data_dir)
        return out
    if isinstance(obj, list):
        return [_redact_obj(item, data_dir=data_dir) for item in obj]
    if isinstance(obj, str):
        return _mask_text(obj, data_dir=data_dir)
    return obj


def _run_cmd(
    cmd: list[str],
    timeout: int = 120,
    env: dict[str, str] | None = None,
) -> tuple[int, str, str]:
    popen_kwargs: dict[str, Any] = {
        "cwd": REPO_ROOT,
        "env": env if env is not None else _repo_env(),
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
    }
    if os.name != "nt":
        popen_kwargs["start_new_session"] = True
    try:
        proc = subprocess.Popen(cmd, **popen_kwargs)
    except OSError as exc:
        cmd_name = cmd[0] if cmd else ""
        return -1, "", strip_ansi(f"Failed to execute {cmd_name}: {exc}")

    try:
        out_raw, err_raw = proc.communicate(timeout=timeout)
        return proc.returncode, strip_ansi(out_raw), strip_ansi(err_raw)
    except subprocess.TimeoutExpired:
        if os.name != "nt":
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError as kill_exc:
                logger.debug("killpg failed for pid %s: %s", proc.pid, kill_exc)
                try:
                    proc.kill()
                except OSError as proc_kill_exc:
                    logger.debug("proc.kill failed for pid %s: %s", proc.pid, proc_kill_exc)
        else:
            try:
                proc.kill()
            except OSError as proc_kill_exc:
                logger.debug("proc.kill failed for pid %s: %s", proc.pid, proc_kill_exc)
        try:
            out_raw, err_raw = proc.communicate(timeout=5)
        except (subprocess.TimeoutExpired, OSError) as comm_exc:
            logger.debug("post-kill communicate failed: %s", comm_exc)
            out_raw, err_raw = "", ""
        timeout_msg = f"Command timed out after {timeout}s"
        combined_err = f"{err_raw}\n{timeout_msg}".strip() if err_raw else timeout_msg
        return -1, strip_ansi(out_raw), strip_ansi(combined_err)


def _trim_lines(text: str, limit: int = 40) -> tuple[list[str], bool, int]:
    lines = [ln for ln in text.splitlines() if ln.strip()]
    total = len(lines)
    if total > limit:
        return lines[-limit:], True, total
    return lines, False, total


def _read_json_safe(path: str) -> tuple[Any, str | None]:
    if not os.path.isfile(path):
        return None, None
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh), None
    except (OSError, json.JSONDecodeError) as exc:
        return None, str(exc)
