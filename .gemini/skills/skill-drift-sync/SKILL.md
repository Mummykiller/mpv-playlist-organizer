---
name: skill-drift-sync
description: Detects when codebase changes may have drifted from the repo's .gemini/skills/ documentation or the user's external mpv-playlist-organizer-advisor skill. Use at the end of a milestone, version bump, refactor, or multi-file feature session when modules, storage keys, bridge contracts, security gates, guardrails, or verification commands changed. Prompts the user (at their discretion) to sync .gemini/skills/ via a fresh sub-agent and generates a copy-pasteable delta prompt for the external advisor.
---

# Skill Drift Sync

Keeps both the repo's `.gemini/skills/` and the user's external `mpv-playlist-organizer-advisor` skill aligned with the codebase without polluting the current session's context.

## When to Trigger (Advisory Only)

Raise a brief sync check when completed work includes any of these structural shifts:

- A minor/major version bump or multi-commit milestone completion.
- New, split, renamed, or removed modules across Core MPV, Python native host, `mpv_scripts/`, `mcp_server/`, `yt-tools/`, or `yt-tools-standalone/`.
- Changes to storage keys, backup/restore inclusions or exclusions, bridge `ACTION_MAP`/dataclasses, `POPUP_ONLY_ADMIN_ACTIONS`, or 3-way settings parity.
- Changes to FastMCP tools, verification commands, file-size budget rules, or lockstep version files.
- A series of smaller patches that together changed a workflow, gotcha, or deprecation list.

Do not trigger on isolated bug fixes, CSS tweaks, or single-function edits that leave contracts and module layout unchanged. Always leave the final sync decision to the user's discretion.

## Steps

1. **Flag the drift concisely (do not edit skills yet):**
   - At the end of your milestone summary, add a short **Skill Sync Check** listing:
     - The commit range (e.g., `git diff <base>..HEAD --stat`) or changed files.
     - Which of the `.gemini/skills/` domains may be stale.
     - Which external `mpv-playlist-organizer-advisor` reference(s) may be stale (`SKILL.md`, `references/core-mpv-and-native-host.md`, `references/youtube-tools-and-standalone.md`, `references/security-storage-and-diagnostics.md`, `references/verification-and-deprecations.md`).
   - Ask the user if they want to run a skill sync now or skip it for later.

2. **If the user approves, run two clean-context outputs:**
   - **A. Local `.gemini/skills/` sync (Fresh Context Only):**
     - Never rewrite `.gemini/skills/` from the current bloated editing session.
     - Dispatch a **fresh sub-agent** (or output a copy-pasteable prompt for a fresh CLI session if the user prefers) with only the commit range, `git diff`, and the affected `.gemini/skills/` paths.
     - Instruct the fresh agent to verify claims directly against the current files on disk, keep `.gemini/skills/` concise with dense tables in `references/`, and skip full `verify_changes.py` if only `.gemini/skills/` files are edited.
   - **B. External Advisor Prompt (Copy-Pasteable Delta):**
     - Output a single markdown code block the user can paste into Gemini to update `mpv-playlist-organizer-advisor`.
     - Include ONLY the verified delta (exact added/changed/removed files, keys, contracts, commands, gotchas, and version) plus the target `references/*.md` file(s) to update. Do not dump the entire unchanged repo architecture.

## Templates

### Fresh Sub-Agent Prompt (for `.gemini/skills/`)

```text
Audit and update `.gemini/skills/` for drift introduced in `<base_commit>..HEAD`.

1. Inspect `git diff --stat <base_commit>..HEAD` and read the changed code directly (do not assume prior context).
2. Check the affected `.gemini/skills/` domain(s): <list domains>.
3. Update only stale/missing invariants, module paths, contracts, commands, or deprecations. Keep SKILL.md lean and push dense tables into `references/`.
4. Do not touch product code. Report the exact skill files updated and what changed.
```

### External Advisor Prompt (for `mpv-playlist-organizer-advisor`)

```text
Update my saved `mpv-playlist-organizer-advisor` skill with this verified delta from `<base_commit>..HEAD` (v<version>):

- Target files to update: <SKILL.md / references/*.md>
- Added / Changed:
  - <exact verified changes>
- Removed / Deprecated:
  - <exact removed items, if any>
- New Gotchas / Guardrails:
  - <exact gotchas, if any>

Apply surgical updates only to the affected files and summarize the diff concisely.
```

## Gotchas

- Never silently edit `.gemini/skills/` in the same pass as feature work without asking the user.
- Keep the initial **Skill Sync Check** to 4-6 lines so it never clutters normal milestone summaries.
- If the repo's `.gemini/skills/` domain list changes, note it in the external advisor delta too.
