import sys
import json
import subprocess
import os
import shutil
import re
import platform
import logging
import tempfile
import threading
import file_io
import uuid
from . import security

# Constants for file patterns
COOKIE_PREFIX = "mpv_cookies_"
COOKIE_EXT = ".txt"

os.environ['PYTHONDONTWRITEBYTECODE'] = '1'
sys.dont_write_bytecode = True

# Regular Expressions for URL detection
YOUTUBE_RE = re.compile(
    r"^https?://(?:[a-z0-9-]+\.)*(?:youtube\.com|youtu\.be)(?::\d+)?(?:/|\?|$)",
    re.IGNORECASE,
)


def is_youtube_playlist_url(url):
    """Returns True only for dedicated YouTube playlist URLs (/playlist?list=...),
    never single watch URLs that happen to carry &list=."""
    if not url or not isinstance(url, str) or not YOUTUBE_RE.search(url):
        return False
    try:
        from urllib.parse import urlparse, parse_qs
        parsed = urlparse(url)
        path = parsed.path.rstrip("/").lower()
        qs = parse_qs(parsed.query)
        return path == "/playlist" and bool(qs.get("list") and qs["list"][0])
    except Exception as e:
        logging.debug(f"Failed to parse YouTube playlist URL {url}: {e}")
        return False
# Flexible regex for Animepahe/owocdn vault links (allows query params)
VAULT_RE = re.compile(r"(vault-\d+|na-\d+|cdn-\d+)\.(owocdn|uwucdn)\.top/stream/.*uwu\.m3u8")
# Common direct stream extensions
DIRECT_STREAM_RE = re.compile(r"\.(m3u8|mp4|mkv|webm|avi|mov)(\?.*)?$", re.IGNORECASE)
KWIK_RE = re.compile(r"(kwik\.cx|animepahe\.(com|org|si|ru))/(f|e|play)/[a-zA-Z0-9]+")

# Global cache for the cookies file to avoid re-extracting for every item in a playlist
_COOKIES_CACHE = {
    "path": None,
    "browser": None,
    "timestamp": 0,
    "failed_at": {},
}
_COOKIES_NEGATIVE_CACHE_TTL = 60.0
_COOKIES_CACHE_LOCK = threading.Lock()

def is_safe_url(url):
    """
    Validates a URL against SSRF attacks. Delegates to security module.
    """
    return security.is_safe_url(url)

class VolatileCookieManager:
    """Manages cookie extraction to volatile memory (RAM) to avoid disk writes."""
    _volatile_dir = None
    _lock = threading.Lock()

    @classmethod
    def get_volatile_dir(cls):
        """Returns a path to a per-process/session RAM-backed directory with 0700 permissions (PY-M2)."""
        with cls._lock:
            if cls._volatile_dir and os.path.isdir(cls._volatile_dir):
                return cls._volatile_dir

            base_dir = None
            if platform.system() == "Linux" and os.path.isdir("/dev/shm") and os.access("/dev/shm", os.W_OK):
                base_dir = "/dev/shm"
            else:
                base_dir = file_io.TEMP_DIR
                os.makedirs(base_dir, exist_ok=True)

            cookie_dir = tempfile.mkdtemp(prefix=f"mpv_cookies_{os.getpid()}_", dir=base_dir)
            if platform.system() != "Windows":
                try:
                    os.chmod(cookie_dir, 0o700)
                except OSError as e:
                    logging.debug(f"Could not chmod volatile cookie directory {cookie_dir}: {e}")
                try:
                    st = os.stat(cookie_dir)
                    if hasattr(os, "getuid") and st.st_uid != os.getuid():
                        raise OSError(f"Cookie directory {cookie_dir} is not owned by current user")
                except OSError as e:
                    logging.error(f"Ownership check failed for cookie dir {cookie_dir}: {e}")
                    raise

            cls._volatile_dir = cookie_dir
            return cls._volatile_dir

    @classmethod
    def cleanup_volatile_dir(cls):
        """Securely removes this process's volatile cookie directory."""
        with cls._lock:
            v_dir = cls._volatile_dir
            cls._volatile_dir = None

        if v_dir and os.path.exists(v_dir):
            try:
                if platform.system() != "Windows" and hasattr(os, "getuid"):
                    st = os.stat(v_dir)
                    if st.st_uid == os.getuid():
                        shutil.rmtree(v_dir, ignore_errors=True)
                else:
                    shutil.rmtree(v_dir, ignore_errors=True)
                logging.info(f"Cleaned up volatile cookie directory: {v_dir}")
            except Exception as e:
                logging.warning(f"Failed to cleanup volatile cookies: {e}")

    @staticmethod
    def extract_with_shadow_copy(browser, url, target_path, ignore_config=True):
        """
        Creates a shadow copy of the browser DB to bypass lock errors,
        extracts cookies, then cleans up the shadow copy.
        """
        import shutil
        import glob

        system = platform.system()
        user_home = os.path.expanduser("~")
        base_browser = re.split(r'[:+]', (browser or '').strip(), maxsplit=1)[0].lower()
        if not base_browser:
            return False

        # Determine the database path based on OS and browser
        db_rel_path = None
        if system == "Linux":
            # Search candidates for Linux (Standard, Flatpak, Snap)
            bases = []
            if base_browser == "chrome":
                bases = [
                    os.path.join(user_home, ".config/google-chrome"),
                    os.path.join(user_home, ".var/app/com.google.Chrome/config/google-chrome")
                ]
            elif base_browser == "brave":
                bases = [
                    os.path.join(user_home, ".config/BraveSoftware/Brave-Browser"),
                    os.path.join(user_home, ".var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser")
                ]
            elif base_browser == "chromium":
                bases = [
                    os.path.join(user_home, ".config/chromium"),
                    os.path.join(user_home, "snap/chromium/common/chromium"),
                    os.path.join(user_home, ".var/app/org.chromium.Chromium/config/chromium")
                ]
            elif base_browser == "edge":
                bases = [
                    os.path.join(user_home, ".config/microsoft-edge"),
                    os.path.join(user_home, ".var/app/com.microsoft.Edge/config/microsoft-edge")
                ]

            # Find all potential Cookies files in Default or Profile *
            candidates = []
            for base in bases:
                for profile_pat in ["Default", "Profile *"]:
                    # Profile-relative path to Cookies
                    pat = os.path.join(base, profile_pat, "Cookies")
                    matches = glob.glob(pat)
                    candidates.extend(matches)

            db_rel_path = next((p for p in candidates if os.path.isfile(p)), None)

            if not db_rel_path:
                # Fallback to the old simple mapping if no specific candidate matched
                base = os.path.join(user_home, ".config")
                mapping = {
                    "chrome": "google-chrome/Default/Cookies",
                    "brave": "BraveSoftware/Brave-Browser/Default/Cookies",
                    "edge": "microsoft-edge/Default/Cookies",
                    "chromium": "chromium/Default/Cookies",
                    "vivaldi": "vivaldi/Default/Cookies",
                    "opera": "opera/Cookies"
                }
                rel = mapping.get(base_browser)
                if not rel:
                    return False
                db_rel_path = os.path.join(base, rel)
        elif system == "Windows":
            base = os.environ.get('LOCALAPPDATA', "")

            # Windows Profile Patterns
            win_bases = []
            if base_browser == "chrome":
                win_bases = [os.path.join(base, "Google/Chrome/User Data")]
            elif base_browser == "brave":
                win_bases = [os.path.join(base, "BraveSoftware/Brave-Browser/User Data")]
            elif base_browser == "edge":
                win_bases = [os.path.join(base, "Microsoft/Edge/User Data")]
            elif base_browser == "vivaldi":
                win_bases = [os.path.join(base, "Vivaldi/User Data")]

            candidates = []
            for w_base in win_bases:
                for profile_pat in ["Default", "Profile *"]:
                    # Windows paths often have Cookies under Network subfolder in newer versions
                    pat_new = os.path.join(w_base, profile_pat, "Network/Cookies")
                    pat_old = os.path.join(w_base, profile_pat, "Cookies")
                    candidates.extend(glob.glob(pat_new))
                    candidates.extend(glob.glob(pat_old))

            db_rel_path = next((p for p in candidates if os.path.isfile(p)), None)

            if not db_rel_path:
                mapping = {
                    "chrome": "Google/Chrome/User Data/Default/Network/Cookies",
                    "brave": "BraveSoftware/Brave-Browser/User Data/Default/Network/Cookies",
                    "edge": "Microsoft/Edge/User Data/Default/Network/Cookies",
                    "vivaldi": "Vivaldi/User Data/Default/Network/Cookies"
                }
                rel = mapping.get(base_browser)
                if not rel:
                    return False
                db_rel_path = os.path.join(base, rel)

        if not db_rel_path or not os.path.isfile(db_rel_path):
            logging.debug(f"Shadow Copy: Could not locate database for {browser} at {db_rel_path}")
            return False

        # Create shadow copy profile directory in volatile storage so yt-dlp reads the unlocked copy
        import tempfile
        import atexit

        volatile_dir = VolatileCookieManager.get_volatile_dir()
        temp_dir_obj = tempfile.TemporaryDirectory(dir=volatile_dir, prefix="shadow_profile_")
        shadow_root = temp_dir_obj.name

        def cleanup_shadow():
            if os.path.exists(shadow_root):
                shutil.rmtree(shadow_root, ignore_errors=True)
        atexit.register(cleanup_shadow)

        try:
            parent_name = os.path.basename(os.path.dirname(db_rel_path))
            if parent_name.lower() == "network":
                shadow_cookies_dir = os.path.join(shadow_root, "Default", "Network")
            else:
                shadow_cookies_dir = os.path.join(shadow_root, "Default")
            os.makedirs(shadow_cookies_dir, mode=0o700, exist_ok=True)
            shadow_db_path = os.path.join(shadow_cookies_dir, "Cookies")

            logging.info(f"Shadow Copy: Duplicating locked database to {shadow_db_path}")
            shutil.copy2(db_rel_path, shadow_db_path)

            settings = file_io.get_settings()
            configured_ytdlp = settings.get("ytdlp_path")
            if configured_ytdlp and not security.is_safe_executable_path(configured_ytdlp, "ytdlp_path"):
                configured_ytdlp = None
            ytdlp_path = configured_ytdlp or shutil.which("yt-dlp") or "yt-dlp"

            cmd = [
                ytdlp_path,
                '--cookies-from-browser', f"{base_browser}:{shadow_root}",
                '--cookies', target_path,
                '--skip-download', '--quiet', '--no-warnings', '--', url
            ]
            if ignore_config:
                cmd.insert(1, '--ignore-config')

            subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                check=False,
                timeout=20,
                env=security.get_scrubbed_env()
            )

            return os.path.exists(target_path) and os.path.getsize(target_path) > 0
        except Exception as e:
            logging.warning(f"Shadow Copy failed: {e}")
            return False
        finally:
            try:
                atexit.unregister(cleanup_shadow)
            except Exception as e:
                logging.debug(f"Failed to unregister shadow cleanup handler: {e}")
            try:
                temp_dir_obj.cleanup()
            except Exception as e:
                logging.debug(f"TemporaryDirectory cleanup error: {e}")
            if os.path.exists(shadow_root):
                try:
                    shutil.rmtree(shadow_root, ignore_errors=True)
                except OSError as e:
                    logging.debug(f"Failed to remove shadow profile {shadow_root}: {e}")

def get_cookies_file(browser, url, ignore_config=True, force_refresh=False):
    """
    Extracts cookies to a VOLATILE (RAM-based) file.
    Only used when:
    1. Playlist expansion (Python needs to read the page).
    2. Fallback (Direct browser access failed).
    """
    global _COOKIES_CACHE
    import time
    import shutil

    url = file_io.sanitize_string(url, is_filename=False)
    if not browser or not security.is_safe_cookie_browser(browser):
        logging.warning(f"Security: Rejected unapproved cookie browser '{browser}' in get_cookies_file")
        return None
    browser = browser.strip()
    now = time.time()

    # Layer 1: In-memory cache check (1 hour positive, 60s negative per browser)
    with _COOKIES_CACHE_LOCK:
        cached_path = _COOKIES_CACHE["path"]
        cached_browser = _COOKIES_CACHE["browser"]
        cached_ts = _COOKIES_CACHE["timestamp"]
        failed_map = _COOKIES_CACHE.get("failed_at")
        last_failed = failed_map.get(browser, 0) if isinstance(failed_map, dict) else 0
    if not force_refresh and cached_path and cached_browser == browser and (now - cached_ts < 3600):
        if os.path.exists(cached_path) and os.path.getsize(cached_path) > 0:
            return cached_path
    if not force_refresh and last_failed and (now - last_failed < _COOKIES_NEGATIVE_CACHE_TTL):
        logging.debug(f"Skipping cookie extraction for {browser}: negative cache active.")
        return None

    try:
        # Use VOLATILE directory
        cookies_dir = VolatileCookieManager.get_volatile_dir()

        # Use UUID to prevent collisions and ensure privacy per-session if needed
        safe_browser_label = re.sub(r'[^a-zA-Z0-9_-]', '_', browser) or "browser"
        temp_filename = f"{COOKIE_PREFIX}{safe_browser_label}_{uuid.uuid4().hex[:6]}{COOKIE_EXT}"
        temp_path = os.path.join(cookies_dir, temp_filename)
        cookies_dir_real = os.path.realpath(cookies_dir)
        temp_path_real = os.path.realpath(temp_path)
        if os.path.commonpath([cookies_dir_real, temp_path_real]) != cookies_dir_real or os.path.dirname(temp_path_real) != cookies_dir_real:
            logging.warning(f"Security: Blocked cookie temp path outside volatile directory for '{browser}'")
            return None

        # Layer 3: Hard Refresh via yt-dlp
        settings = file_io.get_settings()
        configured_ytdlp = settings.get("ytdlp_path")
        if configured_ytdlp and not security.is_safe_executable_path(configured_ytdlp, "ytdlp_path"):
            configured_ytdlp = None
        ytdlp_path = configured_ytdlp or shutil.which("yt-dlp") or "yt-dlp"

        cookie_cmd = [
            ytdlp_path,
            '--cookies-from-browser', browser,
            '--cookies', temp_path,
            '--skip-download',
            '--quiet',
            '--no-warnings',
            '--',
            url
        ]

        if ignore_config:
            cookie_cmd.insert(1, '--ignore-config')

        logging.info(f"Extracting cookies to RAM ({temp_path}) for {browser}...")
        subprocess.run(cookie_cmd, capture_output=True, text=True, check=False, timeout=30, env=security.get_scrubbed_env())

        # --- Check for success or trigger Shadow Copy Fallback ---
        success = os.path.exists(temp_path) and os.path.getsize(temp_path) > 0

        if not success:
            logging.info(f"Primary extraction failed. Triggering Shadow Copy fallback for {browser}...")
            success = VolatileCookieManager.extract_with_shadow_copy(browser, url, temp_path, ignore_config=ignore_config)

        if success:
            try:
                os.chmod(temp_path, 0o600) # Read/Write for owner only
            except OSError as e:
                logging.debug(f"Failed to chmod temp cookies {temp_path}: {e}")

            with _COOKIES_CACHE_LOCK:
                _COOKIES_CACHE["path"] = temp_path
                _COOKIES_CACHE["browser"] = browser
                _COOKIES_CACHE["timestamp"] = now
                if isinstance(_COOKIES_CACHE.get("failed_at"), dict):
                    _COOKIES_CACHE["failed_at"].pop(browser, None)
            logging.info(f"Cookies extracted to volatile storage: {temp_path}")
            return temp_path
        else:
            with _COOKIES_CACHE_LOCK:
                _COOKIES_CACHE.setdefault("failed_at", {})[browser] = time.time()
            logging.warning(f"All cookie extraction methods failed for {browser}.")
            return None
    except Exception as e:
        with _COOKIES_CACHE_LOCK:
            _COOKIES_CACHE.setdefault("failed_at", {})[browser] = time.time()
        logging.warning(f"Failed to extract cookies for MPV: {e}")
        return None

def run_bypass_logic(url, browser, youtube_enabled, user_agent_str, yt_use_cookies=True, yt_mark_watched=True, yt_ignore_config=True, other_sites_use_cookies=True, ytdl_quality='best', check_cancelled=None):
    """
    Runs bypass logic. Returns 'cookies_browser' string for direct MPV usage,
    or 'cookies_file' path if extraction was forced (e.g. for Python-side expansion).
    """
    # First line of defense inside analyzer: sanitize the URL
    url = file_io.sanitize_string(url, is_filename=False, is_url=True)

    # --- Protocol Validation ---
    if not url.lower().startswith(security.ALLOWED_PROTOCOLS):
        logging.warning(f"Security: Rejected URL with unsafe protocol: {url}")
        return {
            "success": False,
            "error": "Invalid URL protocol. Only http, https, file, udp, rtmp, rtsp, and mms schemes are allowed."
        }

    # --- SSRF Protection ---
    if not is_safe_url(url):
        return {
            "success": False,
            "error": "Security Block: Access to private/local networks is not allowed."
        }

    if browser and browser != "None":
        if security.is_safe_cookie_browser(browser):
            browser = browser.strip()
        else:
            logging.warning(f"Security: Rejected unapproved cookie browser '{browser}' in run_bypass_logic")
            browser = None

    # Use provided UA or a reasonable Chrome-like default
    effective_user_agent = user_agent_str if user_agent_str else "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

    settings = file_io.get_settings()
    configured_ytdlp = settings.get("ytdlp_path")
    if configured_ytdlp and not security.is_safe_executable_path(configured_ytdlp, "ytdlp_path"):
        configured_ytdlp = None
    ytdlp_bin = configured_ytdlp or shutil.which("yt-dlp") or "yt-dlp"

    is_yt_enabled = str(youtube_enabled).lower() == "true"
    is_yt_cookies_enabled = str(yt_use_cookies).lower() == "true"
    is_mark_watched_enabled = str(yt_mark_watched).lower() == "true"
    is_yt_ignore_config_enabled = str(yt_ignore_config).lower() == "true"
    is_other_cookies_enabled = str(other_sites_use_cookies).lower() == "true"

    # Determine format for external resolution with strict sanitization
    ytdl_format = 'bestvideo+bestaudio/best'
    if ytdl_quality and ytdl_quality != 'best':
        q = str(ytdl_quality)
        if q in ['2160', '1440', '1080', '720', '480']:
            if int(q) > 1080:
                ytdl_format = f"bv*[height<=?{q}][vcodec~='^vp0?9|^av01']+ba/bv*[height<=?{q}]+ba/best"
            else:
                ytdl_format = f"bv*[height<=?{q}]+ba/best"
        else:
            logging.warning(f"URL Analyzer Sanitization: Ignored invalid quality '{q}'")

    # --- Case 1: Animepahe-like URLs (VAULT_RE) ---
    if "owocdn" in url or "uwucdn" in url or "kwik.cx" in url or VAULT_RE.search(url) or KWIK_RE.search(url):
        # Header-First Direct: Stop extracting cookie files to RAM for Animepahe.
        # Instead, we pass the browser name to MPV and force ytdl=yes.
        # This allows MPV to handle the Kwik.cx decryption natively and faster.

        cookies_browser = None
        if is_other_cookies_enabled and browser and browser != "None":
            cookies_browser = browser

        # Animepahe/Kwik vault CDNs strictly require kwik.cx as the referer and origin
        # even for owocdn/uwucdn mirror domains.
        referer = "https://kwik.cx/"
        origin = "https://kwik.cx"

        # Detection for direct .m3u8 streams vs landing pages
        is_direct_vault = (".m3u8" in url.lower()) and ("owocdn" in url or "uwucdn" in url or VAULT_RE.search(url))

        # Anti-bot args for yt-dlp just in case it's used elsewhere (landing pages)
        ytdl_args = "extractor-args=generic:impersonate;youtube:player_client=android+ios"

        return {
            "success": True,
            "url": url,
            "headers": {
                "User-Agent": effective_user_agent,
                "Referer": referer,
                "Origin": origin,
            },
            "ytdl_raw_options": ytdl_args if not is_direct_vault else None,

            # Only use ytdl for kwik.cx pages or unknown mirrors.
            # Direct vault streams MUST use native ffmpeg to avoid Cloudflare challenges.
            "use_ytdl_mpv": not is_direct_vault,
            "is_youtube": False,
            "disable_http_persistent": False,
            "cookies_file": None,
            "cookies_browser": cookies_browser if not is_direct_vault else None
        }

    # --- Case 1b: Generic Direct Stream Detection ---
    if DIRECT_STREAM_RE.search(url) and not YOUTUBE_RE.search(url):
        logging.info(f"Direct stream URL detected: {url}. Skipping yt-dlp resolution.")
        return {
            "success": True,
            "url": url,
            "headers": {"User-Agent": effective_user_agent},
            "ytdl_raw_options": None,
            "use_ytdl_mpv": False,
            "is_youtube": False
        }

    # --- Case 2: YouTube URLs ---
    is_yt = YOUTUBE_RE.search(url)

    if is_yt:
        # 2a. Handle Playlist Expansion (REQUIRES COOKIES FILE for Python to read)
        if is_youtube_playlist_url(url):
            if check_cancelled and check_cancelled():
                raise RuntimeError("Launch cancelled by user.")
            try:
                logging.info(f"Expanding YouTube playlist: {url}")
                cmd = [
                    ytdlp_bin,
                    '--flat-playlist',
                    '--print', '%(title)s|%(webpage_url)s'
                ]

                if is_yt_ignore_config_enabled:
                    cmd.insert(1, '--ignore-config')

                cookies_file = None
                cookies_browser = None

                if browser and browser != "None":
                    if is_yt_enabled and is_yt_cookies_enabled:
                        # For expansion, we MUST extract to file so Python can use it
                        cookies_file = get_cookies_file(browser, url, ignore_config=is_yt_ignore_config_enabled)
                        if cookies_file:
                            cmd.extend(['--cookies', cookies_file])
                            # Also pass browser name for the entries themselves to use later
                            cookies_browser = browser
                        else:
                            # Fallback if extraction fails
                            cmd.extend(['--cookies-from-browser', browser])
                            cookies_browser = browser

                cmd.extend(['--', url])

                result = subprocess.run(cmd, capture_output=True, text=True, check=True, timeout=30, env=security.get_scrubbed_env())
                lines = result.stdout.strip().split('\n')

                entries = []
                for line in lines:
                    if '|' in line:
                        title, webpage_url = line.rsplit('|', 1)
                        title = file_io.sanitize_string(title.strip())
                        webpage_url = file_io.sanitize_string(webpage_url.strip(), is_filename=False, is_url=True)
                        if not security.is_safe_web_url(webpage_url):
                            continue

                        ytdl_opts = []
                        # NOTE: We do NOT append "cookies=" here.
                        # We will pass cookies_browser to MPV instead.

                        entries.append({
                            "title": title,
                            "url": webpage_url,
                            "original_url": webpage_url,
                            "is_youtube": True,
                            "use_ytdl_mpv": True,
                            "disable_http_persistent": False,
                            "headers": {"User-Agent": effective_user_agent},
                            "ytdl_raw_options": ",".join(ytdl_opts) if ytdl_opts else None,
                            "cookies_file": None, # Prefer browser name
                            "cookies_browser": cookies_browser, # NEW
                            "mark_watched": is_mark_watched_enabled and is_yt_cookies_enabled,
                            "ytdl_format": ytdl_format
                        })

                if entries:
                    return {
                        "success": True,
                        "is_playlist": True,
                        "entries": entries,
                        "url": url,
                        "use_ytdl_mpv": False,
                        "is_youtube": True,
                        "headers": {"User-Agent": effective_user_agent}
                    }
            except Exception as e:
                logging.warning(f"Failed to expand YouTube playlist: {e}")

        # 2b. Handle Single YouTube Video
        yt_fallback_response = {
            "success": True,
            "url": url,
            "headers": {"User-Agent": effective_user_agent},
            "use_ytdl_mpv": True,
            "is_youtube": True,
            "disable_http_persistent": False
        }

        if not is_yt_enabled:
            logging.info(f"YouTube resolution disabled in settings. Passing original URL to MPV: {url}")
            return yt_fallback_response

        try:
            cookies_file = None
            cookies_browser = None

            if is_yt_cookies_enabled and browser and browser != "None":
                # OPTIMIZATION: Do NOT extract cookies here.
                # Just pass the browser name.
                cookies_browser = browser
                # cookies_file remains None unless we hit a fallback logic later (handled by session)

            logging.info(f"YouTube resolution enabled. Using direct browser access ({cookies_browser or 'None'}) for MPV: {url}")

            return {
                "success": True,
                "url": url,
                "headers": {"User-Agent": effective_user_agent},
                "ytdl_raw_options": None,
                "use_ytdl_mpv": True,
                "is_youtube": True,
                "disable_http_persistent": False,
                "cookies_file": None, # We don't have a file yet!
                "cookies_browser": cookies_browser, # Pass the browser name
                "original_url": url,
                "mark_watched": is_mark_watched_enabled and is_yt_cookies_enabled,
                "ytdl_format": ytdl_format
            }
        except Exception as e:
            logging.warning(f"YouTube analysis failed: {e}. Falling back to original URL.")
            return yt_fallback_response

    # --- Non-HTTP(S) allowed schemes (file://, udp://, rtsp://, rtmp://, mms://) ---
    # Short-circuit before invoking yt-dlp --get-url so local/stream schemes pass directly to MPV.
    if not url.lower().startswith(security.ALLOWED_WEB_PROTOCOLS):
        logging.info(f"Non-HTTP(S) allowed stream scheme detected: {url}. Skipping yt-dlp resolution.")
        return {
            "success": True,
            "url": url,
            "headers": None,
            "ytdl_raw_options": None,
            "use_ytdl_mpv": False,
            "is_youtube": False,
            "disable_http_persistent": False,
            "cookies_file": None,
            "cookies_browser": None,
        }

    # --- Case 3: Other URLs (External resolution as fallback) ---
    try:
        cmd = [
            ytdlp_bin,
            '--force-ipv4',
            '--format', ytdl_format,
            '--get-url',
            '--geo-bypass-country', 'US',
            '--default-search', 'auto',
            '--user-agent', effective_user_agent,
        ]

        if is_yt_ignore_config_enabled:
            cmd.insert(1, '--ignore-config')

        if is_other_cookies_enabled and browser and browser != "None":
            cmd.extend(['--cookies-from-browser', browser])

        cmd.extend(['--', url])

        logging.info(f"Resolving non-YouTube URL externally: {url} with format {ytdl_format}")
        result = subprocess.run(cmd, capture_output=True, text=True, check=True, timeout=30, env=security.get_scrubbed_env())
        urls = [line.strip() for line in result.stdout.splitlines() if line.strip()]

        if not urls:
            raise ValueError("yt-dlp returned no URL.")

        for u in urls:
            if not is_safe_url(u):
                logging.warning(f"Security: Blocked unsafe resolved stream URL: {u}")
                return {"success": False, "error": "Security Block: Resolved stream URL points to restricted network."}

        if len(urls) > 1:
            logging.info(f"yt-dlp returned {len(urls)} URLs (separate video/audio); falling back to MPV ytdl for: {url}")
            return {
                "success": True,
                "url": url,
                "headers": {"User-Agent": effective_user_agent},
                "ytdl_raw_options": None,
                "use_ytdl_mpv": True,
                "is_youtube": False,
                "disable_http_persistent": False,
                "cookies_file": None,
                "cookies_browser": browser if (is_other_cookies_enabled and browser and browser != "None") else None
            }

        return {
            "success": True,
            "url": urls[0],
            "headers": {"User-Agent": effective_user_agent},
            "ytdl_raw_options": None,
            "use_ytdl_mpv": False,
            "is_youtube": False,
            "disable_http_persistent": False,
            "cookies_file": None,
            "cookies_browser": None
        }

    except subprocess.CalledProcessError as e:
        return {"success": False, "error": f"yt-dlp error: {e.stderr.strip()}"}
    except Exception as e:
        return {"success": False, "error": f"Bypass script error: {str(e)}"}

def normalize_url(url):
    """
    Normalizes a URL by removing common tracking parameters and fragments.
    Used for robust matching between MPV reality and browser shards.
    """
    if not url or not isinstance(url, str):
        return url

    try:
        from urllib.parse import urlparse, urlunparse, parse_qsl, urlencode
        u = urlparse(url)
        # Remove fragments (where our ID usually lives, but also site-specific ones)
        # Remove tracking query parameters
        query = dict(parse_qsl(u.query))
        for p in ['t', 'index', 'start', 'ab_channel', 'attr_tag', 'si', 'feature', 'pp']:
            query.pop(p, None)

        new_query = urlencode(sorted(query.items()))
        return urlunparse((u.scheme, u.netloc, u.path, u.params, new_query, ""))
    except Exception as e:
        logging.debug(f"Failed to normalize URL {url}: {e}")
        return url

if __name__ == "__main__":
    if len(sys.argv) < 5:
        print(json.dumps({"success": False, "error": "Missing arguments."}), file=sys.stderr)
        sys.exit(1)

    url = sys.argv[1]
    browser = sys.argv[2]
    youtube_enabled = sys.argv[3]
    user_agent = sys.argv[4]

    result = run_bypass_logic(url, browser, youtube_enabled, user_agent)
    print(json.dumps(result))

    if not result.get("success"):
        sys.exit(1)
