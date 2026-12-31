"""Sandboxed native_host.py message simulation MCP tool."""

import json
import os
import sys
from typing import Any

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

import common


def _mask_sim_text(text: str, sim_data_dir: str, sim_tmp_dir: str) -> str:
    masked = common._mask_text(text, data_dir=sim_data_dir)
    if sim_tmp_dir:
        masked = masked.replace(sim_tmp_dir, "<SIM_TMP_DIR>")
    return common.strip_ansi(masked)


def _replace_str_in_obj(obj: Any, old: str, new: str) -> Any:
    if isinstance(obj, str):
        return obj.replace(old, new)
    if isinstance(obj, dict):
        return {k: _replace_str_in_obj(v, old, new) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_replace_str_in_obj(item, old, new) for item in obj]
    return obj


def _redact_sim_obj(obj: Any, sim_data_dir: str, sim_tmp_dir: str) -> Any:
    redacted = common._redact_obj(obj, data_dir=sim_data_dir)
    if sim_tmp_dir:
        return _replace_str_in_obj(redacted, sim_tmp_dir, "<SIM_TMP_DIR>")
    return redacted


def simulate_native_message(
    payload: dict[str, Any] | list[dict[str, Any]] | str,
    seed_state: dict[str, Any] | str | None = None,
    timeout: float = 5.0,
) -> dict[str, Any]:
    parsed = payload
    if isinstance(payload, str):
        try:
            parsed = json.loads(payload)
        except json.JSONDecodeError as exc:
            return {"ok": False, "error": f"Invalid JSON payload: {exc}"}

    parsed_seed: dict[str, Any] | None = None
    if isinstance(seed_state, str):
        stripped_seed = seed_state.strip()
        if stripped_seed:
            try:
                loaded_seed = json.loads(stripped_seed)
            except json.JSONDecodeError as exc:
                return {"ok": False, "error": f"Invalid JSON seed_state: {exc}"}
            if not isinstance(loaded_seed, dict):
                return {"ok": False, "error": "seed_state must be a JSON object when provided"}
            parsed_seed = loaded_seed
    elif seed_state is not None:
        if not isinstance(seed_state, dict):
            return {"ok": False, "error": "seed_state must be a JSON object when provided"}
        parsed_seed = seed_state

    if isinstance(parsed, dict):
        payloads = [parsed]
    elif isinstance(parsed, list) and parsed and all(isinstance(p, dict) for p in parsed):
        payloads = parsed
    else:
        return {"ok": False, "error": "payload must be a JSON object or non-empty list of JSON objects"}

    if len(payloads) > 20:
        return {"ok": False, "error": "Maximum 20 messages per simulation call"}

    common._ensure_repo_on_path()
    from testing_tools import native_host_harness

    try:
        sim_res = native_host_harness.run_native_message_session(
            payloads=payloads,
            seed_state=parsed_seed,
            timeout=timeout,
            project_root=common.REPO_ROOT,
        )
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}

    frames = sim_res["frames"]
    frames_truncated = len(frames) > 50
    redacted_frames = [
        _redact_sim_obj(frame, sim_res["data_dir"], sim_res["tmp_dir"])
        for frame in frames[:50]
    ]

    masked_stderr = _mask_sim_text(sim_res["stderr_raw"], sim_res["data_dir"], sim_res["tmp_dir"])
    stderr_lines, stderr_truncated, _total_err = common._trim_lines(masked_stderr, limit=40)

    return {
        "ok": sim_res["exit_code"] == 0 and not sim_res["timed_out"],
        "exit_code": sim_res["exit_code"],
        "timed_out": sim_res["timed_out"],
        "frames_count": len(frames),
        "frames": redacted_frames,
        "frames_truncated": frames_truncated,
        "stderr": stderr_lines,
        "stderr_truncated": stderr_truncated,
    }
