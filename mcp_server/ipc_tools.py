"""Read-only MPV Unix IPC socket discovery and property probing helpers."""

import json
import os
import re
import socket
import stat
import sys
import time
from typing import Any

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

SAFE_PROP_RE = re.compile(r"^[a-zA-Z0-9_./-]{1,64}$")
SNAPSHOT_PROPS = (
    "media-title",
    "path",
    "pause",
    "time-pos",
    "duration",
    "playlist-pos",
    "playlist-count",
)


def _get_ipc_dir() -> str:
    xdg = os.environ.get("XDG_RUNTIME_DIR")
    if xdg:
        return os.path.join(xdg, "mpv_playlist_organizer_ipc")
    return os.path.join(os.path.expanduser("~"), ".mpv_playlist_organizer_ipc")


def _verify_mpv_pid(pid: int) -> dict[str, Any]:
    proc_cmdline = f"/proc/{pid}/cmdline"
    if not os.path.exists(f"/proc/{pid}"):
        return {"alive": False, "is_mpv": False}
    try:
        with open(proc_cmdline, "rb") as fh:
            raw = fh.read(4096)
        args = [a for a in raw.decode("utf-8", errors="replace").split("\0") if a]
        is_mpv = any("mpv" in os.path.basename(a).lower() for a in args[:2])
        return {"alive": True, "is_mpv": is_mpv}
    except OSError as exc:
        return {"alive": True, "is_mpv": False, "error": str(exc)}


def _list_ipc_sockets() -> dict[str, Any]:
    ipc_dir = _get_ipc_dir()
    if not os.path.isdir(ipc_dir):
        return {"ok": True, "action": "list", "ipc_dir_exists": False, "sockets": []}

    entries: list[dict[str, Any]] = []
    for name in sorted(os.listdir(ipc_dir)):
        if not name.startswith("mpv-socket-"):
            continue
        full = os.path.join(ipc_dir, name)
        try:
            st = os.lstat(full)
            is_sock = stat.S_ISSOCK(st.st_mode)
        except OSError:
            is_sock = False
        pid_str = name[len("mpv-socket-") :]
        host_pid = int(pid_str) if pid_str.isdigit() else None
        mpv_pid: int | None = None
        if is_sock:
            try:
                probe = _query_mpv_properties(full, ["pid"], timeout=0.5)
                probed_pid = probe.get("values", {}).get("pid")
                if isinstance(probed_pid, int) and not isinstance(probed_pid, bool):
                    mpv_pid = probed_pid
            except OSError:
                mpv_pid = None
        proc_info = _verify_mpv_pid(mpv_pid) if mpv_pid is not None else {"alive": False, "is_mpv": False}
        stale = not (is_sock and mpv_pid is not None and proc_info["alive"] and proc_info["is_mpv"])
        entries.append(
            {
                "socket_path": full,
                "pid": mpv_pid,
                "host_pid": host_pid,
                "is_socket": is_sock,
                "alive": proc_info["alive"],
                "is_mpv": proc_info["is_mpv"],
                "stale": stale,
            }
        )
    return {
        "ok": True,
        "action": "list",
        "ipc_dir_exists": True,
        "total": len(entries),
        "sockets": entries[:50],
        "truncated": len(entries) > 50,
    }


def _validate_ipc_socket_path(socket_path: str | None) -> tuple[str | None, str | None]:
    if not socket_path:
        return None, "socket_path is required"
    ipc_real = os.path.realpath(_get_ipc_dir())
    cand_real = os.path.realpath(socket_path)
    if os.path.dirname(cand_real) != ipc_real or not os.path.basename(cand_real).startswith("mpv-socket-"):
        return None, "socket_path must reside inside the mpv IPC directory and match mpv-socket-*"
    try:
        st = os.stat(cand_real)
        if not stat.S_ISSOCK(st.st_mode):
            return None, "socket_path is not a Unix socket"
    except OSError as exc:
        return None, f"socket stat failed: {exc}"
    return cand_real, None


def _query_mpv_properties(sock_path: str, props: list[str], timeout: float = 1.5) -> dict[str, Any]:
    values: dict[str, Any] = {}
    errors: dict[str, str] = {}
    deadline = time.monotonic() + max(0.1, float(timeout))
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(max(0.1, deadline - time.monotonic()))
        sock.connect(sock_path)
        with sock.makefile("r", encoding="utf-8", errors="replace") as reader:
            for idx, prop in enumerate(props, start=1):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    errors[prop] = "timeout"
                    break
                sock.settimeout(remaining)
                req = json.dumps({"command": ["get_property", prop], "request_id": idx}) + "\n"
                sock.sendall(req.encode("utf-8"))
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        errors[prop] = "timeout"
                        break
                    sock.settimeout(remaining)
                    line = reader.readline()
                    if not line:
                        errors[prop] = "eof"
                        break
                    try:
                        msg = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if msg.get("request_id") == idx:
                        if msg.get("error") == "success":
                            values[prop] = msg.get("data")
                        else:
                            errors[prop] = str(msg.get("error", "unknown_error"))
                        break
    return {"values": values, "errors": errors}


def probe_mpv_ipc(
    action: str = "list",
    socket_path: str | None = None,
    property_name: str | None = None,
) -> dict[str, Any]:
    if action not in {"list", "get_property", "snapshot"}:
        return {"ok": False, "error": f"Invalid action '{action}'. Allowed: ['get_property', 'list', 'snapshot']"}

    if action == "list":
        return _list_ipc_sockets()

    if action == "get_property":
        if not property_name or not SAFE_PROP_RE.match(property_name):
            return {"ok": False, "error": "Invalid or missing property_name"}
        validated, err = _validate_ipc_socket_path(socket_path)
        if err or not validated:
            return {"ok": False, "error": err}
        try:
            res = _query_mpv_properties(validated, [property_name], timeout=1.5)
            ok = property_name in res["values"]
            return {
                "ok": ok,
                "action": "get_property",
                "socket_path": validated,
                "property": property_name,
                **({"value": res["values"][property_name]} if ok else {"error": res["errors"].get(property_name)}),
            }
        except OSError as exc:
            return {"ok": False, "action": "get_property", "socket_path": validated, "error": str(exc)}

    target_sock = socket_path
    if not target_sock:
        listed = _list_ipc_sockets()
        live = [s["socket_path"] for s in listed.get("sockets", []) if not s.get("stale")]
        if len(live) != 1:
            return {
                "ok": False,
                "action": "snapshot",
                "error": f"Expected 1 live socket for auto-select, found {len(live)}",
                "live_sockets": live,
            }
        target_sock = live[0]

    validated, err = _validate_ipc_socket_path(target_sock)
    if err or not validated:
        return {"ok": False, "action": "snapshot", "error": err}
    try:
        res = _query_mpv_properties(validated, list(SNAPSHOT_PROPS), timeout=2.0)
        return {
            "ok": bool(res["values"]),
            "action": "snapshot",
            "socket_path": validated,
            "properties": res["values"],
            **({"errors": res["errors"]} if res["errors"] else {}),
        }
    except OSError as exc:
        return {"ok": False, "action": "snapshot", "socket_path": validated, "error": str(exc)}
