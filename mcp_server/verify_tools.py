"""Verification, build, lint, fix, and targeted test MCP tools."""

import json
import os
import re
import shutil
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from typing import Any

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

import common

common._ensure_repo_on_path()
from testing_tools import linters  # noqa: E402

SAFE_TARGET_RE = re.compile(r"^test_[A-Za-z0-9_.-]+\.(py|js)$")
MAX_TARGETED_FILES = 12
MAX_FILTER_LEN = 200


def _lint_ruff() -> dict[str, Any]:
    return linters.lint_ruff(repo_root=common.REPO_ROOT, testing_tools_dir=common.TESTING_TOOLS_DIR)


def _lint_biome() -> dict[str, Any]:
    return linters.lint_biome(repo_root=common.REPO_ROOT, testing_tools_dir=common.TESTING_TOOLS_DIR)


def _lint_pyright() -> dict[str, Any]:
    return linters.lint_pyright(repo_root=common.REPO_ROOT, testing_tools_dir=common.TESTING_TOOLS_DIR)


def _lint_python_ast() -> dict[str, Any]:
    return linters.lint_python_ast(repo_root=common.REPO_ROOT)


def _lint_js_syntax_and_catches() -> dict[str, Any]:
    return linters.lint_js_syntax_and_catches(repo_root=common.REPO_ROOT)


def _lint_lua() -> dict[str, dict[str, Any]]:
    return linters.lint_lua(repo_root=common.REPO_ROOT, testing_tools_dir=common.TESTING_TOOLS_DIR)


def _lint_shellcheck() -> dict[str, Any]:
    return linters.lint_shellcheck(repo_root=common.REPO_ROOT)


def _lint_file_size_budget() -> dict[str, Any]:
    return linters.lint_file_size_budget(repo_root=common.REPO_ROOT)


def _run_build(sync_contract: bool) -> dict[str, Any]:
    stages: list[dict[str, Any]] = []
    rc, out, err = common._run_cmd(
        [common._python_bin(), "-B", os.path.join(common.TESTING_TOOLS_DIR, "generate_js.py")]
    )
    combined = common._combine_output(out, err)
    stages.append(
        {
            "name": "generate_js",
            "ok": rc == 0,
            **({} if rc == 0 else {"error": common._trim_lines(combined, 20)[0]}),
        }
    )
    if rc != 0:
        return {"ok": False, "mode": "build", "stages": stages}

    if sync_contract:
        rc2, out2, err2 = common._run_cmd(
            [common._python_bin(), "-B", os.path.join(common.TESTING_TOOLS_DIR, "generate_bridge_contract.py")]
        )
        combined2 = common._combine_output(out2, err2)
        stages.append(
            {
                "name": "generate_bridge_contract",
                "ok": rc2 == 0,
                **({} if rc2 == 0 else {"error": common._trim_lines(combined2, 20)[0]}),
            }
        )
        if rc2 != 0:
            return {"ok": False, "mode": "build", "stages": stages}

    return {"ok": True, "mode": "build", "stages": stages}


def _parse_suite_summary(output: str) -> dict[str, Any]:
    m_pass = re.search(r"\((\d+)/(\d+)\s+tests,\s*(\d+)\s+JS syntax OK,\s*(\d+)\s+Python static OK\)", output)
    if m_pass:
        passed, total = int(m_pass.group(1)), int(m_pass.group(2))
        return {
            "passed": passed,
            "failed": total - passed,
            "total": total,
            "js_syntax_ok": int(m_pass.group(3)),
            "py_static_ok": int(m_pass.group(4)),
        }
    m_fail = re.search(r"Suite failed\s*\((\d+)/(\d+)\s+tests passed\)", output)
    if m_fail:
        passed, total = int(m_fail.group(1)), int(m_fail.group(2))
        return {"passed": passed, "failed": total - passed, "total": total}
    return {}


def _run_fix() -> dict[str, Any]:
    build_res = _run_build(sync_contract=True)
    stages: list[dict[str, Any]] = list(build_res["stages"])
    if not build_res["ok"]:
        return {"ok": False, "mode": "fix", "stages": stages}

    ruff_bin = shutil.which("ruff")
    if ruff_bin:
        cfg = os.path.join(common.TESTING_TOOLS_DIR, "pyproject.toml")
        cmd = [ruff_bin, "check", "--fix"]
        if os.path.isfile(cfg):
            cmd.extend(["--config", cfg])
        cmd.append(".")
        rc_rf, out_rf, err_rf = common._run_cmd(cmd)
        combined_rf = common._combine_output(out_rf, err_rf)
        stages.append(
            {
                "name": "ruff_fix",
                "ok": rc_rf == 0,
                **({} if rc_rf == 0 else {"error": common._trim_lines(combined_rf, 20)[0]}),
            }
        )
    else:
        stages.append({"name": "ruff_fix", "ok": False, "missing": True, "error": "Required linter 'ruff' is not installed"})

    rc_v, out_v, err_v = common._run_cmd(
        [common._python_bin(), "-B", os.path.join(common.REPO_ROOT, "verify_changes.py")],
        timeout=180,
    )
    combined = common._combine_output(out_v, err_v)
    verify_stage: dict[str, Any] = {
        "name": "verify_full",
        "ok": rc_v == 0,
        "summary": _parse_suite_summary(combined),
    }
    if rc_v != 0:
        fail_lines, trunc, _ = common._trim_lines(combined, 40)
        verify_stage["failure_lines"] = fail_lines
        verify_stage["truncated"] = trunc
    stages.append(verify_stage)

    all_ok = all(s.get("ok", False) for s in stages)
    return {"ok": all_ok, "mode": "fix", "stages": stages}


def _parse_targets(target: str | None) -> tuple[list[str] | None, str | None]:
    if not target or not isinstance(target, str):
        return None, "target must be a test filename (or comma-separated list) matching test_*.py or test_*.js"
    raw_parts = [part.strip() for part in target.split(",")]
    if not raw_parts or any(not part for part in raw_parts):
        return None, "target must be a test filename (or comma-separated list) matching test_*.py or test_*.js"
    deduped: list[str] = []
    seen: set[str] = set()
    for part in raw_parts:
        if not SAFE_TARGET_RE.match(part) or ".." in part:
            return None, "target must be a test filename (or comma-separated list) matching test_*.py or test_*.js"
        if part not in seen:
            seen.add(part)
            deduped.append(part)
    if len(deduped) > MAX_TARGETED_FILES:
        return None, f"Too many targeted files ({len(deduped)} > {MAX_TARGETED_FILES})"
    for part in deduped:
        script_path = os.path.join(common.TESTING_TOOLS_DIR, "scripts", part)
        if not os.path.isfile(script_path):
            return None, f"Test file not found: testing_tools/scripts/{part}"
    return deduped, None


def _run_one_target(target_name: str, test_filter: str | None = None) -> dict[str, Any]:
    script_path = os.path.join(common.TESTING_TOOLS_DIR, "scripts", target_name)
    if target_name.endswith(".py"):
        common._ensure_repo_on_path()
        from testing_tools import run_suite

        cmd = [common._python_bin(), "-B", os.path.join(common.TESTING_TOOLS_DIR, "run_suite.py"), "--worker", target_name]
        if test_filter:
            cmd.extend(["--filter", test_filter])
        with tempfile.TemporaryDirectory(prefix="mpv_pytarget_") as worker_tmp:
            worker_env = run_suite._build_worker_env(worker_tmp)
            worker_env["NO_COLOR"] = "1"
            rc, out, err = common._run_cmd(cmd, env=worker_env)

        worker_info: dict[str, Any] = {}
        cleaned_lines: list[str] = []
        for line in out.splitlines():
            if line.startswith("__WORKER_RESULT__:"):
                try:
                    worker_info = json.loads(line[len("__WORKER_RESULT__:") :])
                except json.JSONDecodeError as exc:
                    common.logger.debug("worker json parse error: %s", exc)
            elif line.strip():
                cleaned_lines.append(line)
        passed = int(worker_info.get("passed", 0))
        total = int(worker_info.get("total", 0))
        ok = rc == 0 and bool(worker_info.get("ok", rc == 0))
        res: dict[str, Any] = {
            "ok": ok,
            "target": target_name,
            "passed": passed,
            "failed": max(0, total - passed),
            "total": total,
        }
        if not ok:
            tail, trunc, _ = common._trim_lines(common._combine_output("\n".join(cleaned_lines), err), 40)
            res["failure_lines"] = tail
            res["truncated"] = trunc
        return res

    node_bin = shutil.which("node")
    if not node_bin:
        return {"ok": False, "target": target_name, "error": "node executable not found"}
    rc, out, err = common._run_cmd([node_bin, script_path])
    res = {"ok": rc == 0, "target": target_name}
    if rc != 0:
        tail, trunc, _ = common._trim_lines(common._combine_output(out, err), 40)
        res["failure_lines"] = tail
        res["truncated"] = trunc
    return res


def _run_targeted(target: str | None, test_filter: str | None = None) -> dict[str, Any]:
    targets, err = _parse_targets(target)
    if err or not targets:
        return {"ok": False, "mode": "targeted", "error": err}

    clean_filter: str | None = None
    if test_filter is not None:
        if not isinstance(test_filter, str) or not test_filter.strip() or "\x00" in test_filter or len(test_filter) > MAX_FILTER_LEN:
            return {"ok": False, "mode": "targeted", "error": "test_filter must be a non-empty string (<= 200 chars)"}
        clean_filter = test_filter.strip()

    if len(targets) == 1:
        single = _run_one_target(targets[0], test_filter=clean_filter)
        out: dict[str, Any] = {"ok": single["ok"], "mode": "targeted", **single}
        if clean_filter:
            out["test_filter"] = clean_filter
        return out

    max_workers = min(len(targets), max(2, os.cpu_count() or 4))
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        results = list(pool.map(lambda t: _run_one_target(t, test_filter=clean_filter), targets))

    all_ok = all(r.get("ok", False) for r in results)
    total_passed = sum(int(r.get("passed", 1 if r.get("ok") else 0)) for r in results)
    total_tests = sum(int(r.get("total", 1)) for r in results)
    res_multi: dict[str, Any] = {
        "ok": all_ok,
        "mode": "targeted",
        "targets": targets,
        "passed": total_passed,
        "failed": max(0, total_tests - total_passed),
        "total": total_tests,
        "results": results,
    }
    if clean_filter:
        res_multi["test_filter"] = clean_filter
    return res_multi


def verify_repo(
    mode: str = "full",
    target: str | None = None,
    sync_contract: bool = False,
    test_filter: str | None = None,
) -> dict[str, Any]:
    allowed = {"build", "lint", "test", "targeted", "fix", "full"}
    if mode not in allowed:
        return {"ok": False, "error": f"Invalid mode '{mode}'. Allowed: {sorted(allowed)}"}

    try:
        if mode == "build":
            return _run_build(sync_contract=sync_contract)

        if mode == "fix":
            return _run_fix()

        if mode == "lint":
            lint_res = linters.run_all_linters(
                repo_root=common.REPO_ROOT,
                testing_tools_dir=common.TESTING_TOOLS_DIR,
                include_budget=True,
            )
            return {"ok": lint_res["ok"], "mode": "lint", "linters": lint_res["linters"]}

        if mode == "targeted":
            return _run_targeted(target=target, test_filter=test_filter)

        script = (
            os.path.join(common.REPO_ROOT, "verify_changes.py")
            if mode == "full"
            else os.path.join(common.TESTING_TOOLS_DIR, "run_suite.py")
        )
        rc, out, err = common._run_cmd([common._python_bin(), "-B", script], timeout=180)
        combined = common._combine_output(out, err)
        summary = _parse_suite_summary(combined)
        result: dict[str, Any] = {"ok": rc == 0, "mode": mode, "summary": summary}
        if rc != 0:
            fail_lines, trunc, _ = common._trim_lines(combined, 40)
            result["failure_lines"] = fail_lines
            result["truncated"] = trunc
        return result
    finally:
        common._ensure_repo_on_path()
        import verify_changes

        verify_changes.cleanup_repo_pycache(common.REPO_ROOT)
