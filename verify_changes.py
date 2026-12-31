import os
import shutil
import subprocess
import sys

os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
sys.dont_write_bytecode = True

PYCACHE_SKIP_DIRS = {
    ".git",
    "node_modules",
    ".venv",
    "mpv-playlist-organizer-release",
    "yt-tools-legacy",
    "yt-tools-standalone",
}


def cleanup_repo_pycache(repo_root: str) -> list[str]:
    """Remove repo-local __pycache__ directories and stray .pyc/.pyo files."""
    removed: list[str] = []
    root_real = os.path.realpath(repo_root)

    def _is_within_root(path: str) -> bool:
        real = os.path.realpath(path)
        return real == root_real or real.startswith(root_real + os.sep)

    for root_dir, dirs, files in os.walk(repo_root):
        if "__pycache__" in dirs:
            pycache_dir = os.path.join(root_dir, "__pycache__")
            if not os.path.islink(pycache_dir) and _is_within_root(pycache_dir):
                try:
                    shutil.rmtree(pycache_dir)
                    removed.append(os.path.relpath(pycache_dir, repo_root))
                except OSError as exc:
                    sys.stderr.write(f"⚠️ Could not remove {pycache_dir}: {exc}\n")
        dirs[:] = [d for d in dirs if d not in PYCACHE_SKIP_DIRS and d != "__pycache__"]
        for fname in files:
            if fname.endswith((".pyc", ".pyo")):
                fpath = os.path.join(root_dir, fname)
                if not os.path.islink(fpath) and _is_within_root(fpath):
                    try:
                        os.remove(fpath)
                        removed.append(os.path.relpath(fpath, repo_root))
                    except OSError as exc:
                        sys.stderr.write(f"⚠️ Could not remove {fpath}: {exc}\n")
    return removed


def run_step(script_path, description, extra_args=None):
    """Runs a verification step, printing output directly so errors appear immediately."""
    cmd = [sys.executable, "-B", script_path] + (extra_args or [])
    try:
        subprocess.run(cmd, check=True)
        return True
    except subprocess.CalledProcessError as e:
        print(f"❌ {description} failed (exit code {e.returncode}).")
        return False
    except Exception as e:
        print(f"❌ Could not run {description}: {e}")
        return False


def main():
    project_root = os.path.dirname(os.path.abspath(__file__))
    os.chdir(project_root)

    extra_args = sys.argv[1:]
    verbose = "--verbose" in extra_args or "-v" in extra_args
    if verbose:
        print("🔍 Verifying build & test suite...")

    try:
        # 1. Generate JS (Transpile ES modules to legacy globals)
        if not run_step(os.path.join("testing_tools", "generate_js.py"), "JS Build", extra_args):
            sys.exit(1)

        # 2. Run Full Test Suite
        if not run_step(os.path.join("testing_tools", "run_suite.py"), "Test Suite", extra_args):
            sys.exit(1)
    finally:
        cleanup_repo_pycache(project_root)


if __name__ == "__main__":
    main()
