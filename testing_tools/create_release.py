import fnmatch
import os
import shutil
import stat
import subprocess
import sys

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

IGNORE_PATTERNS = (
    ".git",
    ".venv",
    ".vscode",
    ".idea",
    "node_modules",
    "__pycache__",
    "*.pyc",
    "*.pyo",
    "*.pyd",
    "*$py.class",
    "*.lock",
    ".pytest_cache",
    ".ruff_cache",
    "mpv-playlist-organizer-release",
    "mpv-playlist-organizer-release.zip",
    "yt-tools-legacy",
    "yt-tools-standalone",
    "yt-tools-standalone.zip",
    "export_standalone.py",
    "port_to_main.py",
    ".gitignore",
    ".gemini*",
    ".agents",
    "vulkan_fallback.lua",
    "testing_tools",
    "mcp_server",
    "biome.json",
    "pyproject.toml",
    "verify_changes.py",
    "mpv_playback_cache.json",
    "local_commits.txt",
    "run_native_host.sh",
    "run_native_host.bat",
    "mpv-cli",
    "mpv-cli.bat",
    "play_with_bypass.sh",
    "*.log",
    "*.log.*",
    "*.tmp",
    "*.bak",
    ".DS_Store",
    "Thumbs.db",
    "data",
    "flags",
)

_NON_EXECUTABLE_EXTS = (
    ".js",
    ".json",
    ".css",
    ".html",
    ".png",
    ".svg",
    ".ico",
    ".md",
    ".txt",
    ".lua",
)


def _normalize_release_permissions(release_dir: str) -> None:
    """Normalizes directory permissions to 0o755 and file permissions to 0o644 (0o755 for executables)."""
    if os.name == "nt":
        return
    os.chmod(release_dir, 0o755)
    for current_root, dirs, files in os.walk(release_dir):
        for dname in dirs:
            dpath = os.path.join(current_root, dname)
            if not os.path.islink(dpath):
                os.chmod(dpath, 0o755)
        for fname in files:
            fpath = os.path.join(current_root, fname)
            if os.path.islink(fpath):
                continue
            st = os.stat(fpath)
            is_exec = not fname.lower().endswith(_NON_EXECUTABLE_EXTS) and (
                fname.endswith(".sh") or bool(st.st_mode & stat.S_IXUSR)
            )
            os.chmod(fpath, 0o755 if is_exec else 0o644)


def create_release(root_dir=None, release_dir=None):
    """Build transpiled JS modules and package a clean release directory."""
    # Assuming script is in <root>/testing_tools/
    if root_dir is None:
        root_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    else:
        root_dir = os.path.abspath(root_dir)
    if release_dir is None:
        release_dir = os.path.join(root_dir, "mpv-playlist-organizer-release")
    else:
        release_dir = os.path.abspath(release_dir)

    print(f"[*] Preparing release in: {release_dir}")

    # 1. Build JS first to ensure latest transpiled files are included
    print("[*] Building legacy JS files...")
    env = os.environ.copy()
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    try:
        subprocess.run(
            [sys.executable, "-B", os.path.join(root_dir, "testing_tools", "generate_js.py")],
            check=True,
            cwd=root_dir,
            env=env,
        )
    except subprocess.CalledProcessError as e:
        print(f"[!] Error: JS build failed with exit code {e.returncode}")
        sys.exit(e.returncode)
    except OSError as e:
        print(f"[!] Error: Failed to run JS build: {e}")
        sys.exit(1)

    # 2. Clean existing release folder
    if os.path.exists(release_dir):
        print("[*] Removing existing release folder...")
        shutil.rmtree(release_dir)

    # 3. Define custom ignore function
    def ignore_logic(_src, names):
        ignored = []
        for name in names:
            if any(fnmatch.fnmatch(name, p) for p in IGNORE_PATTERNS):
                ignored.append(name)
                continue

            # Ignore all .md files except README.md
            if name.lower().endswith(".md") and name.upper() != "README.MD":
                ignored.append(name)

        return ignored

    # 4. Copy files
    print("[*] Copying files...")
    shutil.copytree(root_dir, release_dir, ignore=ignore_logic)

    # 5. Normalize release permissions (0755 dirs/executables, 0644 regular files)
    _normalize_release_permissions(release_dir)

    print(f"\n[SUCCESS] Release created successfully at: {release_dir}")
    return release_dir


if __name__ == "__main__":
    create_release()
