import io
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor

os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
sys.dont_write_bytecode = True

# ANSI Color Codes
GREEN = "\033[92m"
RED = "\033[91m"
YELLOW = "\033[93m"
CYAN = "\033[96m"
BOLD = "\033[1m"
RESET = "\033[0m"

TESTING_TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(TESTING_TOOLS_DIR)
if TESTING_TOOLS_DIR not in sys.path:
    sys.path.insert(0, TESTING_TOOLS_DIR)

import file_size_budget  # noqa: E402
import linters  # noqa: E402

SKIP_DIRS = linters.SKIP_DIRS
_is_silent_pass = linters._is_silent_pass

CONTRACT_SYNC_TIMEOUT = 30
JS_TEST_TIMEOUT = 60
JS_SYNTAX_TIMEOUT = linters.JS_SYNTAX_TIMEOUT
LINTER_TIMEOUT = linters.LINTER_TIMEOUT
PYRIGHT_TIMEOUT = linters.PYRIGHT_TIMEOUT
PY_WORKER_TIMEOUT = 120


class ConciseTestResult(unittest.TestResult):
    """Quiet on success, immediately verbose on any failure or error."""

    def __init__(self, verbose=False):
        super().__init__()
        self.verbose = verbose
        self.passed = 0
        self._stdout_buffer = io.StringIO()
        self._stderr_buffer = io.StringIO()
        self._orig_stdout = None
        self._orig_stderr = None

    def startTest(self, test):
        super().startTest(test)
        if not self.verbose:
            self._orig_stdout = sys.stdout
            self._orig_stderr = sys.stderr
            self._stdout_buffer = io.StringIO()
            self._stderr_buffer = io.StringIO()
            sys.stdout = self._stdout_buffer
            sys.stderr = self._stderr_buffer

    def _restore_streams(self):
        if self._orig_stdout is not None:
            sys.stdout = self._orig_stdout
            sys.stderr = self._orig_stderr
            self._orig_stdout = None
            self._orig_stderr = None

    def stopTest(self, test):
        self._restore_streams()
        super().stopTest(test)

    def addSuccess(self, test):
        self._restore_streams()
        super().addSuccess(test)
        self.passed += 1
        if self.verbose:
            doc = test.shortDescription()
            desc = f" - {doc}" if doc else ""
            method_name = getattr(test, "_testMethodName", str(test))
            class_name = test.__class__.__name__
            print(f"    {GREEN}✅ {class_name}.{method_name}{RESET}{desc}")

    def _dump_captured(self):
        out = self._stdout_buffer.getvalue().strip()
        err = self._stderr_buffer.getvalue().strip()
        if out:
            print(f"    --- Captured stdout ---\n{out}")
        if err:
            print(f"    --- Captured stderr ---\n{err}")

    def addFailure(self, test, err):
        self._restore_streams()
        super().addFailure(test, err)
        print(f"\n{RED}{BOLD}  ❌ FAIL: {test}{RESET}")
        self._dump_captured()
        print(f"{RED}{self.failures[-1][1]}{RESET}")

    def addError(self, test, err):
        self._restore_streams()
        super().addError(test, err)
        print(f"\n{YELLOW}{BOLD}  ⚠️  ERROR: {test}{RESET}")
        self._dump_captured()
        print(f"{YELLOW}{self.errors[-1][1]}{RESET}")


def run_python_batch(name, pattern, verbose=False, test_filter=None):
    """Runs a subset of Python tests quietly on success, showing immediate tracebacks on failure."""
    t0 = time.time()
    loader = unittest.TestLoader()
    if test_filter:
        pat = test_filter if "*" in test_filter else f"*{test_filter}*"
        loader.testNamePatterns = [pat]
    start_dir = os.path.join(TESTING_TOOLS_DIR, "scripts")

    if isinstance(pattern, list):
        suite = unittest.TestSuite()
        for p in pattern:
            suite.addTests(loader.discover(start_dir, pattern=p))
    else:
        suite = loader.discover(start_dir, pattern=pattern)

    total = suite.countTestCases()
    if total == 0:
        print(f"  {RED}{BOLD}❌ {name}: 0 tests found{RESET}")
        return False, 0, 0

    result = ConciseTestResult(verbose=verbose)
    suite.run(result)
    elapsed = time.time() - t0

    if result.wasSuccessful():
        if verbose:
            print(f"  {GREEN}✅ {name}: {result.passed}/{total} passed ({elapsed:.1f}s){RESET}")
        return True, result.passed, total
    failed = len(result.failures) + len(result.errors)
    print(f"\n  {RED}{BOLD}❌ {name}: {result.passed}/{total} passed, {failed} failed ({elapsed:.1f}s){RESET}")
    return False, result.passed, total


def _sync_bridge_contract():
    """Synchronizes bridge_contract.js from Python models with a bounded timeout."""
    try:
        subprocess.run(
            [sys.executable, "-B", os.path.join(TESTING_TOOLS_DIR, "generate_bridge_contract.py")],
            check=True,
            capture_output=True,
            text=True,
            timeout=CONTRACT_SYNC_TIMEOUT,
        )
        return True
    except subprocess.TimeoutExpired:
        print(f"  {RED}{BOLD}❌ Contract Sync TIMED OUT after {CONTRACT_SYNC_TIMEOUT}s.{RESET}")
        return False
    except subprocess.CalledProcessError as e:
        print(f"  {RED}{BOLD}❌ Contract Sync FAILED:{RESET}\n{RED}{e.stderr or e.stdout}{RESET}")
        return False


def run_js_batch(verbose=False, sync_contract=True):
    """Runs contract sync (optional) and JS unit tests in parallel."""
    if sync_contract and not _sync_bridge_contract():
        return False, 0, 1

    try:
        subprocess.run(["node", "--version"], capture_output=True, check=True, timeout=15)
    except (subprocess.CalledProcessError, FileNotFoundError, subprocess.TimeoutExpired):
        print(f"  {RED}{BOLD}❌ Required tool 'node' is not installed; cannot run JS tests.{RESET}")
        return False, 0, 0

    scripts_dir = os.path.join(TESTING_TOOLS_DIR, "scripts")
    js_tests = sorted(f for f in os.listdir(scripts_dir) if f.startswith("test_") and f.endswith(".js"))

    def _run_one_js_test(test_file):
        js_test_path = os.path.join(scripts_dir, test_file)
        try:
            res = subprocess.run(
                ["node", js_test_path],
                capture_output=True,
                text=True,
                timeout=JS_TEST_TIMEOUT,
            )
            return test_file, res, None
        except subprocess.TimeoutExpired:
            return test_file, None, f"Timed out after {JS_TEST_TIMEOUT}s"

    max_js_workers = min(len(js_tests), os.cpu_count() or 4) if js_tests else 1
    with ThreadPoolExecutor(max_workers=max_js_workers) as pool:
        js_results = list(pool.map(_run_one_js_test, js_tests))

    all_ok = True
    js_passed = 0
    for test_file, result, timeout_err in js_results:
        if timeout_err is not None:
            print(f"\n  {RED}{BOLD}❌ JS Test TIMED OUT: {test_file} ({timeout_err}){RESET}")
            all_ok = False
        elif result.returncode == 0:
            js_passed += 1
            if verbose:
                print(f"    {GREEN}✅ {test_file}{RESET}")
                if result.stdout.strip():
                    for line in result.stdout.strip().splitlines():
                        if line.strip():
                            print(f"       {CYAN}•{RESET} {line.strip()}")
        else:
            print(f"\n  {RED}{BOLD}❌ JS Test FAILED: {test_file}{RESET}")
            if result.stdout:
                print(f"{RED}{result.stdout.strip()}{RESET}")
            if result.stderr:
                print(f"{RED}{result.stderr.strip()}{RESET}")
            all_ok = False

    if js_passed != len(js_tests) or verbose:
        status_icon = f"{GREEN}✅" if js_passed == len(js_tests) else f"{RED}{BOLD}❌"
        print(f"  {status_icon} JS Unit Tests: {js_passed}/{len(js_tests)} passed{RESET}")

    return all_ok, js_passed, len(js_tests)


def _format_diag_line(diag):
    parts = []
    if diag.get("file"):
        loc = f"{diag['file']}:{diag['line']}" if diag.get("line") else diag["file"]
        parts.append(loc)
    if diag.get("rule"):
        parts.append(f"[{diag['rule']}]")
    if diag.get("message"):
        parts.append(str(diag["message"]))
    return " ".join(parts) or str(diag)


def _print_linter_results(lint_res, verbose=False):
    labels = {
        "js_syntax": "JS Syntax & AST Gate",
        "python_ast": "Python AST Gate",
        "ruff": "Ruff Linter",
        "biome": "Biome Linter",
        "luac": "Lua Syntax Check (luac -p)",
        "luacheck": "Luacheck",
        "shellcheck": "ShellCheck",
        "pyright": "Pyright Type Check",
    }
    linter_map = lint_res.get("linters", {})
    for key in ("js_syntax", "python_ast", "ruff", "biome", "luac", "luacheck", "shellcheck", "pyright"):
        res = linter_map.get(key)
        if not isinstance(res, dict):
            continue
        label = labels[key]
        if res.get("skipped"):
            if verbose:
                print(f"  {YELLOW}⚠️  {label}: skipped ({res.get('reason', 'unavailable')}){RESET}")
            continue
        if res.get("ok"):
            if verbose:
                checked = res.get("files_checked")
                detail = f" ({checked}/{checked} files)" if checked is not None else ""
                print(f"  {GREEN}✅ {label}: Clean{detail}{RESET}")
            continue
        if res.get("missing"):
            print(f"  {RED}{BOLD}❌ {res.get('error', f'{label} is not installed')}{RESET}")
            continue
        print(f"\n  {RED}{BOLD}❌ {label} violations detected:{RESET}")
        for diag in res.get("diagnostics", []):
            print(f"{RED}    {_format_diag_line(diag)}{RESET}")
        if res.get("truncated"):
            print(f"{RED}    ... (truncated; {res.get('errors')} total errors){RESET}")

    budget_res = linter_map.get("file_size_budget")
    if isinstance(budget_res, dict):
        if not budget_res.get("ok"):
            print(f"\n  {RED}{BOLD}❌ File-size budget violations detected:{RESET}")
            print(f"{RED}{file_size_budget.format_report(budget_res)}{RESET}")
        else:
            if budget_res.get("hints"):
                print(f"  {YELLOW}💡 File-size allowlist hints:{RESET}")
                for hint in budget_res["hints"]:
                    print(f"    {YELLOW}- {hint['message']}{RESET}")
            if verbose:
                w_cnt = len(budget_res.get("warned", []))
                a_cnt = len(budget_res.get("allowlisted", []))
                print(
                    f"  {GREEN}✅ File-size budget: Clean "
                    f"({budget_res.get('checked', 0)} files, {w_cnt} warn, {a_cnt} allowlisted){RESET}"
                )


def discover_python_test_files():
    """Auto-discovers test_*.py modules in testing_tools/scripts/ in deterministic sorted order."""
    scripts_dir = os.path.join(TESTING_TOOLS_DIR, "scripts")
    if not os.path.isdir(scripts_dir):
        return []
    return sorted(f for f in os.listdir(scripts_dir) if f.startswith("test_") and f.endswith(".py"))


_WORKER_RESULT_PREFIX = "__WORKER_RESULT__:"


def _build_worker_env(worker_tmp):
    """Creates an isolated subprocess environment so Python workers never touch live DATA_DIR."""
    xdg_data = os.path.join(worker_tmp, "xdg_data")
    xdg_runtime = os.path.join(worker_tmp, "xdg_runtime")
    appdata = os.path.join(worker_tmp, "appdata")
    localappdata = os.path.join(worker_tmp, "localappdata")
    tmp_sub = os.path.join(worker_tmp, "tmp")
    os.makedirs(xdg_data, exist_ok=True)
    os.makedirs(xdg_runtime, mode=0o700, exist_ok=True)
    os.makedirs(appdata, exist_ok=True)
    os.makedirs(localappdata, exist_ok=True)
    os.makedirs(tmp_sub, exist_ok=True)

    env = os.environ.copy()
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["XDG_DATA_HOME"] = xdg_data
    env["HOME"] = worker_tmp
    env["APPDATA"] = appdata
    env["LOCALAPPDATA"] = localappdata
    env["USERPROFILE"] = worker_tmp
    env["XDG_RUNTIME_DIR"] = xdg_runtime
    env["TMPDIR"] = tmp_sub
    env["TEMP"] = tmp_sub
    env["TMP"] = tmp_sub
    return env


def _run_python_worker(test_file, verbose=False):
    """Runs a single Python test module in an isolated subprocess for parallel execution."""
    rel_suite = os.path.relpath(os.path.abspath(__file__), PROJECT_ROOT)
    cmd = [sys.executable, "-B", rel_suite, "--worker", test_file]
    if verbose:
        cmd.append("--verbose")
    with tempfile.TemporaryDirectory(prefix="mpv_pyworker_") as worker_tmp:
        env = _build_worker_env(worker_tmp)
        try:
            proc = subprocess.run(
                cmd,
                cwd=PROJECT_ROOT,
                env=env,
                capture_output=True,
                text=True,
                timeout=PY_WORKER_TIMEOUT,
            )
        except subprocess.TimeoutExpired:
            msg = f"  {RED}{BOLD}❌ Python worker TIMED OUT after {PY_WORKER_TIMEOUT}s: {test_file}{RESET}"
            return test_file, False, 0, 0, msg, ""

    ok = proc.returncode == 0
    passed = 0
    total = 0
    output_lines = []
    for line in proc.stdout.splitlines():
        if line.startswith(_WORKER_RESULT_PREFIX):
            try:
                payload = json.loads(line[len(_WORKER_RESULT_PREFIX) :])
                ok = ok and bool(payload.get("ok", False))
                passed = int(payload.get("passed", 0))
                total = int(payload.get("total", 0))
            except (ValueError, TypeError) as e:
                output_lines.append(f"Worker result parse error for {test_file}: {e}")
                ok = False
        else:
            output_lines.append(line)

    return test_file, ok, passed, total, "\n".join(output_lines).strip(), proc.stderr.strip()


def run_all_tests(verbose=False):
    """Main entry point running Python tests, JS tests, and all linters concurrently."""
    t_start = time.time()

    # Sync bridge_contract.js before spawning concurrent workers & linters to avoid write/read races
    if not _sync_bridge_contract():
        elapsed = time.time() - t_start
        print(f"\n{RED}{BOLD}🛑 Suite failed (contract sync failed) in {elapsed:.1f}s{RESET}")
        return False

    python_test_files = discover_python_test_files()
    max_workers = max(6, min(len(python_test_files) + 10, (os.cpu_count() or 4) * 2))
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        py_futures = [pool.submit(_run_python_worker, tf, verbose) for tf in python_test_files]
        js_future = pool.submit(run_js_batch, verbose, False)
        linter_futures = linters.submit_all_linters(pool, PROJECT_ROOT, TESTING_TOOLS_DIR, include_budget=True)

        js_ok, js_pass, js_total = js_future.result()
        lint_res = linters.collect_linter_futures(linter_futures)
        py_results = [f.result() for f in py_futures]

    _print_linter_results(lint_res, verbose=verbose)

    py_all_ok = True
    py_pass = 0
    py_total = 0
    for _test_file, ok, passed, total, stdout_text, stderr_text in py_results:
        py_pass += passed
        py_total += total
        if not ok:
            py_all_ok = False
        if stdout_text and (verbose or not ok):
            print(stdout_text)
        if stderr_text and not ok:
            print(stderr_text, file=sys.stderr)

    syntax_ok = int(lint_res["linters"].get("js_syntax", {}).get("files_ok", 0))
    py_ok = int(lint_res["linters"].get("python_ast", {}).get("files_ok", 0))
    total_pass = py_pass + js_pass
    total_tests = py_total + js_total
    elapsed = time.time() - t_start
    all_ok = py_all_ok and js_ok and lint_res["ok"]

    if all_ok:
        print(
            f"{GREEN}{BOLD}✨ Ran all tests and all passed "
            f"({total_pass}/{total_tests} tests, {syntax_ok} JS syntax OK, {py_ok} Python static OK) "
            f"in {elapsed:.1f}s{RESET}"
        )
    else:
        print(f"\n{RED}{BOLD}🛑 Suite failed ({total_pass}/{total_tests} tests passed) in {elapsed:.1f}s{RESET}")

    return all_ok


def start_watch_mode():
    """Monitors files and re-runs tests on change."""
    try:
        from watchdog.events import FileSystemEventHandler  # type: ignore[import-not-found]
        from watchdog.observers import Observer  # type: ignore[import-not-found]
    except ImportError:
        print(f"{RED}❌ Error: 'watchdog' package required for watch mode.{RESET}")
        print("   Install it with: pip install watchdog")
        return

    import generate_js

    generated_ignore_paths = {
        os.path.normpath(os.path.join(TESTING_TOOLS_DIR, "scripts", "bridge_contract.js")),
        *(os.path.normpath(os.path.join(PROJECT_ROOT, cfg["target"])) for cfg in generate_js.CONFIG),
    }

    watched_exts = (".py", ".js", ".lua", ".sh", ".html", ".css", ".json")

    class TestWatchHandler(FileSystemEventHandler):
        def __init__(self):
            self.last_run = 0.0
            self.cooldown = 2.0

        def _handle_path(self, raw_path):
            src_path = os.path.normpath(os.path.abspath(str(raw_path)))
            if src_path in generated_ignore_paths:
                return
            try:
                rel_path = os.path.relpath(src_path, PROJECT_ROOT)
            except ValueError:
                return
            if any(part in SKIP_DIRS for part in rel_path.split(os.sep)):
                return
            if not src_path.endswith(watched_exts):
                return
            if time.time() - self.last_run < self.cooldown:
                return
            print(f"\n{YELLOW}🔄 Change detected in {rel_path}. Re-running tests...{RESET}")
            self.last_run = time.time()
            if src_path.endswith(".module.js"):
                try:
                    subprocess.run(
                        [sys.executable, "-B", os.path.join(TESTING_TOOLS_DIR, "generate_js.py")],
                        check=True,
                        capture_output=True,
                        text=True,
                        timeout=CONTRACT_SYNC_TIMEOUT,
                    )
                except subprocess.TimeoutExpired:
                    print(f"  {RED}{BOLD}❌ JS Build TIMED OUT after {CONTRACT_SYNC_TIMEOUT}s.{RESET}")
                    self.last_run = time.time()
                    return
                except subprocess.CalledProcessError as e:
                    print(f"  {RED}{BOLD}❌ JS Build FAILED:{RESET}\n{RED}{e.stderr or e.stdout}{RESET}")
                    self.last_run = time.time()
                    return
            run_all_tests()
            self.last_run = time.time()

        def on_modified(self, event):
            if not event.is_directory:
                self._handle_path(event.src_path)

        def on_created(self, event):
            if not event.is_directory:
                self._handle_path(event.src_path)

        def on_moved(self, event):
            if not event.is_directory:
                self._handle_path(event.dest_path)

    event_handler = TestWatchHandler()
    observer = Observer()
    observer.schedule(event_handler, PROJECT_ROOT, recursive=True)

    print(f"\n{CYAN}👀 Watch mode active. Monitoring {PROJECT_ROOT}... (Ctrl+C to stop){RESET}")
    run_all_tests()

    observer.start()
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        observer.stop()
    observer.join()


if __name__ == "__main__":
    verbose = "--verbose" in sys.argv or "-v" in sys.argv
    if "--worker" in sys.argv:
        idx = sys.argv.index("--worker")
        if idx + 1 >= len(sys.argv):
            print("Missing test file argument for --worker", file=sys.stderr)
            sys.exit(2)
        target_file = sys.argv[idx + 1]
        test_filter = None
        for flag in ("--filter", "-k"):
            if flag in sys.argv:
                f_idx = sys.argv.index(flag)
                if f_idx + 1 < len(sys.argv):
                    test_filter = sys.argv[f_idx + 1]
                break
        ok, passed, total = run_python_batch(target_file, target_file, verbose=verbose, test_filter=test_filter)
        print(f"{_WORKER_RESULT_PREFIX}{json.dumps({'ok': ok, 'passed': passed, 'total': total})}")
        sys.exit(0 if ok else 1)
    elif "--watch" in sys.argv:
        start_watch_mode()
    else:
        sys.exit(0 if run_all_tests(verbose=verbose) else 1)
