import uuid
import logging
from . import security

class ItemProcessor:
    def __init__(self, services, send_message, file_io, metadata_cache=None, task_manager=None):
        self.services = services
        self.send_message = send_message
        self.file_io = file_io
        self.metadata_cache = metadata_cache
        self.task_manager = task_manager

    def ensure_id(self, item):
        """Ensures an item has a unique ID."""
        if not item.get('id'):
            item['id'] = str(uuid.uuid4())
        return item

    def enrich_single_item(self, item, folder_id=None, session_cookies=None, sync_lock=None, settings=None, session=None, quiet=False):
        """
        Enriches a single item using bypass scripts and sanitization.
        Returns a list of items (can be more than one if it's a playlist expansion).
        """
        if not isinstance(item, dict):
            return []

        url = item.get('url')
        if not url or not security.is_safe_url(url):
            logging.warning(f"[ItemProcessor] Item blocked by security checks; skipping: {item.get('title') or 'untitled'}")
            if not quiet:
                self.send_message({"action": "log_from_native_host", "log": {"text": "Item blocked: URL failed security validation.", "type": "error"}})
            return []

        if item.get('enriched'):
            return [item]

        if session and getattr(session, 'launch_cancelled', False):
            raise RuntimeError("Launch cancelled by user.")

        self.ensure_id(item)

        # Ensure it has an original URL
        if not item.get('original_url'):
            item['original_url'] = url

        # --- Layer 0: Global Metadata Cache ---
        if self.metadata_cache:
            cached = self.metadata_cache.get(url)
            if cached:
                logging.debug(f"[ItemProcessor] Global cache hit for: {url}")
                item.update({
                    "title": cached.get("title") or item.get("title"),
                    "headers": cached.get("headers"),
                    "is_youtube": cached.get("is_youtube"),
                    "use_ytdl_mpv": cached.get("use_ytdl_mpv"),
                    "ytdl_format": cached.get("ytdl_format"),
                    "cookies_browser": cached.get("cookies_browser"),
                    "disable_http_persistent": cached.get("disable_http_persistent", False),
                    "mark_watched": cached.get("mark_watched", False),
                    "enriched": True
                })
                return [item]

        if settings is None:
            settings = self.file_io.get_settings()

        # Run bypass analysis
        logging.info(f"[ItemProcessor] Applying bypass script for: {url}")
        res = self.services.apply_bypass_script(item, self.send_message, settings=settings, session=session, quiet=quiet)
        (
            processed_url, headers, ytdl_opts, use_ytdl, is_yt, entries,
            disable_http, cookies_file, mark_watched, ytdl_fmt, cookies_browser
        ) = res

        if not processed_url and not entries:
            logging.warning(f"[ItemProcessor] Item blocked by security checks; skipping: {item.get('title') or 'untitled'}")
            if not quiet:
                self.send_message({"action": "log_from_native_host", "log": {"text": "Item blocked: URL failed security validation.", "type": "error"}})
            return []
        if entries:
            processed_entries = []
            for entry in entries:
                self.ensure_id(entry)
                if not entry.get('original_url'):
                    entry['original_url'] = entry.get('url')
                entry['is_youtube'] = True
                entry.setdefault('use_ytdl_mpv', False)
                if cookies_browser: entry['cookies_browser'] = cookies_browser
                if cookies_file: entry['cookies_file'] = cookies_file

                # Cache individual entries if possible
                if self.metadata_cache:
                    self.metadata_cache.set(entry['url'], entry)

                processed_entries.append(entry)
            return processed_entries

        # Update item with results
        item['url'] = processed_url
        item['original_url'] = item.get('original_url') or item.get('url')
        item['ytdl_format'] = ytdl_fmt

        if headers:
            if not item.get('headers'):
                item['headers'] = headers
            else:
                item['headers'] = {**headers, **item['headers']}

        if ytdl_opts:
            item['ytdl_raw_options'] = self.file_io.merge_ytdlp_options(item.get('ytdl_raw_options'), ytdl_opts, allow_settings_flags=False)

        item['use_ytdl_mpv'] = use_ytdl
        item['is_youtube'] = is_yt
        item['disable_http_persistent'] = disable_http
        item['cookies_file'] = cookies_file
        item['cookies_browser'] = cookies_browser
        item['mark_watched'] = mark_watched

        if cookies_file and session_cookies is not None:
            if sync_lock:
                with sync_lock:
                    session_cookies.add(cookies_file)
            else:
                session_cookies.add(cookies_file)

        item['enriched'] = True

        # --- Save to Global Cache ---
        # Never cache externally resolved ephemeral stream URLs (processed_url != original url and not use_ytdl)
        # so future plays re-resolve fresh CDN links instead of replaying the HTML landing page directly.
        if self.metadata_cache and not (processed_url != url and not use_ytdl):
            self.metadata_cache.set(url, item)

        return [item]

    def resolve_input_items(self, url_items_or_m3u, enriched_items_list, headers):
        """Resolves raw input (URL, Path, M3U content, or List) into a list of items."""
        if enriched_items_list is not None:
            return enriched_items_list, False

        if isinstance(url_items_or_m3u, list):
            return url_items_or_m3u, True
        if isinstance(url_items_or_m3u, dict):
            return [url_items_or_m3u], True

        if not isinstance(url_items_or_m3u, str):
            return [], False

        # String-based input (URL, Path, or raw M3U)
        from urllib.parse import urlparse
        from .m3u_parser import parse_m3u
        from .url_analyzer import is_youtube_playlist_url
        from . import security
        import os

        # 1. YouTube Playlist Check
        if is_youtube_playlist_url(url_items_or_m3u):
            logging.info(f"Expanding YouTube playlist: {url_items_or_m3u}")
            res = self.services.apply_bypass_script({'url': url_items_or_m3u}, self.send_message)
            entries = res[5] # entries index
            if entries:
                return entries, True
            return [{'url': url_items_or_m3u}], True

        # 2. File Path Check
        if url_items_or_m3u.lower().endswith(('.m3u', '.m3u8')) and os.path.exists(url_items_or_m3u):
            if self.file_io.validate_safe_path(url_items_or_m3u):
                with open(url_items_or_m3u, 'r', encoding='utf-8') as f:
                    return parse_m3u(f.read()), True
            else:
                logging.error(f"Security: Blocked unsafe local M3U path: {url_items_or_m3u}")
                return [], False

        # 3. URL Check
        if urlparse(url_items_or_m3u).scheme in ['http', 'https']:
            if not security.is_safe_web_url(url_items_or_m3u):
                logging.error(f"SSRF Protection: Blocked access to {url_items_or_m3u}")
                return [], False

            m3u_content = self._fetch_remote_m3u(url_items_or_m3u, headers)
            if m3u_content:
                return parse_m3u(m3u_content), True
            return [{'url': url_items_or_m3u}], True

        # 4. Raw M3U fallback
        return parse_m3u(url_items_or_m3u), True

    MAX_M3U_BYTES = 2 * 1024 * 1024  # 2 MiB cap for remote M3U playlists
    _BINARY_CONTENT_TYPE_PREFIXES = ('video/', 'audio/', 'image/', 'application/octet-stream')

    def _fetch_remote_m3u(self, url, headers):
        """Fetches M3U content from a remote URL."""
        from urllib.request import (
            Request,
            OpenerDirector,
            HTTPHandler,
            HTTPSHandler,
            HTTPRedirectHandler,
            HTTPErrorProcessor,
            HTTPDefaultErrorHandler,
        )
        from urllib.error import HTTPError
        from . import security

        if not security.is_safe_web_url(url):
            logging.error(f"SSRF Protection: Blocked fetch of unsafe M3U URL: {url}")
            return None

        class SafeRedirectHandler(HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                if not security.is_safe_web_url(newurl):
                    logging.error(f"SSRF Protection: Blocked unsafe redirect to: {newurl}")
                    raise HTTPError(newurl, 403, "Blocked unsafe redirect", headers, fp)
                return super().redirect_request(req, fp, code, msg, headers, newurl)

        try:
            fetch_headers = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'}
            if headers:
                fetch_headers.update(security.sanitize_http_headers(headers))
            req = Request(url, headers=fetch_headers)
            opener = OpenerDirector()
            for handler in (
                HTTPHandler(),
                HTTPSHandler(),
                SafeRedirectHandler(),
                HTTPErrorProcessor(),
                HTTPDefaultErrorHandler(),
            ):
                opener.add_handler(handler)
            with opener.open(req, timeout=10) as response:
                content_type = ""
                if hasattr(response, "headers") and response.headers is not None:
                    content_type = str(response.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                if content_type and any(content_type.startswith(prefix) for prefix in self._BINARY_CONTENT_TYPE_PREFIXES):
                    logging.info(f"Skipping M3U fetch for binary Content-Type '{content_type}': {url}")
                    return None
                raw_bytes = response.read(self.MAX_M3U_BYTES + 1)
                if len(raw_bytes) > self.MAX_M3U_BYTES:
                    logging.warning(f"Aborted remote M3U fetch: response exceeded {self.MAX_M3U_BYTES} bytes for {url}")
                    return None
                return raw_bytes.decode('utf-8')
        except Exception as e:
            logging.error(f"Failed to fetch remote M3U: {e}")
            return None
