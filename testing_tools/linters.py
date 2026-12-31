"""Shared static analysis and linter orchestration for run_suite.py and MCP verify_repo."""

import ast
import json
import logging
import os
import re
import shutil
import signal
import subprocess
import sys
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any, Callable

os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
sys.dont_write_bytecode = True

logger = logging.getLogger("mpv_linters")

TESTING_TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(TESTING_TOOLS_DIR)

ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
JS_EMPTY_CATCH_RE = re.compile(r"catch\s*(?:\([^)]*\))?\s*\{(?:\s|//[^\n]*|/\*[\s\S]*?\*/)*\}")
SKIP_DIRS = {
    ".git", "__pycache__", "node_modules", ".venv",
    "yt-tools-legacy", "yt-tools-standalone", "mpv-playlist-organizer-release",
}

JS_SYNTAX_TIMEOUT = 30
LINTER_TIMEOUT = 60
PYRIGHT_TIMEOUT = 120


def strip_ansi(text: str) -> str:
    return ANSI_RE.sub("", text or "")


def _combine_output(out: str, err: str) -> str:
    return "\n".join(part.strip() for part in (out, err) if part and part.strip())


def _cap_diags(diags: list[dict[str, Any]], cap: int = 25) -> tuple[list[dict[str, Any]], bool]:
    return (diags[:cap], True) if len(diags) > cap else (diags, False)


def _repo_env() -> dict[str, str]:
    env = os.environ.copy()
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["NO_COLOR"] = "1"
    return env


def _kill_proc(proc: subprocess.Popen[str]) -> None:
    if os.name != "nt":
        try:
            os.killpg(proc.pid, signal.SIGKILL)
            return
        except OSError as exc:
            logger.debug("killpg failed for pid %s: %s", proc.pid, exc)
    try:
        proc.kill()
    except OSError as exc:
        logger.debug("proc.kill failed for pid %s: %s", proc.pid, exc)


def _run_cmd(cmd: list[str], cwd: str = PROJECT_ROOT, timeout: int = LINTER_TIMEOUT) -> tuple[int, str, str]:
    kwargs: dict[str, Any] = {"cwd": cwd, "env": _repo_env(), "stdout": subprocess.PIPE, "stderr": subprocess.PIPE, "text": True}
    if os.name != "nt":
        kwargs["start_new_session"] = True
    try:
        proc = subprocess.Popen(cmd, **kwargs)
    except OSError as exc:
        return -1, "", strip_ansi(f"Failed to execute {cmd[0] if cmd else ''}: {exc}")

    try:
        out_raw, err_raw = proc.communicate(timeout=timeout)
        return proc.returncode, strip_ansi(out_raw), strip_ansi(err_raw)
    except subprocess.TimeoutExpired:
        _kill_proc(proc)
        try:
            out_raw, err_raw = proc.communicate(timeout=5)
        except (subprocess.TimeoutExpired, OSError) as exc:
            logger.debug("post-kill communicate failed: %s", exc)
            out_raw, err_raw = "", ""
        timeout_msg = f"Command timed out after {timeout}s"
        return -1, strip_ansi(out_raw), strip_ansi(f"{err_raw}\n{timeout_msg}".strip() if err_raw else timeout_msg)


def _walk_files(repo_root: str, suffix: str) -> list[str]:
    found: list[str] = []
    for root_dir, dirs, files in os.walk(repo_root):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for fname in sorted(files):
            if fname.endswith(suffix):
                found.append(os.path.join(root_dir, fname))
    return found


def _json_linter_result(
    tool_name: str,
    out: str,
    err: str,
    extractor: Callable[[Any], list[dict[str, Any]]],
) -> dict[str, Any]:
    diags: list[dict[str, Any]] = []
    try:
        payload = json.loads(out) if out.strip() else []
        diags = extractor(payload)
    except json.JSONDecodeError as exc:
        logger.debug("%s json parse fallback: %s", tool_name, exc)
        diags = [{"message": ln.strip()} for ln in _combine_output(out, err).splitlines() if ln.strip()]
    if not diags and err.strip():
        diags = [{"message": ln.strip()} for ln in err.strip().splitlines() if ln.strip()]
    capped, trunc = _cap_diags(diags)
    return {"ok": False, "errors": max(1, len(diags)), "diagnostics": capped, "truncated": trunc}


def _is_silent_pass(handler_node: ast.ExceptHandler) -> bool:
    """Returns True when an ExceptHandler body only swallows the exception without raising or calling anything."""
    has_raise = any(isinstance(n, ast.Raise) for stmt in handler_node.body for n in ast.walk(stmt))
    has_call = any(isinstance(n, ast.Call) for stmt in handler_node.body for n in ast.walk(stmt))
    if has_raise or has_call:
        return False
    for stmt in handler_node.body:
        if isinstance(stmt, ast.Pass):
            continue
        if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant):
            continue
        return False
    return True


def lint_ruff(repo_root: str = PROJECT_ROOT, testing_tools_dir: str = TESTING_TOOLS_DIR) -> dict[str, Any]:
    bin_path = shutil.which("ruff")
    if not bin_path:
        return {"ok": False, "missing": True, "error": "Required linter 'ruff' is not installed"}
    cfg = os.path.join(testing_tools_dir, "pyproject.toml")
    cmd = [bin_path, "check", "--no-fix", "--output-format", "json", *(["--config", cfg] if os.path.isfile(cfg) else []), "."]
    rc, out, err = _run_cmd(cmd, cwd=repo_root, timeout=LINTER_TIMEOUT)
    if rc == 0:
        return {"ok": True, "errors": 0}
    return _json_linter_result(
        "ruff", out, err,
        lambda items: [
            {"file": os.path.relpath(it.get("filename", ""), repo_root) if it.get("filename") else "",
             "line": (it.get("location") or {}).get("row"), "rule": it.get("code"), "message": it.get("message")}
            for it in (items if isinstance(items, list) else [])
        ],
    )


def lint_biome(repo_root: str = PROJECT_ROOT, testing_tools_dir: str = TESTING_TOOLS_DIR) -> dict[str, Any]:
    bin_path = shutil.which("biome")
    if not bin_path:
        for candidate_root in (repo_root, testing_tools_dir):
            candidate = os.path.join(candidate_root, "node_modules", ".bin", "biome")
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                bin_path = candidate
                break
    if not bin_path:
        return {"ok": False, "missing": True, "error": "Required linter 'biome' is not installed"}
    cfg = os.path.join(testing_tools_dir, "biome.json")
    cmd = [bin_path, "check", "--reporter=json", "--diagnostic-level=error", "--max-diagnostics=50"]
    if os.path.isfile(cfg):
        cmd.extend(["--config-path", cfg])
    cmd.append(".")
    rc, out, err = _run_cmd(cmd, cwd=repo_root, timeout=LINTER_TIMEOUT)
    if rc == 0:
        return {"ok": True, "errors": 0}

    def _extract_biome(payload: Any) -> list[dict[str, Any]]:
        if not isinstance(payload, dict):
            return []
        out_diags: list[dict[str, Any]] = []
        for d in payload.get("diagnostics", []):
            if d.get("severity") not in ("error", "fatal"):
                continue
            path_obj = (d.get("location") or {}).get("path") or {}
            out_diags.append({
                "file": path_obj.get("file") if isinstance(path_obj, dict) else path_obj,
                "rule": d.get("category"),
                "message": d.get("description") or str(d.get("message", "")),
            })
        return out_diags

    return _json_linter_result("biome", out, err, _extract_biome)


def lint_pyright(repo_root: str = PROJECT_ROOT, testing_tools_dir: str = TESTING_TOOLS_DIR) -> dict[str, Any]:
    bin_path = shutil.which("pyright")
    if not bin_path:
        return {"ok": False, "missing": True, "error": "Required linter 'pyright' is not installed"}
    cfg = os.path.join(testing_tools_dir, "pyrightconfig.json")
    cmd = [bin_path, "--outputjson", *(["-p", cfg] if os.path.isfile(cfg) else ["."])]
    rc, out, err = _run_cmd(cmd, cwd=repo_root, timeout=PYRIGHT_TIMEOUT)
    if rc == 0:
        return {"ok": True, "errors": 0}
    return _json_linter_result(
        "pyright", out, err,
        lambda payload: [
            {"file": os.path.relpath(d.get("file", ""), repo_root) if d.get("file") else "",
             "line": ((d.get("range") or {}).get("start") or {}).get("line", 0) + 1,
             "rule": d.get("rule"), "message": d.get("message")}
            for d in (payload.get("generalDiagnostics", []) if isinstance(payload, dict) else [])
            if d.get("severity") == "error"
        ],
    )


def lint_python_ast(repo_root: str = PROJECT_ROOT) -> dict[str, Any]:
    py_files = _walk_files(repo_root, ".py")
    diags: list[dict[str, Any]] = []
    files_ok = 0
    for py_file in py_files:
        rel_name = os.path.relpath(py_file, repo_root)
        try:
            with open(py_file, "r", encoding="utf-8") as fh:
                tree = ast.parse(fh.read(), filename=rel_name)
        except SyntaxError as exc:
            diags.append({"file": rel_name, "line": exc.lineno, "rule": "syntax", "message": str(exc.msg)})
            continue
        except OSError as exc:
            diags.append({"file": rel_name, "rule": "io", "message": str(exc)})
            continue

        file_diags: list[dict[str, Any]] = []
        for node in ast.walk(tree):
            if isinstance(node, ast.ExceptHandler):
                if node.type is None:
                    file_diags.append({"file": rel_name, "line": node.lineno, "rule": "bare_except", "message": "Bare 'except:' found"})
                elif _is_silent_pass(node):
                    exc_type = ast.unparse(node.type) if hasattr(ast, "unparse") else "Exception"
                    file_diags.append({"file": rel_name, "line": node.lineno, "rule": "silent_pass", "message": f"Silent 'except {exc_type}: pass' without logging/raise"})
        if file_diags:
            diags.extend(file_diags)
        else:
            files_ok += 1

    if not diags:
        return {"ok": True, "errors": 0, "files_checked": len(py_files), "files_ok": files_ok}
    capped, trunc = _cap_diags(diags)
    return {"ok": False, "errors": len(diags), "files_checked": len(py_files), "files_ok": files_ok, "diagnostics": capped, "truncated": trunc}


def lint_js_syntax_and_catches(repo_root: str = PROJECT_ROOT) -> dict[str, Any]:
    node_bin = shutil.which("node")
    if not node_bin:
        return {"ok": False, "missing": True, "error": "Required tool 'node' is not installed"}
    js_files = _walk_files(repo_root, ".js")

    def _check_one(js_file: str) -> list[dict[str, Any]]:
        rel_name = os.path.relpath(js_file, repo_root)
        file_diags: list[dict[str, Any]] = []
        rc, out, err = _run_cmd([node_bin, "--check", js_file], cwd=repo_root, timeout=JS_SYNTAX_TIMEOUT)
        if rc != 0:
            file_diags.append({"file": rel_name, "rule": "js_syntax", "message": _combine_output(out, err) or f"node --check exited with {rc}"})
        try:
            with open(js_file, "r", encoding="utf-8") as fh:
                js_content = fh.read()
            for match in JS_EMPTY_CATCH_RE.finditer(js_content):
                file_diags.append({"file": rel_name, "line": js_content.count("\n", 0, match.start()) + 1, "rule": "empty_catch", "message": "Silent empty/comment-only catch block found"})
        except OSError as exc:
            file_diags.append({"file": rel_name, "rule": "io", "message": str(exc)})
        return file_diags

    diags: list[dict[str, Any]] = []
    files_ok = 0
    if js_files:
        with ThreadPoolExecutor(max_workers=min(len(js_files), max(4, os.cpu_count() or 4))) as pool:
            for item_diags in pool.map(_check_one, js_files):
                if item_diags:
                    diags.extend(item_diags)
                else:
                    files_ok += 1

    if not diags:
        return {"ok": True, "errors": 0, "files_checked": len(js_files), "files_ok": files_ok}
    capped, trunc = _cap_diags(diags)
    return {"ok": False, "errors": len(diags), "files_checked": len(js_files), "files_ok": files_ok, "diagnostics": capped, "truncated": trunc}


def _lua_files(repo_root: str) -> list[str]:
    lua_dir = os.path.join(repo_root, "mpv_scripts")
    return sorted(os.path.join(lua_dir, f) for f in os.listdir(lua_dir) if f.endswith(".lua")) if os.path.isdir(lua_dir) else []


def lint_luac(repo_root: str = PROJECT_ROOT) -> dict[str, Any]:
    lua_files, luac_bin = _lua_files(repo_root), shutil.which("luac")
    if not luac_bin or not lua_files:
        return {"ok": True, "skipped": True, "reason": "not_installed_or_no_files"}
    diags = []
    for lf in lua_files:
        rc, out, err = _run_cmd([luac_bin, "-p", lf], cwd=repo_root, timeout=LINTER_TIMEOUT)
        if rc != 0:
            diags.append({"file": os.path.relpath(lf, repo_root), "message": _combine_output(out, err)})
    if not diags:
        return {"ok": True, "errors": 0, "files_checked": len(lua_files)}
    capped, trunc = _cap_diags(diags)
    return {"ok": False, "errors": len(diags), "diagnostics": capped, "truncated": trunc}


def lint_luacheck(repo_root: str = PROJECT_ROOT, testing_tools_dir: str = TESTING_TOOLS_DIR) -> dict[str, Any]:
    lua_files, luacheck_bin = _lua_files(repo_root), shutil.which("luacheck")
    if not luacheck_bin or not lua_files:
        return {"ok": True, "skipped": True, "reason": "not_installed_or_no_files"}
    cfg = os.path.join(testing_tools_dir, ".luacheckrc")
    cmd = [luacheck_bin, "--no-color", *(["--config", cfg] if os.path.isfile(cfg) else []), *lua_files]
    rc, out, err = _run_cmd(cmd, cwd=repo_root, timeout=LINTER_TIMEOUT)
    if rc == 0:
        return {"ok": True, "errors": 0, "files_checked": len(lua_files)}
    diags = [{"message": ln.strip()} for ln in _combine_output(out, err).splitlines() if ln.strip() and not ln.startswith("Total:")]
    capped, trunc = _cap_diags(diags)
    return {"ok": False, "errors": max(1, len(diags)), "diagnostics": capped, "truncated": trunc}


def lint_lua(repo_root: str = PROJECT_ROOT, testing_tools_dir: str = TESTING_TOOLS_DIR) -> dict[str, dict[str, Any]]:
    return {"luac": lint_luac(repo_root=repo_root), "luacheck": lint_luacheck(repo_root=repo_root, testing_tools_dir=testing_tools_dir)}


def lint_shellcheck(repo_root: str = PROJECT_ROOT) -> dict[str, Any]:
    bin_path = shutil.which("shellcheck")
    if not bin_path:
        return {"ok": True, "skipped": True, "reason": "not_installed"}
    sh_files = _walk_files(repo_root, ".sh")
    if not sh_files:
        return {"ok": True, "errors": 0, "files_checked": 0}
    rc, out, err = _run_cmd([bin_path, "-f", "json", *sh_files], cwd=repo_root, timeout=LINTER_TIMEOUT)
    if rc == 0:
        return {"ok": True, "errors": 0, "files_checked": len(sh_files)}
    return _json_linter_result(
        "shellcheck", out, err,
        lambda items: [
            {"file": os.path.relpath(it.get("file", ""), repo_root) if it.get("file") else "",
             "line": it.get("line"), "rule": f"SC{it.get('code')}", "message": it.get("message")}
            for it in (items if isinstance(items, list) else [])
        ],
    )


def lint_file_size_budget(repo_root: str = PROJECT_ROOT) -> dict[str, Any]:
    if repo_root not in sys.path:
        sys.path.insert(0, repo_root)
    from testing_tools import file_size_budget

    return file_size_budget.evaluate_file_size_budget(repo_root)


def submit_all_linters(
    pool: ThreadPoolExecutor,
    repo_root: str = PROJECT_ROOT,
    testing_tools_dir: str = TESTING_TOOLS_DIR,
    include_budget: bool = True,
) -> dict[str, Future[Any]]:
    """Dispatches all static checks & linters onto the provided ThreadPoolExecutor."""
    futures: dict[str, Future[Any]] = {
        "ruff": pool.submit(lint_ruff, repo_root, testing_tools_dir),
        "biome": pool.submit(lint_biome, repo_root, testing_tools_dir),
        "pyright": pool.submit(lint_pyright, repo_root, testing_tools_dir),
        "python_ast": pool.submit(lint_python_ast, repo_root),
        "js_syntax": pool.submit(lint_js_syntax_and_catches, repo_root),
        "luac": pool.submit(lint_luac, repo_root),
        "luacheck": pool.submit(lint_luacheck, repo_root, testing_tools_dir),
        "shellcheck": pool.submit(lint_shellcheck, repo_root),
    }
    if include_budget:
        futures["file_size_budget"] = pool.submit(lint_file_size_budget, repo_root)
    return futures


def collect_linter_futures(futures: dict[str, Future[Any]]) -> dict[str, Any]:
    linters_out = {name: fut.result() for name, fut in futures.items()}
    return {"ok": all(v.get("ok", False) for v in linters_out.values()), "linters": linters_out}


def run_all_linters(
    repo_root: str = PROJECT_ROOT,
    testing_tools_dir: str = TESTING_TOOLS_DIR,
    include_budget: bool = True,
    max_workers: int | None = None,
) -> dict[str, Any]:
    """Runs all static checks & linters concurrently and returns structured results."""
    workers = max_workers or max(4, min(9, (os.cpu_count() or 4) + 2))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = submit_all_linters(pool, repo_root, testing_tools_dir, include_budget=include_budget)
        return collect_linter_futures(futures)
