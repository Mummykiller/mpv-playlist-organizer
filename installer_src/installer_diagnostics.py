import json
import logging
import os
import platform
import subprocess
import sys

from utils import security

# Prevent __pycache__ generation
sys.dont_write_bytecode = True
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'


def check_dependencies(logic, status_checker, get_mpv_executable):
    """Returns a list of warning messages if dependencies are missing."""
    warnings = []
    status = status_checker(get_mpv_executable, lambda msg: None)

    if not status['ytdlp']['found']:
        warnings.append(f"'{status['ytdlp']['error']}'\nBypass scripts will not work without it.")
    else:
        logic.log("yt-dlp found in PATH.")

    if not status['mpv']['found']:
        warnings.append(f"'{status['mpv']['error']}'\nPlayback will fail unless you select the executable manually.")
    else:
        logic.log("mpv found in PATH.")

    if not status['node']['found']:
        warnings.append(f"'{status['node']['error']}'\nYouTube 1440p+ playback may fail without Node.js.")
    else:
        logic.log("Node.js found in PATH.")

    return warnings


def find_extension_id(logic, browser_name, install_dir):
    """Attempts to find the extension ID by scanning browser preferences."""
    user_data_root = logic.manual_user_data_paths.get(browser_name.lower())

    if not user_data_root:
        user_data_root = logic.get_browser_user_data_dir(browser_name)

    if not user_data_root or not os.path.exists(user_data_root):
        logic.log(f"User Data directory not found for {browser_name}: {user_data_root}")
        if logic.ask_dir:
            logic.log("Prompting for manual selection...")
            user_data_root = logic.ask_dir(f"Select User Data directory for {browser_name}")
            if user_data_root:
                logic.manual_user_data_paths[browser_name.lower()] = user_data_root

    if not user_data_root or not os.path.exists(user_data_root):
        logic.log(f"❌ User Data directory NOT found/selected for {browser_name}")
        return None

    logic.log(f"Scanning profiles in {user_data_root} for Extension ID...")

    # Robust profile detection: Default, plus many numbered profiles
    profiles = ['Default', 'Guest Profile']
    for i in range(1, 31):
        profiles.append(f'Profile {i}')

    # Add common Opera-specific profile if applicable
    if browser_name.lower() == "opera":
        profiles.append(".")  # Opera often has preferences in root of User Data

    norm_install = os.path.realpath(install_dir)
    if platform.system() == "Windows":
        norm_install = norm_install.lower()

    for profile in profiles:
        pref_path = os.path.join(user_data_root, profile, 'Preferences')
        if os.path.exists(pref_path):
            try:
                with open(pref_path, 'r', encoding='utf-8', errors='ignore') as f:
                    data = json.load(f)

                settings = data.get('extensions', {}).get('settings', {})
                for ext_id, details in settings.items():
                    path = details.get('path')
                    if path:
                        # 1. Try realpath comparison (most robust)
                        try:
                            if os.path.exists(path) and os.path.samefile(path, install_dir):
                                logic.log(f"✅ Found ID '{ext_id}' in browser profile: '{profile}' (SameFile match)")
                                return ext_id
                        except OSError as e:
                            logging.debug(f"[INSTALLER] samefile check failed for '{path}': {e}")

                        # 2. Fallback to normalized string comparison
                        norm_path = os.path.realpath(path)
                        if platform.system() == "Windows":
                            norm_path = norm_path.lower()

                        if norm_path == norm_install:
                            logic.log(f"✅ Found ID '{ext_id}' in browser profile: '{profile}' (Path match)")
                            return ext_id
            except (OSError, json.JSONDecodeError, UnicodeDecodeError) as e:
                logging.debug(f"[INSTALLER] Error reading profile {pref_path}: {e}")
                continue

    logic.log(f"❌ Could not find an unpacked extension pointing to {install_dir}")
    return None


def run_diagnostics(
    logic,
    browser,
    validate_browser_fn,
    status_checker,
    get_mpv_executable,
    subprocess_run,
):
    """Runs diagnostics and returns (result_text, has_critical_error)."""
    results = []
    has_critical_error = False

    logic.log("Checking dependencies (yt-dlp, mpv, FFmpeg, Node.js)...")
    status = status_checker(get_mpv_executable, lambda msg: None)

    logic.log("Checking yt-dlp...")
    if status['ytdlp']['found']:
        ver = status['ytdlp'].get('version', 'Unknown')
        msg = f"✅ yt-dlp found: {ver}"
        results.append(msg)
        logic.log(msg)
    else:
        msg = "❌ yt-dlp NOT found in PATH"
        results.append(msg)
        logic.log(msg)
        has_critical_error = True

    logic.log("Checking mpv...")
    if status['mpv']['found']:
        msg = f"✅ mpv found at: {status['mpv']['path']}"
        results.append(msg)
        logic.log(msg)
    else:
        msg = "❌ mpv NOT found in PATH"
        results.append(msg)
        logic.log(msg)
        has_critical_error = True

    logic.log("Checking FFmpeg...")
    if status['ffmpeg']['found']:
        ver = status['ffmpeg'].get('version', 'Found')
        msg = f"✅ FFmpeg: {ver} at {status['ffmpeg']['path']}"
        results.append(msg)
        logic.log(msg)
    else:
        results.append("❌ FFmpeg NOT found")
        results.append("   (Required for 1440p/4K YouTube)")
        logic.log("❌ FFmpeg NOT found (Required for 1440p/4K YouTube)")
        has_critical_error = True

    logic.log("Checking Node.js...")
    if status['node']['found']:
        ver = status['node'].get('version', 'Found')
        msg = f"✅ Node.js: {ver} at {status['node']['path']}"
        results.append(msg)
        logic.log(msg)
    else:
        results.append("⚠️ Node.js NOT found")
        results.append("   (Recommended for 1440p+ YouTube)")
        logic.log("⚠️ Node.js NOT found (Recommended for 1440p+ YouTube)")

    if status['ytdlp']['found'] and browser:
        try:
            validated_browser = validate_browser_fn(browser)
        except ValueError as e:
            msg = f"❌ {e}"
            results.append(msg)
            logic.log(msg)
            has_critical_error = True
            validated_browser = None

        if validated_browser:
            logic.log(f"Testing browser cookie extraction for '{validated_browser}'...")
            try:
                manual_path = logic.manual_user_data_paths.get(validated_browser)
                cmd = [status['ytdlp']['path'], "--cookies-from-browser", validated_browser]
                if manual_path:
                    cmd = [status['ytdlp']['path'], "--cookies-from-browser", f"{validated_browser}:{manual_path}"]

                cmd.extend(["--simulate", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"])

                startupinfo = None
                if platform.system() == "Windows":
                    startupinfo = subprocess.STARTUPINFO()
                    startupinfo.dwFlags |= subprocess.STARTF_USESTDHANDLES | subprocess.STARTF_USESHOWWINDOW
                    startupinfo.wShowWindow = subprocess.SW_HIDE

                proc = subprocess_run(
                    cmd,
                    capture_output=True,
                    text=True,
                    startupinfo=startupinfo,
                    env=security.get_scrubbed_env(),
                    timeout=20,
                )

                if proc.returncode == 0:
                    msg = f"✅ Cookie access successful for {validated_browser}"
                    results.append(msg)
                    logic.log(msg)
                else:
                    err = proc.stderr.strip()
                    msg = f"❌ Cookie access failed for {validated_browser}"
                    if "lock" in err.lower() or "open" in err.lower():
                        msg += "\n   (Tip: Close the browser and try again)"
                    results.append(msg)
                    logic.log(f"❌ Cookie access failed for {validated_browser}")
                    logic.log(f"Cookie error: {err}")
                    has_critical_error = True
            except subprocess.TimeoutExpired:
                results.append(f"❌ Cookie test timed out for {validated_browser}.\n   (Tip: Check your network or browser profile.)")
                logic.log(f"❌ Cookie test timed out for {validated_browser}.")
                has_critical_error = True
            except Exception as e:
                results.append(f"❌ Cookie test error: {e}")
                logic.log(f"❌ Cookie test error: {e}")
                has_critical_error = True
    elif not browser:
        msg = "⚠️ No browser selected for cookie test"
        results.append(msg)
        logic.log(msg)

    logic.log("Diagnostics complete.")
    return "\n".join(results), has_critical_error
