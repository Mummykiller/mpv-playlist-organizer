"""Repository drift detection MCP tools (transpiled JS, bridge contract, standalone, pycache)."""

import importlib.util
import json
import os
import sys
from typing import Any

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

import common

BRIDGE_CONTRACT_REL = "testing_tools/scripts/bridge_contract.js"


def _check_yt_tools_standalone_drift() -> dict[str, Any]:
    standalone_dir = os.path.join(common.REPO_ROOT, "yt-tools-standalone")
    if not os.path.isdir(standalone_dir):
        return {"present": False, "drifted": False, "checked_files": 0, "diffs": []}

    exporter_path = os.path.join(common.REPO_ROOT, "yt-tools", "export_standalone.py")
    try:
        spec = importlib.util.spec_from_file_location("yt_export_standalone_ro", exporter_path)
        if spec is None or spec.loader is None:
            return {
                "present": True,
                "drifted": True,
                "checked_files": 0,
                "diffs": [{"file": "yt-tools/export_standalone.py", "status": "load_error"}],
                "truncated": False,
            }

        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        expected_text: dict[str, str] = {}
        for fname in mod.YT_TOOL_FILES:
            src_path = os.path.join(common.REPO_ROOT, "yt-tools", fname)
            with open(src_path, "r", encoding="utf-8") as fh:
                expected_text[f"yt-tools/{fname}"] = fh.read()

        for fname in getattr(mod, "POPUP_YT_FILES", ("popup_youtube.js",)):
            with open(os.path.join(common.REPO_ROOT, "popup", fname), "r", encoding="utf-8") as fh:
                expected_text[f"popup/{fname}"] = fh.read()

        for fname in getattr(mod, "YT_SERVICE_SUBMODULES", ()):
            with open(os.path.join(common.REPO_ROOT, "background", "yt_tools", fname), "r", encoding="utf-8") as fh:
                expected_text[f"background/yt_tools/{fname}"] = fh.read()

        with open(os.path.join(common.REPO_ROOT, "background", "yt_tools_service.js"), "r", encoding="utf-8") as fh:
            expected_text["background/yt_tools_service.js"] = mod.adapt_service_for_standalone(fh.read())

        with open(os.path.join(common.REPO_ROOT, "popup.css"), "r", encoding="utf-8") as fh:
            expected_text["popup.css"] = mod.build_standalone_css(fh.read())

        expected_text["manifest.json"] = json.dumps(mod.MANIFEST, indent=2) + "\n"
        expected_text["background.js"] = mod.STANDALONE_BACKGROUND_JS
        expected_text["popup.html"] = mod.STANDALONE_POPUP_HTML
        expected_text["popup.js"] = mod.STANDALONE_POPUP_JS
    except Exception as exc:
        common.logger.debug("standalone drift check setup error: %s", exc)
        return {
            "present": True,
            "drifted": True,
            "checked_files": 0,
            "diffs": [{"file": "yt-tools/export_standalone.py", "status": f"error: {type(exc).__name__}: {exc}"}],
            "truncated": False,
        }

    diffs: list[dict[str, str]] = []
    expected_files: set[str] = set(expected_text.keys())
    checked = 0

    for rel_path, expected_content in sorted(expected_text.items()):
        checked += 1
        actual_path = os.path.join(standalone_dir, rel_path)
        if not os.path.isfile(actual_path):
            diffs.append({"file": rel_path, "status": "missing"})
            continue
        try:
            with open(actual_path, "r", encoding="utf-8") as fh:
                if fh.read() != expected_content:
                    diffs.append({"file": rel_path, "status": "content_diff"})
        except OSError as exc:
            common.logger.debug("standalone read error %s: %s", rel_path, exc)
            diffs.append({"file": rel_path, "status": "read_error"})

    for icon_name in mod.ICON_FILES:
        src_icon = os.path.join(common.REPO_ROOT, "yt-tools", "icons", icon_name)
        if not os.path.isfile(src_icon):
            src_icon = os.path.join(common.REPO_ROOT, "images", icon_name)
        if not os.path.isfile(src_icon):
            continue
        checked += 1
        rel_icon = f"images/{icon_name}"
        expected_files.add(rel_icon)
        actual_icon = os.path.join(standalone_dir, rel_icon)
        if not os.path.isfile(actual_icon):
            diffs.append({"file": rel_icon, "status": "missing"})
            continue
        try:
            with open(src_icon, "rb") as sfh, open(actual_icon, "rb") as afh:
                if sfh.read() != afh.read():
                    diffs.append({"file": rel_icon, "status": "content_diff"})
        except OSError as exc:
            common.logger.debug("standalone icon read error %s: %s", rel_icon, exc)
            diffs.append({"file": rel_icon, "status": "read_error"})

    for root_dir, dirs, files in os.walk(standalone_dir):
        dirs[:] = [d for d in sorted(dirs) if d != ".git"]
        for fname in sorted(files):
            abs_path = os.path.join(root_dir, fname)
            rel_path = os.path.relpath(abs_path, standalone_dir).replace(os.sep, "/")
            if rel_path not in expected_files:
                diffs.append({"file": rel_path, "status": "extra"})

    main_manifest, _ = common._read_json_safe(os.path.join(common.REPO_ROOT, "manifest.json"))
    if isinstance(main_manifest, dict) and main_manifest.get("version") != mod.MANIFEST.get("version"):
        diffs.append({"file": "manifest.json", "status": "version_mismatch"})

    return {"present": True, "drifted": len(diffs) > 0, "checked_files": checked, "diffs": diffs[:30], "truncated": len(diffs) > 30}


_DRIFT_SUBPROCESS_SCRIPT = r"""
import contextlib, io, json, os, sys
repo_root = sys.argv[1]
bridge_contract_rel = sys.argv[2]
sys.path.insert(0, repo_root)
with contextlib.redirect_stdout(io.StringIO()):
    from testing_tools import generate_bridge_contract, generate_js

js_drift = []
js_targets = {}
for cfg in generate_js.CONFIG:
    src_abs = os.path.join(repo_root, cfg["source"])
    tgt_abs = os.path.join(repo_root, cfg["target"])
    source_missing = not os.path.isfile(src_abs)
    target_missing = not os.path.isfile(tgt_abs)
    source_newer = False
    content_diff = target_missing
    if not target_missing and not source_missing:
        source_newer = os.path.getmtime(src_abs) > os.path.getmtime(tgt_abs)
        with open(tgt_abs, "r", encoding="utf-8") as fh:
            actual = fh.read()
        with contextlib.redirect_stdout(io.StringIO()):
            expected = generate_js.render_module_js(cfg, project_root=repo_root)
        content_diff = actual != expected
    js_targets[cfg["target"]] = {
        "source": cfg["source"],
        "target_missing": target_missing,
        "source_missing": source_missing,
        "content_diff": content_diff,
        "source_newer": source_newer,
    }
    if target_missing or content_diff or source_missing:
        js_drift.append({
            "source": cfg["source"],
            "target": cfg["target"],
            "source_missing": source_missing,
            "target_missing": target_missing,
            "content_diff": content_diff,
            "source_newer": source_newer,
        })

contract_abs = os.path.join(repo_root, bridge_contract_rel)
contract_missing = not os.path.isfile(contract_abs)
contract_content_diff = contract_missing
contract_source_newer = False
if not contract_missing:
    models_abs = os.path.join(repo_root, "utils", "native_link", "models.py")
    trans_abs = os.path.join(repo_root, "utils", "native_link", "translator.py")
    contract_mtime = os.path.getmtime(contract_abs)
    src_mtimes = [os.path.getmtime(p) for p in (models_abs, trans_abs) if os.path.isfile(p)]
    if src_mtimes:
        contract_source_newer = max(src_mtimes) > contract_mtime
    with open(contract_abs, "r", encoding="utf-8") as fh:
        actual_contract = fh.read()
    with contextlib.redirect_stdout(io.StringIO()):
        expected_contract = generate_bridge_contract.render_bridge_contract()
    contract_content_diff = actual_contract != expected_contract

contract_drift = {
    "drifted": contract_missing or contract_content_diff,
    "target": bridge_contract_rel,
    "target_missing": contract_missing,
    "content_diff": contract_content_diff,
    "source_newer": contract_source_newer,
}
sys.stdout.write(json.dumps({
    "js_drift": js_drift,
    "contract_drift": contract_drift,
    "js_targets": js_targets,
}))
"""


def _compute_generated_drift(repo_root: str) -> dict[str, Any]:
    rc, out, err = common._run_cmd(
        [common._python_bin(), "-B", "-c", _DRIFT_SUBPROCESS_SCRIPT, repo_root, BRIDGE_CONTRACT_REL],
        timeout=30,
    )
    if rc != 0:
        msg = (err or out or f"drift subprocess exited with code {rc}").strip()
        raise RuntimeError(msg)
    return json.loads(out)


def _parse_git_porcelain(git_out: str) -> dict[str, str]:
    modified: dict[str, str] = {}
    for ln in git_out.splitlines():
        if len(ln) < 4:
            continue
        raw_path = ln[3:].strip()
        if " -> " in raw_path:
            raw_path = raw_path.split(" -> ", 1)[1].strip()
        raw_path = raw_path.strip('"').replace(os.sep, "/")
        modified[raw_path] = ln.strip()
    return modified


def check_repo_drift(include_pycache: bool = True) -> dict[str, Any]:
    try:
        computed = _compute_generated_drift(common.REPO_ROOT)
    except (RuntimeError, json.JSONDecodeError) as exc:
        return {"ok": False, "error": f"Failed to compute generated drift: {exc}"}

    js_drift: list[dict[str, Any]] = computed["js_drift"]
    contract_drift: dict[str, Any] = computed["contract_drift"]
    js_targets: dict[str, dict[str, Any]] = computed["js_targets"]

    target_sources: dict[str, tuple[str, ...]] = {
        tgt: (info["source"], "testing_tools/generate_js.py")
        for tgt, info in js_targets.items()
    }
    target_sources[BRIDGE_CONTRACT_REL] = (
        "utils/native_link/models.py",
        "utils/native_link/translator.py",
        "testing_tools/generate_bridge_contract.py",
    )

    git_query_paths: list[str] = []
    seen_paths: set[str] = set()
    for tgt, srcs in target_sources.items():
        for p in (tgt, *srcs):
            if p not in seen_paths:
                seen_paths.add(p)
                git_query_paths.append(p)

    rc, git_out, _git_err = common._run_cmd(["git", "status", "--porcelain", "--", *git_query_paths])
    generated_edits: list[str] = []
    if rc == 0:
        modified_paths = _parse_git_porcelain(git_out)
        for tgt, srcs in target_sources.items():
            if tgt not in modified_paths:
                continue
            has_content_diff = (
                bool(contract_drift.get("content_diff"))
                if tgt == BRIDGE_CONTRACT_REL
                else bool(js_targets.get(tgt, {}).get("content_diff"))
            )
            source_modified = any(src in modified_paths for src in srcs)
            if has_content_diff or not source_modified:
                generated_edits.append(modified_paths[tgt])

    pycache_items: list[str] = []
    if include_pycache:
        for root_dir, dirs, files in os.walk(common.REPO_ROOT):
            if "__pycache__" in dirs:
                pycache_items.append(os.path.relpath(os.path.join(root_dir, "__pycache__"), common.REPO_ROOT))
            dirs[:] = [d for d in dirs if d not in common.SKIP_DIRS]
            for fname in files:
                if fname.endswith((".pyc", ".pyo")):
                    pycache_items.append(os.path.relpath(os.path.join(root_dir, fname), common.REPO_ROOT))

    yt_standalone_drift = _check_yt_tools_standalone_drift()
    pycache_count = len(pycache_items)
    ok = (
        not js_drift
        and not contract_drift["drifted"]
        and not generated_edits
        and not (yt_standalone_drift["present"] and yt_standalone_drift["drifted"])
        and pycache_count == 0
    )
    return {
        "ok": ok,
        "js_drift": js_drift,
        "contract_drift": contract_drift,
        "yt_tools_standalone_drift": yt_standalone_drift,
        "generated_file_edits": generated_edits,
        "pycache": {
            "count": pycache_count,
            "items": pycache_items[:20],
            "truncated": pycache_count > 20,
        },
    }
