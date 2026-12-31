---
name: dev-workflow-and-testing
description: >-
  Governs JS ES-module transpilation (`testing_tools/generate_js.py`), the unified verification gate
  (`verify_changes.py`, `testing_tools/run_suite.py`), multi-language linters (Ruff, Pyright, Biome,
  Luacheck, ShellCheck), test authoring (`testing_tools/scripts/`), and static AST exception gates.
  Load whenever editing `utils/*.module.js`, `testing_tools/`, linter configs, or writing tests.
---

# Dev Workflow, Linting & Testing Architecture

> [!IMPORTANT]
> - For the `utils/*.module.js` transpilation table, hand-written vs. generated file inventory, and component reload matrix, see [references/BUILD_AND_RELOAD_MATRIX.md](references/BUILD_AND_RELOAD_MATRIX.md).
> - For `BaseTestCase` fixture boilerplate, JSDOM setup, valid/invalid `try/except` examples, and the risk-area regression matrix, see [references/TEST_PATTERNS_AND_FIXTURES.md](references/TEST_PATTERNS_AND_FIXTURES.md).

---

## 1. Golden Build Rule (`testing_tools/generate_js.py`)
- Chrome Content Scripts cannot import ES Modules directly; `generate_js.py` transpiles shared `utils/*.module.js` sources into namespaced IIFE globals (`window.MPV_INTERNAL`, `window.MPV_SECURITY`), supporting `export { ... };` blocks, single/double quotes + `as` aliases in `import`, multi-line template literals, fail-fast checks on residual top-level `import`/`export`, and atomic `0o644` output permissions (matched in `testing_tools/generate_bridge_contract.py`).
- **Always edit `utils/*.module.js`** for transpiled modules (`SystemLogger`, `anilist_renderer`, `commUtils`, `security`, `nativeConnection`, `MpvInterface`, `domUtils`). Never edit their generated `utils/*.js` outputs directly.
- Fast transpile-only build: `PYTHONDONTWRITEBYTECODE=1 python3 -B testing_tools/generate_js.py` (or `verify_repo(mode="build")`).

---

## 2. Unified Verification Pipeline (`verify_changes.py` & `testing_tools/run_suite.py`)
Run via `verify_repo(mode="build"|"lint"|"test"|"targeted"|"fix"|"full")` or `PYTHONDONTWRITEBYTECODE=1 python3 -B verify_changes.py` (skip for docs-only, `.gitignore`, or read-only tasks):
1. **JS Transpilation (`testing_tools/generate_js.py`):** Rebuilds all transpiled `utils/*.js` targets with `0o644` permissions.
2. **Concurrent Suite (`testing_tools/run_suite.py` & `testing_tools/linters.py`):**
   - Syncs `testing_tools/scripts/bridge_contract.js` via `testing_tools/generate_bridge_contract.py` first to avoid write/read races.
   - Dispatches all three workloads concurrently on one `ThreadPoolExecutor`:
     - **Parallel Python Pool (`discover_python_test_files`):** Auto-discovers and runs all `testing_tools/scripts/test_*.py` modules (including `test_mcp_server.py`) with isolated `XDG_DATA_HOME`/`HOME`/`APPDATA`/`TMPDIR` env vars (`_build_worker_env`), plus optional `--filter`/`-k` support for `--worker`.
     - **Parallel JS Unit Tests (`run_js_batch`):** Auto-discovers and runs `testing_tools/scripts/test_*.js` in Node.
     - **Shared Concurrent Linters (`testing_tools/linters.py:submit_all_linters`):** Runs `node --check` + JS empty/comment-only `catch {}` gate (`JS_EMPTY_CATCH_RE`), Python AST gate (forbidding bare `except:` and silent `except ...: pass` via `_is_silent_pass` walking `handler_node.body`), all installed linters below (excluding `yt-tools-legacy`, `yt-tools-standalone`, `mpv-playlist-organizer-release`, `.venv`, and `mcp_server/.venv`), and the 3-tier file-size budget and ratchet allowlist (`testing_tools/file_size_budget.py:evaluate_file_size_budget` + `testing_tools/file_size_allowlist.json`; Production JS/Py Warn `> 400` / Fail `> 700`, `testing_tools/scripts/` Warn `> 600` / Fail `> 1,000`, CSS/HTML Warn `> 500` / Fail `> 1,000`).
3. **MCP Verification Parity (`mcp_server/verify_tools.py:verify_repo`):** MCP tool implementations are split by domain (`common.py`, `verify_tools.py`, `drift_tools.py`, `ipc_tools.py`, `runtime_tools.py`, `native_sim_tools.py`, `pipeline_tools.py`) behind `mcp_server/tools_impl.py` as a thin re-export facade. `mode="lint"` runs all linters concurrently via `testing_tools/linters.py:run_all_linters` and fails closed (`ok: False`) if required linters (`ruff`, `biome`, `pyright`, `node`) are missing; `mode="full"` delegates to `verify_changes.py` without re-running `file_size_budget`; `mode="targeted"` accepts comma-separated targets matching `^test_.*\.(py|js)$`, optional `test_filter` (`-k`), and isolates `.py` workers with `run_suite._build_worker_env`. `mcp_server/common.py:_resolve_data_dir()` computes `DATA_DIR` purely from environment/platform without importing `file_io` or calling `os.makedirs`. Both `verify_changes.py:main` and `mcp_server/verify_tools.py:verify_repo` automatically run `verify_changes.py:cleanup_repo_pycache` in a `finally` block while `mcp_server/drift_tools.py:check_repo_drift` remains read-only.

---

## 3. Linter Toolchain & Config Invariants

| Domain | Tool | Config | Key Conventions |
| :--- | :--- | :--- | :--- |
| **Python Lint** | `ruff` | `testing_tools/pyproject.toml` | `E, F, W, B`. Ignores `E402` (`sys.dont_write_bytecode = True` before local imports), `E501`, `E701`; `yt-tools/*.py` allows tab indent (`W191`). |
| **Python Types** | `pyright` | `testing_tools/pyrightconfig.json` | Errors on missing imports, undefined vars, incompatible overrides, operator issues. Covers `mcp_server/` (excluding root `.venv` and `mcp_server/.venv`). Optional deps (`watchdog`, `mcp`) use `# type: ignore[import-not-found]`. |
| **JS / CSS** | `biome` | `testing_tools/biome.json` | Runs with `--diagnostic-level=error --max-diagnostics=50` (filtered to `severity == "error"` in `testing_tools/linters.py:lint_biome`). Excludes generated `utils/*.js`, `bridge_contract.js`, `.venv`, `.md`, `.html`. Formatter/assist disabled (correctness-only). |
| **Lua** | `luac -p` + `luacheck` | `testing_tools/.luacheckrc` | Covers `mpv_scripts/*.lua`. Declares MPV's `mp` global; catches accidental globals (use `local function`) and unused callback args (prefix `_`). |
| **Shell** | `shellcheck` | *(CLI in `testing_tools/linters.py`)* | Covers all `.sh` files outside excluded build/venv folders. |

---

## 4. Testing, Comments & Release Guardrails
1. **Regression tests required:** Every bugfix and security change ships with a test in `testing_tools/scripts/`. Update `testing_tools/scripts/test_security_claims.py` whenever a security allowlist or limit changes. For repeatable bug classes, log them via MCP (`log_bug_pattern`) and graduate them (`graduate_bug_pattern` with `test_ref`) once covered by tests or static checks.
2. **Isolate test state:** Inherit from `testing_tools/base_test.py:BaseTestCase`, which isolates `self.test_dir`, `file_io.TEMP_DIR`, and `file_io.initialize_paths(self.test_dir)` and resets `logger.set_ui_sender(None)` so tests never touch live `DATA_DIR` or leak handlers, subprocesses, sockets, or temp dirs.
3. **No skipped/ignored linter errors:** Any error from an installed linter is a hard failure.
4. **Release hygiene (`testing_tools/create_release.py`):** Normalizes directory (`0o755`) and file (`0o644`, `0o755` for executables) permissions and excludes `*.log`, `*.tmp`, `*.bak`, `*.lock`, `*.pyd`, `*$py.class`, `data`, `flags`, `.gemini*`, `.agents`, `vulkan_fallback.lua`, `mcp_server`, `testing_tools`, `yt-tools-legacy`, and `yt-tools-standalone*`.
5. **Code comments:** Explain *intent* (logic guards, race mitigations, OS/CSP/IPC workarounds), never narrate obvious code.
6. **Browser Diagnostics Triage Protocol:** After any browser test cycle, debugging pass, or audit, inspect the aggregated browser diagnostics (`shinkuDiagnosticLog` via popup **Diagnostics → Copy/Export JSON**, `<DATA_DIR>/browser_diagnostics.json`, or `inspect_runtime(target="browser_diagnostics")`). Classify each recurring entry as **Real Bug**, **Brittle DOM Selector / Timing Edge Case**, or **Benign Environment Noise**, and fix valid issues (or explicitly downgrade/document confirmed benign noise) rather than letting warnings accumulate silently.
7. **Semantic Versioning & Frequent Commit/Push Cadence (`testing_tools/bump_version.py`):** Use `PYTHONDONTWRITEBYTECODE=1 python3 -B testing_tools/bump_version.py patch|minor|major [--by N]` to keep `manifest.json`, `yt-tools/export_standalone.py` (`yt-tools-standalone/manifest.json`), `native_host.py`, and `testing_tools/package.json` synchronized (`patch` = fixes/audits/refactors/guardrails/docs/tests; `minor` = new user-facing features; `major` = breaking changes with explicit user approval). Commit and bump version at the end of each verified milestone, and push promptly once verified/approved.
8. **Compact Git Summary (`testing_tools/git_brief.py`):** Default to `PYTHONDONTWRITEBYTECODE=1 python3 -B testing_tools/git_brief.py` when inspecting saved/modified/untracked files, branch tracking, `--stat` summaries, or generated/lockstep notes instead of dumping raw `git status` / `git diff`. Pass `--diff <file>` (and optionally `--staged`) only when full diff hunks for specific file(s) are needed.
