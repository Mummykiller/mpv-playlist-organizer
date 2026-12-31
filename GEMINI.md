# MPV Playlist Organizer - Agent Rules & Router

## Non-Negotiable Invariants
1. **Golden Build Rule**: For transpiled modules, always edit `utils/*.module.js` and never edit their generated `utils/*.js` outputs directly (`SystemLogger.js`, `anilist_renderer.js`, `commUtils.js`, `security.js`, `nativeConnection.js`, `MpvInterface.js`, `domUtils.js`). All other `utils/*.js` files are hand-written sources and are safe to edit directly. Only run `verify_changes.py` when code, tests, or build/extension configs actually change—never for docs-only, `.gitignore`, git-only, or read-only tasks.
2. **Shadow DOM Styles**: Inject CSS via `<style>` textContent (fetched via `chrome.runtime.getURL`). Never use `<link rel="stylesheet">` (fails in Chrome extensions). Never overwrite `shadowRoot.innerHTML` after style injection.
3. **Bridge Protocol & Casing**: Action names MUST be `snake_case`. Native messaging auto-converts payload keys (`camelCase` in JS ↔ `snake_case` in Python). Always preserve `request_id`.

## Modular Skills Index
Before undertaking work in specific architectural domains, read the corresponding skill:
- **Dev Workflow, Linting & Testing**: [.gemini/skills/dev-workflow-and-testing/SKILL.md](.gemini/skills/dev-workflow-and-testing/SKILL.md)
- **Native Bridge & Protocol**: [.gemini/skills/bridge-and-protocol/SKILL.md](.gemini/skills/bridge-and-protocol/SKILL.md)
- **Extension UI & Content Scripts**: [.gemini/skills/extension-ui-and-content-scripts/SKILL.md](.gemini/skills/extension-ui-and-content-scripts/SKILL.md)
- **Storage & State Sync**: [.gemini/skills/storage-and-state-sync/SKILL.md](.gemini/skills/storage-and-state-sync/SKILL.md)
- **MPV Playback & Tracking**: [.gemini/skills/mpv-playback-and-tracking/SKILL.md](.gemini/skills/mpv-playback-and-tracking/SKILL.md)
- **Security & Diagnostics**: [.gemini/skills/security-and-diagnostics/SKILL.md](.gemini/skills/security-and-diagnostics/SKILL.md)
- **Site Compatibility & Scraping**: [.gemini/skills/site-compatibility-and-scraping/SKILL.md](.gemini/skills/site-compatibility-and-scraping/SKILL.md)
- **Playlist Operations & Reordering**: [.gemini/skills/playlist-operations-and-reordering/SKILL.md](.gemini/skills/playlist-operations-and-reordering/SKILL.md)
- **YouTube Tools Sub-Extension**: [.gemini/skills/youtube-tools-subextension/SKILL.md](.gemini/skills/youtube-tools-subextension/SKILL.md)
- **Skill Drift Sync**: [.gemini/skills/skill-drift-sync/SKILL.md](.gemini/skills/skill-drift-sync/SKILL.md)

## Audit-Driven Review Checklist
Before finishing code changes, verify against these recurring failure classes:

| Failure class | Question to ask |
| :--- | :--- |
| Service-worker amnesia | Does this keep state in a JS variable or `setTimeout` that must survive 30s idle? |
| Unbounded waits | Does every native/IPC/lock call have a timeout, and does the timeout clean up its map entry? |
| Message size | Can any host→browser reply exceed ~900 KB? |
| Fail-open security | Is any check skipped when a token/hostname/PID/env var is missing? |
| Untrusted payload reach | Can item/browser-supplied options reach flags, paths, or executables? |
| Unlocked read-modify-write | Is a get followed by a save without one lock scope? |
| Stale thread/session | Can an old waiter or watcher mutate a newer session? |
| Global side effects from self-heal | Does a retry loop escalate to reload, kill, or delete? |
| Docs drift | Did the change make a `SKILL.md` claim false? Update the skill in the same change. |

Additional quality rules:
- **Fixes ship with a regression test** in `testing_tools/scripts/`.
- **File-size budget & ratchet guardrail (`testing_tools/file_size_budget.py`, `testing_tools/file_size_allowlist.json`):**
  - **Production JS / Python:** Warn `> 400` lines, Hard Fail `> 700` lines.
  - **Test Scripts (`testing_tools/scripts/`):** Warn `> 600` lines, Hard Fail `> 1,000` lines.
  - **CSS / HTML:** Warn `> 500` lines, Hard Fail `> 1,000` lines.
  - **Never append a new feature to a file already in the Warn band** without first extracting a cohesive module (including legacy large files like `MpvController.js`, `popup.js`, `settings.js`, `playlist_tracker.py`, `background/handlers/playback.js`, or `MpvSessionManager`).
  - **Never raise a ratchet allowlist ceiling** in `testing_tools/file_size_allowlist.json` without explicit user approval; remove entries as soon as a file shrinks to or below its standard cap.
- **Do not skip linter warnings/errors** from the gate; confirm review claims against live code before fixing.
- **Browser Diagnostics Triage Protocol:** Whenever debugging, auditing, or finishing a browser test cycle:
  1. Check the aggregated browser errors & warnings log (`shinkuDiagnosticLog` via popup **Diagnostics → Copy/Export JSON**, `<DATA_DIR>/browser_diagnostics.json`, or `inspect_runtime(target="browser_diagnostics")`).
  2. Triage each recurring entry as **Real Bug**, **Brittle DOM Selector / Timing Edge Case**, or **Benign Environment Noise**.
  3. Fix valid issues (or explicitly downgrade/document confirmed benign noise) rather than letting warnings accumulate silently.
- **Compact Git Summary (`testing_tools/git_brief.py`):** Default to `PYTHONDONTWRITEBYTECODE=1 python3 -B testing_tools/git_brief.py` when checking branch, modified/untracked files, or `--stat` summaries instead of dumping raw `git status` / `git diff` (pass `--diff <file>` only when full hunks for a specific file are needed).
- **Versioning & Frequent Commit/Push Cadence (`testing_tools/bump_version.py`):**
  - **Semantic Versioning (`X.Y.Z`)** kept in lockstep across `manifest.json`, `yt-tools/export_standalone.py`, `native_host.py`, and `testing_tools/package.json` (`PYTHONDONTWRITEBYTECODE=1 python3 -B testing_tools/bump_version.py patch|minor|major [--by N]`):
    - `patch` (`+0.0.1`): bug fixes, audits, refactors, guardrails, docs/tests.
    - `minor` (`+0.1.0`): new user-facing features or enhancements.
    - `major` (`+1.0.0`): breaking schema/architecture changes (requires explicit user approval).
  - **Frequent Save & Push Cadence:** Commit and bump version at the end of each verified milestone rather than stacking multiple feature sets in one large commit, and push promptly once verified/approved so remote stays current.

## Skill & Docs Maintenance
- Cite exact repo-relative `file:symbol` paths—never line numbers—and avoid hardcoded total counts of skills, files, or tests.
- Update the matching `SKILL.md` in the same task whenever an invariant, limit, or allowlist changes; keep each `SKILL.md` concise (~60–150 lines) and push dense tables to `references/`.
- Never run `verify_changes.py` for docs-only or `.gemini/skills/`-only edits.

## Local MCP Tools (`mpv-playlist-organizer`)
Prefer these MCP tools over raw shell commands or reading full log files directly:
- Use `check_repo_drift` before edits/commits to detect `utils/*.module.js`, `bridge_contract.js`, or `yt-tools-standalone/` drift and stray `__pycache__`.
- Use `verify_repo(mode="build"|"lint"|"targeted"|"test"|"fix"|"full")` for structured build, linter, auto-fix (`build` + `bridge_contract` + `ruff --fix` + verify), and test diagnostics.
- Use `inspect_runtime(target="logs"|"state"|"registration"|"ipc"|"browser_diagnostics", ...)` for read-only log tailing, `DATA_DIR` snapshots, aggregated browser errors/warnings, native-host manifest checks, and MPV Unix IPC inspection.
- Use `simulate_native_message` and `test_mpv_pipeline(mode="dry_run"|"headless")` for isolated native-host framing tests, mpv argv/M3U dry-runs, and headless Lua/IPC checks without touching real `DATA_DIR`.
- Use `log_bug_pattern`, `query_bug_patterns`, `get_bug_pattern`, `graduate_bug_pattern`, and `remove_bug_pattern` to track repeatable bug patterns in the local SQLite store (`mcp_server/bug_patterns.db`)—never query or edit the SQLite DB directly via shell/Python. Graduate patterns with `test_ref` once covered by a regression test or static check; reserve `remove_bug_pattern` for mistakes/false positives.
- Never run `python3` directly without `PYTHONDONTWRITEBYTECODE=1` (or `python3 -B`), and use MCP tools directly instead of importing `mcp_server/tools_impl.py`.
