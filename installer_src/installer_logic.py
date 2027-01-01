import os
import json
import logging
import platform
import shutil
import subprocess
import sys
import re
import shlex
from typing import Any
import services
import file_io
from utils import security
from . import installer_diagnostics

# Prevent __pycache__ generation
sys.dont_write_bytecode = True
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'

winreg: Any = None
if platform.system() == "Windows":
    import winreg

# --- Configuration Constants ---
HOST_NAME = "com.mpv_playlist_organizer.handler"
HOST_DESCRIPTION = "MPV Playlist Organizer Native Host"
SCRIPT_NAME = "native_host.py"
# Point to parent directory since we are now in installer_src/
INSTALL_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = file_io.DATA_DIR
CONFIG_FILE = file_io.CONFIG_FILE

EXTENSION_ID_PATTERN = re.compile(r"^[a-p]{32}$")
SUPPORTED_BROWSERS = (
    "brave",
    "chrome",
    "chromium",
    "edge",
    "vivaldi",
    "opera",
    "firefox",
    "librewolf",
    "waterfox",
    "zen",
)


def validate_extension_id(extension_id: str) -> str:
    """Validates Chrome extension ID (must be exactly 32 lowercase letters a-p)."""
    if not extension_id or not isinstance(extension_id, str):
        raise ValueError("Extension ID is required.")
    cleaned_id = extension_id.strip()
    if not EXTENSION_ID_PATTERN.match(cleaned_id):
        raise ValueError(f"Invalid Extension ID '{cleaned_id}'. Must be exactly 32 lowercase letters (a-p).")
    return cleaned_id


def validate_browser_name(browser_name: str | None, allow_empty: bool = False) -> str:
    """Validates a selected browser against security.ALLOWED_COOKIE_BROWSERS."""
    if not browser_name or not isinstance(browser_name, str) or not browser_name.strip():
        if allow_empty:
            return ""
        raise ValueError(
            f"Browser name is required. Supported browsers: {', '.join(sorted(security.ALLOWED_COOKIE_BROWSERS))}."
        )
    cleaned = browser_name.strip().lower()
    if cleaned not in security.ALLOWED_COOKIE_BROWSERS:
        raise ValueError(
            f"Unsupported browser '{browser_name.strip()}'. "
            f"Allowed browsers: {', '.join(sorted(security.ALLOWED_COOKIE_BROWSERS))}."
        )
    return cleaned


def _escape_bat_path(path: str) -> str:
    """Escapes literal '%' characters for Windows .bat scripts so cmd.exe does not expand them."""
    return str(path).replace("%", "%%")


def _generate_user_agent(browser_name, os_name):
    """Generates a plausible User-Agent string based on browser and OS."""
    os_map = {
        "Linux": "X11; Linux x86_64",
        "Windows": "Windows NT 10.0; Win64; x64",
        "Darwin": "Macintosh; Intel Mac OS X 10_15_7"
    }
    os_part = os_map.get(os_name, os_name)

    cleaned_browser = (browser_name or "").strip().lower()
    if cleaned_browser in ("firefox", "librewolf", "waterfox", "zen"):
        return f"Mozilla/5.0 ({os_part}; rv:128.0) Gecko/20100101 Firefox/128.0"

    base_ua = "Mozilla/5.0 ({os_part}; K) AppleWebKit/537.36 (KHTML, like Gecko)"
    browser_map = {
        "brave": "Brave Chrome/120.0.0.0",
        "chrome": "Chrome/120.0.0.0",
        "chromium": "Chrome/120.0.0.0",
        "edge": "Edg/120.0.0.0 Chrome/120.0.0.0",
        "vivaldi": "Vivaldi/6.5.3206.50 Chrome/120.0.0.0",
        "opera": "Opera/100.0.0.0"
    }
    browser_part = browser_map.get(cleaned_browser, "Chrome/120.0.0.0")

    return f"{base_ua.format(os_part=os_part)} {browser_part} Safari/537.36"

class InstallerLogic:
    """Abstract base class for platform-specific installer logic."""
    def __init__(self, logger_func, ask_file_func=None, ask_dir_func=None):
        self.log = logger_func
        self.ask_file = ask_file_func
        self.ask_dir = ask_dir_func
        self.manual_user_data_paths = {}

    def install(self, extension_id, create_bypass, browser_for_bypass, enable_youtube_bypass):
        raise NotImplementedError

    def uninstall(self):
        raise NotImplementedError

    def install_cli(self):
        raise NotImplementedError

    def add_to_path(self):
        raise NotImplementedError

    def check_dependencies(self):
        """Returns a list of warning messages if dependencies are missing."""
        return installer_diagnostics.check_dependencies(
            self, services.check_mpv_and_ytdlp_status, file_io.get_mpv_executable
        )

    def get_browser_user_data_dir(self, browser_name):
        """Returns the path to the browser's User Data directory."""
        raise NotImplementedError

    def find_extension_id(self, browser_name):
        """Attempts to find the extension ID by scanning browser preferences."""
        return installer_diagnostics.find_extension_id(self, browser_name, INSTALL_DIR)

    def run_diagnostics(self, browser):
        """Runs diagnostics and returns (result_text, has_critical_error)."""
        return installer_diagnostics.run_diagnostics(
            self,
            browser,
            validate_browser_name,
            services.check_mpv_and_ytdlp_status,
            file_io.get_mpv_executable,
            subprocess.run,
        )

class WindowsLogic(InstallerLogic):
    def _get_console_python(self):
        exe = sys.executable
        if exe.lower().endswith("pythonw.exe"):
            return exe[:-5] + ".exe"
        return exe

    def get_browser_configs(self):
        manifest_path = os.path.join(DATA_DIR, f"{HOST_NAME}-chrome.json")
        return {
            "Google Chrome": (r"SOFTWARE\Google\Chrome\NativeMessagingHosts", manifest_path),
            "Brave": (r"SOFTWARE\BraveSoftware\Brave-Browser\NativeMessagingHosts", manifest_path),
            "Microsoft Edge": (r"SOFTWARE\Microsoft\Edge\NativeMessagingHosts", manifest_path),
            "Chromium": (r"SOFTWARE\Chromium\NativeMessagingHosts", manifest_path),
            "Vivaldi": (r"SOFTWARE\Vivaldi\NativeMessagingHosts", manifest_path),
            "Opera": (r"SOFTWARE\Opera Software\Opera Stable\NativeMessagingHosts", manifest_path),
        }

    def get_browser_user_data_dir(self, browser_name):
        appdata = os.environ.get('LOCALAPPDATA', '')
        mapping = {
            "chrome": os.path.join(appdata, "Google/Chrome/User Data"),
            "brave": os.path.join(appdata, "BraveSoftware/Brave-Browser/User Data"),
            "edge": os.path.join(appdata, "Microsoft/Edge/User Data"),
            "chromium": os.path.join(appdata, "Chromium/User Data"),
            "vivaldi": os.path.join(appdata, "Vivaldi/User Data"),
            "opera": os.path.join(appdata, "Opera Software/Opera Stable"),
        }
        return mapping.get(browser_name.lower())

    def install(self, extension_id, create_bypass, browser_for_bypass, enable_youtube_bypass):
        extension_id = validate_extension_id(extension_id)
        browser_for_bypass = validate_browser_name(browser_for_bypass, allow_empty=not create_bypass) or "brave"
        self.log("Detected Windows OS.")
        mpv_path = shutil.which('mpv.exe')
        if not mpv_path:
            try:
                existing_mpv = file_io.get_mpv_executable()
                if existing_mpv and os.path.exists(existing_mpv):
                    mpv_path = existing_mpv
                    self.log(f"mpv.exe found in existing config: {mpv_path}")
            except (OSError, json.JSONDecodeError, KeyError) as e:
                logging.debug(f"[INSTALLER] Could not get mpv executable from config: {e}")

        if not mpv_path and self.ask_file:
            self.log("mpv.exe not found. Prompting user to select it...")
            mpv_path = self.ask_file("Select mpv.exe", [("Executable", "*.exe"), ("All Files", "*.*")])

        if not mpv_path:
            raise FileNotFoundError("mpv.exe not found in PATH or config. Please add it to PATH or edit data/config.json.")

        self.log(f"Found mpv.exe at: {mpv_path}")
        os.makedirs(file_io.DATA_DIR, exist_ok=True)

        gpu_vendor = services.get_gpu_vendor()
        best_decoder = "nvdec" if gpu_vendor == "nvidia" else "d3d11va"
        status = services.check_mpv_and_ytdlp_status(lambda: mpv_path, lambda msg: None, force_refresh=True)
        ffmpeg_path = status['ffmpeg'].get('path')
        node_path = status['node'].get('path')

        config_to_save = {
            "mpv_path": mpv_path,
            "mpv_decoder": best_decoder,
            "ffmpeg_path": ffmpeg_path,
            "node_path": node_path,
            "enable_url_analysis": create_bypass,
            "browser_for_url_analysis": browser_for_bypass,
            "enable_youtube_analysis": enable_youtube_bypass,
            "user_agent_string": _generate_user_agent(browser_for_bypass, platform.system()),
        }
        file_io.set_settings(config_to_save)
        self.log(f"Configuration saved to {file_io.CONFIG_FILE}")

        python_executable = _escape_bat_path(self._get_console_python())
        escaped_script_name = _escape_bat_path(SCRIPT_NAME)
        wrapper_path = os.path.join(INSTALL_DIR, "run_native_host.bat")
        # Ensure Python path and script path are quoted and '%' is escaped for Windows batch
        with open(wrapper_path, 'w', encoding='utf-8') as f:
            f.write(f'@echo off\nset PYTHONDONTWRITEBYTECODE=1\n"{python_executable}" "%~dp0{escaped_script_name}" %*')
        self.log("Created wrapper script: run_native_host.bat")

        # Native messaging manifests MUST use forward slashes or escaped backslashes in JSON,
        # but the manifest file path itself should be native.
        manifest_path = os.path.join(DATA_DIR, f"{HOST_NAME}-chrome.json")
        chrome_manifest = {
            "name": HOST_NAME,
            "description": HOST_DESCRIPTION,
            "path": wrapper_path.replace("\\", "/"), # Standardize for JSON
            "type": "stdio",
            "allowed_origins": [f"chrome-extension://{extension_id}/"]
        }
        with open(manifest_path, 'w', encoding='utf-8') as f:
            json.dump(chrome_manifest, f, indent=4)
        try:
            display_manifest = os.path.relpath(manifest_path, INSTALL_DIR)
        except ValueError:
            display_manifest = manifest_path
        self.log(f"Created manifest: {display_manifest}")

        browsers = self.get_browser_configs()

        # Registry paths on Windows MUST use backslashes
        native_manifest_path = os.path.normpath(manifest_path)

        for browser, (reg_path, _) in browsers.items():
            full_key_path = f"{reg_path}\\{HOST_NAME}"
            try:
                # Key creation needs native path
                normalized_key_path = full_key_path.replace("/", "\\")
                with winreg.CreateKey(winreg.HKEY_CURRENT_USER, normalized_key_path) as key:
                    winreg.SetValue(key, '', winreg.REG_SZ, native_manifest_path)
                self.log(f"Successfully registered for {browser} at {normalized_key_path}.")
            except OSError as e:
                self.log(f"Skipping {browser} registry path {full_key_path} (error: {e}).")

    def uninstall(self):
        self.log("Uninstalling for Windows...")
        browsers = self.get_browser_configs()
        for browser, (reg_path, _) in browsers.items():
            try:
                key_path = os.path.join(reg_path, HOST_NAME)
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER, key_path)
                self.log(f"Successfully unregistered from {browser}.")
            except (FileNotFoundError, OSError) as e:
                logging.debug(f"[INSTALLER] Key {key_path} not found or could not be deleted: {e}")

        files_to_remove = [
            os.path.join(INSTALL_DIR, "run_native_host.bat"),
            os.path.join(DATA_DIR, f"{HOST_NAME}-chrome.json"),
            os.path.join(INSTALL_DIR, "mpv-cli.bat"),
        ]
        for file_path in files_to_remove:
            if os.path.exists(file_path):
                os.remove(file_path)
                self.log(f"Removed: {os.path.basename(file_path)}")

    def install_cli(self):
        python_executable = _escape_bat_path(self._get_console_python())
        script_path = _escape_bat_path(os.path.join(INSTALL_DIR, SCRIPT_NAME))
        wrapper_path = os.path.join(INSTALL_DIR, "mpv-cli.bat")
        with open(wrapper_path, 'w', encoding='utf-8') as f:
            f.write(f'@echo off\nset PYTHONDONTWRITEBYTECODE=1\n"{python_executable}" "{script_path}" %*\n')
        self.log("Created Windows CLI wrapper: mpv-cli.bat")

    def add_to_path(self):
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, 'Environment', 0, winreg.KEY_READ | winreg.KEY_WRITE) as key:
                current_path, _ = winreg.QueryValueEx(key, 'Path')
                existing_entries = [p.strip().lower() for p in current_path.split(';') if p.strip()]
                if INSTALL_DIR.lower() in existing_entries:
                    return "Directory is already in the user PATH."
                cleaned_current = current_path.rstrip(';')
                new_path = f"{cleaned_current};{INSTALL_DIR}" if cleaned_current else INSTALL_DIR
                winreg.SetValueEx(key, 'Path', 0, winreg.REG_EXPAND_SZ, new_path)
                self.log("Successfully added directory to user PATH in registry.")
                return "Success"
        except FileNotFoundError:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, 'Environment', 0, winreg.KEY_WRITE) as key:
                winreg.SetValueEx(key, 'Path', 0, winreg.REG_EXPAND_SZ, INSTALL_DIR)
            return "Success"
        except Exception as e:
            raise e

class UnixLogic(InstallerLogic):
    """Shared logic for Linux and macOS."""
    def get_browser_configs(self):
        raise NotImplementedError

    def install(self, extension_id, create_bypass, browser_for_bypass, enable_youtube_bypass):
        extension_id = validate_extension_id(extension_id)
        browser_for_bypass = validate_browser_name(browser_for_bypass, allow_empty=not create_bypass) or "brave"
        self.log(f"Detected {platform.system()} OS.")
        mpv_path = shutil.which('mpv')
        if not mpv_path:
            try:
                existing_mpv = file_io.get_mpv_executable()
                if existing_mpv and existing_mpv != "mpv" and os.path.isfile(existing_mpv) and os.access(existing_mpv, os.X_OK):
                    mpv_path = existing_mpv
                    self.log(f"mpv found in existing config: {mpv_path}")
            except (OSError, json.JSONDecodeError, KeyError) as e:
                logging.debug(f"[INSTALLER] Could not get mpv executable from config: {e}")

        if not mpv_path and self.ask_file:
            self.log("mpv not found. Prompting user to select it...")
            mpv_path = self.ask_file("Select mpv executable", [("All Files", "*")])

        if not mpv_path:
            mpv_path = "mpv"

        os.makedirs(file_io.DATA_DIR, exist_ok=True)
        gpu_vendor = services.get_gpu_vendor()
        if platform.system() == "Darwin":
            unix_decoder = "videotoolbox"
        elif gpu_vendor == "nvidia":
            unix_decoder = "nvdec"
        else:
            unix_decoder = "vaapi"

        status = services.check_mpv_and_ytdlp_status(lambda: mpv_path, lambda msg: None, force_refresh=True)
        config_to_save = {
            "mpv_path": mpv_path,
            "mpv_decoder": unix_decoder,
            "ffmpeg_path": status['ffmpeg'].get('path'),
            "node_path": status['node'].get('path'),
            "enable_url_analysis": create_bypass,
            "browser_for_url_analysis": browser_for_bypass,
            "enable_youtube_analysis": enable_youtube_bypass,
            "user_agent_string": _generate_user_agent(browser_for_bypass, platform.system()),
        }
        file_io.set_settings(config_to_save)
        script_path = os.path.join(INSTALL_DIR, SCRIPT_NAME)
        os.chmod(script_path, 0o755)

        wrapper_path = os.path.join(INSTALL_DIR, "run_native_host.sh")
        quoted_py = shlex.quote(sys.executable)
        with open(wrapper_path, 'w', encoding='utf-8') as f:
            f.write(f'#!/bin/sh\nexport PYTHONDONTWRITEBYTECODE=1\n\nexec {quoted_py} "$(dirname "$0")/{SCRIPT_NAME}" "$@"\n')
        os.chmod(wrapper_path, 0o755)

        manifest_path = os.path.join(DATA_DIR, f"{HOST_NAME}-chrome.json")
        native_manifest_path = os.path.normpath(manifest_path)
        with open(native_manifest_path, 'w', encoding='utf-8') as f:
            json.dump({"name": HOST_NAME, "description": HOST_DESCRIPTION, "path": wrapper_path, "type": "stdio", "allowed_origins": [f"chrome-extension://{extension_id}/"]}, f, indent=4)

        browser_paths = self.get_browser_configs()
        linked_count = 0
        for browser, path in browser_paths.items():
            if os.path.isdir(os.path.dirname(path)):
                try:
                    os.makedirs(path, exist_ok=True)
                    symlink_target = os.path.join(path, f"{HOST_NAME}.json")
                    if os.path.lexists(symlink_target):
                        os.remove(symlink_target)
                    os.symlink(native_manifest_path, symlink_target)
                    linked_count += 1
                    self.log(f"Linked manifest for {browser}.")
                except OSError as e:
                    self.log(f"WARNING: Failed to link manifest for {browser} at {path}: {e}")

        if linked_count == 0:
            self.log(
                f"WARNING: No browser NativeMessagingHosts directories were linked. "
                f"Manifest was written to {native_manifest_path}, but no browser was registered."
            )

    def uninstall(self):
        browser_paths = self.get_browser_configs()
        for _browser, path in browser_paths.items():
            symlink_path = os.path.join(path, f"{HOST_NAME}.json")
            if os.path.lexists(symlink_path):
                try:
                    os.remove(symlink_path)
                except OSError as e:
                    logging.debug(f"[INSTALLER] Could not remove symlink {symlink_path}: {e}")
        for f in [
            os.path.join(DATA_DIR, f"{HOST_NAME}-chrome.json"),
            os.path.join(INSTALL_DIR, "run_native_host.sh"),
            os.path.join(INSTALL_DIR, "mpv-cli"),
        ]:
            if os.path.exists(f):
                os.remove(f)

    def install_cli(self):
        script_path = os.path.join(INSTALL_DIR, SCRIPT_NAME)
        wrapper_path = os.path.join(INSTALL_DIR, "mpv-cli")
        quoted_py = shlex.quote(sys.executable)
        quoted_script = shlex.quote(script_path)
        with open(wrapper_path, 'w', encoding='utf-8') as f:
            f.write(f'#!/bin/sh\nexport PYTHONDONTWRITEBYTECODE=1\n\nexec {quoted_py} {quoted_script} "$@"\n')
        os.chmod(wrapper_path, 0o755)

    def _detect_unix_shell_rc(self):
        shell_name = os.path.basename(os.environ.get("SHELL", "")).lower()
        if "zsh" in shell_name:
            return "~/.zshrc"
        if "bash" in shell_name:
            return "~/.bash_profile" if platform.system() == "Darwin" else "~/.bashrc"
        if platform.system() == "Darwin":
            return "~/.zshrc"
        return "~/.bashrc"

    def add_to_path(self):
        quoted_dir = shlex.quote(INSTALL_DIR)
        session_cmd = f'export PATH="$PATH:"{quoted_dir}'
        rc_file = self._detect_unix_shell_rc()
        persist_cmd = f"printf '%s\\n' {shlex.quote(session_cmd)} >> {rc_file}"
        full_cmd = f"{persist_cmd} && {session_cmd}"

        self.log(f"Automatic PATH modification is not supported on {platform.system()}.")
        self.log(f"Add permanently ({rc_file}): {persist_cmd}")
        self.log(f"Apply to current session: {session_cmd}")

        return {
            "status": "manual",
            "directory": INSTALL_DIR,
            "shell_rc": rc_file,
            "persist_command": persist_cmd,
            "session_command": session_cmd,
            "command": full_cmd,
        }

class MacOSLogic(UnixLogic):
    def get_browser_configs(self):
        base_path = os.path.expanduser("~/Library/Application Support/")
        return {
            "Google Chrome": os.path.join(base_path, "Google/Chrome/NativeMessagingHosts"),
            "Chromium": os.path.join(base_path, "Chromium/NativeMessagingHosts"),
            "Brave": os.path.join(base_path, "BraveSoftware/Brave-Browser/NativeMessagingHosts"),
            "Microsoft Edge": os.path.join(base_path, "Microsoft Edge/NativeMessagingHosts"),
            "Vivaldi": os.path.join(base_path, "Vivaldi/NativeMessagingHosts"),
            "Opera": os.path.join(base_path, "com.operasoftware.Opera/NativeMessagingHosts"),
        }

    def get_browser_user_data_dir(self, browser_name):
        base_path = os.path.expanduser("~/Library/Application Support/")
        mapping = {
            "chrome": os.path.join(base_path, "Google/Chrome"),
            "brave": os.path.join(base_path, "BraveSoftware/Brave-Browser"),
            "edge": os.path.join(base_path, "Microsoft Edge"),
            "chromium": os.path.join(base_path, "Chromium"),
            "vivaldi": os.path.join(base_path, "Vivaldi"),
            "opera": os.path.join(base_path, "com.operasoftware.Opera"),
        }
        return mapping.get(browser_name.lower())

class LinuxLogic(UnixLogic):
    def get_browser_configs(self):
        base_path = os.path.expanduser("~/.config/")
        return {
            "Google Chrome": os.path.join(base_path, "google-chrome/NativeMessagingHosts"),
            "Chromium": os.path.join(base_path, "chromium/NativeMessagingHosts"),
            "Brave": os.path.join(base_path, "BraveSoftware/Brave-Browser/NativeMessagingHosts"),
            "Microsoft Edge": os.path.join(base_path, "microsoft-edge/NativeMessagingHosts"),
            "Vivaldi": os.path.join(base_path, "vivaldi/NativeMessagingHosts"),
            "Opera": os.path.join(base_path, "opera/NativeMessagingHosts"),
        }

    def get_browser_user_data_dir(self, browser_name):
        base_path = os.path.expanduser("~/.config/")
        mapping = {
            "chrome": os.path.join(base_path, "google-chrome"),
            "brave": os.path.join(base_path, "BraveSoftware/Brave-Browser"),
            "edge": os.path.join(base_path, "microsoft-edge"),
            "chromium": os.path.join(base_path, "chromium"),
            "vivaldi": os.path.join(base_path, "vivaldi"),
            "opera": os.path.join(base_path, "opera"),
        }
        return mapping.get(browser_name.lower())

def get_logic_for_platform(system=None, log_func=print, ask_file_func=None, ask_dir_func=None):
    if system is None:
        system = platform.system()
    if system == "Windows":
        return WindowsLogic(log_func, ask_file_func=ask_file_func, ask_dir_func=ask_dir_func)
    elif system == "Linux":
        return LinuxLogic(log_func, ask_file_func=ask_file_func, ask_dir_func=ask_dir_func)
    elif system == "Darwin":
        return MacOSLogic(log_func, ask_file_func=ask_file_func, ask_dir_func=ask_dir_func)
    return UnixLogic(log_func, ask_file_func=ask_file_func, ask_dir_func=ask_dir_func)

