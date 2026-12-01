import re
import sys
import os
import logging

# Prevent __pycache__ generation
sys.dont_write_bytecode = True
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'

from typing import List, Dict, Optional
import file_io
from . import security

def parse_m3u(m3u_content: str) -> List[Dict]:
    """
    Parses M3U content, extracting URLs, titles, and custom per-item headers
    and yt-dlp options based on custom EXT-X- tags.
    """
    # Remove BOM if present
    if m3u_content.startswith('\ufeff'):
        m3u_content = m3u_content[1:]

    lines = m3u_content.strip().split('\n')
    url_items = []

    current_title: Optional[str] = None
    current_headers: Dict[str, str] = {}
    current_ytdl_options: List[str] = []

    def extract_pairs(s):
        """Extracts Key=Value or Key:Value pairs, supporting quoted values and pipes."""
        if not s:
            return []

        # If pipes are present, we use a simple split as they are considered safe delimiters
        if '|' in s:
            pairs = []
            for segment in s.split('|'):
                if '=' in segment:
                    pairs.append(segment.split('=', 1))
                elif ':' in segment:
                    pairs.append(segment.split(':', 1))
            return pairs

        # Otherwise, use regex to find pairs, supporting optional quotes for values
        # Pattern: Key followed by : or = followed by (quoted string OR non-comma string)
        pattern = r'([a-zA-Z0-9_-]+)\s*[:=]\s*("[^"]*"|[^,]+)'
        matches = re.findall(pattern, s)

        # Clean up quotes from values
        return [(k.strip(), v.strip().strip('"')) for k, v in matches]

    for line in lines:
        line = line.strip()
        if not line or line.startswith('#EXTM3U'):
            continue

        if line.startswith('#EXTINF:'):
            match = re.search(r'#EXTINF:[-0-9]+,(.*)', line)
            if match:
                raw_title = match.group(1).strip()
                current_title = file_io.sanitize_string(raw_title)
            else:
                current_title = "Unknown Title"
        elif line.startswith('#EXTHTTPHEADERS:') or line.startswith('#EXT-X-HEADERS:'):
            tag = '#EXTHTTPHEADERS:' if line.startswith('#EXTHTTPHEADERS:') else '#EXT-X-HEADERS:'
            headers_str = line[len(tag):].strip()
            for k, v in extract_pairs(headers_str):
                current_headers[k] = v
        elif line.startswith('#EXTYTDLOPTIONS:') or line.startswith('#EXT-X-YTDL-OPTIONS:'):
            tag = '#EXTYTDLOPTIONS:' if line.startswith('#EXTYTDLOPTIONS:') else '#EXT-X-YTDL-OPTIONS:'
            options_str = line[len(tag):].strip()
            delimiter = '|' if '|' in options_str else ','
            for segment in options_str.split(delimiter):
                segment = segment.strip()
                if not segment or '=' not in segment:
                    continue
                k, v = segment.split('=', 1)
                clean_k = k.strip()
                clean_v = v.strip().strip('"')
                current_ytdl_options.append(f"{clean_k}={clean_v}")
        elif not line.startswith('#'):
            # This is a URL - sanitize it
            sanitized_url = file_io.sanitize_string(line, is_url=True)

            # --- Security & Format Validation ---
            # Prevent "Ghost" items from malformed files and enforce protocol allowlist + SSRF checks on URLs.
            has_scheme = bool(re.match(r'^[a-zA-Z][a-zA-Z0-9+.-]*://', sanitized_url))
            has_traversal = (
                sanitized_url.startswith('../')
                or sanitized_url.startswith('..\\')
                or '/../' in sanitized_url
                or '\\..\\' in sanitized_url
                or sanitized_url.endswith('/..')
                or sanitized_url.endswith('\\..')
            )
            is_valid_url = has_scheme and security.is_safe_url(sanitized_url)
            is_valid_path = (
                not has_scheme
                and not has_traversal
                and (
                    sanitized_url.startswith(('/', './'))
                    or (len(sanitized_url) > 2 and (sanitized_url[1:3] == ':\\' or sanitized_url[1:3] == ':/'))
                )
            )

            if not (is_valid_url or is_valid_path) or (' ' in sanitized_url and not is_valid_path):
                logging.debug(f"M3U Parser: Skipping invalid or unsafe URL/Path: {sanitized_url}")
                current_title = None
                current_headers = {}
                current_ytdl_options = []
                continue

            # --- ID Extraction ---
            # Look for the #mpv_organizer_id= fragment we inject in mpv_session.py
            extracted_id = None
            id_match = re.search(r"[#&]mpv_organizer_id=([^#&]+)", sanitized_url)
            if id_match:
                extracted_id = id_match.group(1)

            raw_ytdl_opts = ','.join(current_ytdl_options) if current_ytdl_options else None
            sanitized_ytdl_opts = (
                security.sanitize_ytdlp_options(raw_ytdl_opts, allow_settings_flags=False)
                if raw_ytdl_opts
                else None
            )

            sanitized_headers = security.sanitize_http_headers(current_headers) if current_headers else None

            url_item = {
                'url': sanitized_url,
                'title': current_title if current_title else sanitized_url,
                'headers': sanitized_headers if sanitized_headers else None,
                'ytdl_raw_options': sanitized_ytdl_opts if sanitized_ytdl_opts else None,
                'use_ytdl_mpv': False,
                'is_youtube': 'youtube.com/' in sanitized_url or 'youtu.be/' in sanitized_url
            }
            if extracted_id:
                url_item['id'] = extracted_id

            url_items.append(url_item)
            current_title = None
            current_headers = {}
            current_ytdl_options = []

    return url_items

if __name__ == '__main__':
    # Simple test case for the parser
    test_m3u_content = """
    #EXTM3U

    #EXTINF:-1,My Awesome Stream with Headers and YTDL Options
    #EXT-X-HEADERS:User-Agent=CustomPlayer/1.0|Referer=https://some-streaming-site.com
    #EXT-X-YTDL-OPTIONS:cookies-from-browser=brave|playlist-items=1-5
    https://www.youtube.com/watch?v=dQw4w9WgXcQ

    #EXTINF:-1,Another Stream with Only Headers
    #EXT-X-HEADERS:User-Agent=AnotherAgent/2.0
    https://example.com/another_stream.mp4

    #EXTINF:-1,Simple Stream
    https://example.com/simple_stream.mp4
    """

    parsed_items = parse_m3u(test_m3u_content)
    for i, item in enumerate(parsed_items):
        print(f"--- Item {i+1} ---")
        for key, value in item.items():
            print(f"{key}: {value}")
        print()

    # Test with empty M3U
    print("--- Empty M3U Test ---")
    empty_m3u = "#EXTM3U"
    print(parse_m3u(empty_m3u))

    # Test with only URLs
    print("--- URLs Only M3U Test ---")
    urls_only_m3u = """
    #EXTM3U
    http://test.com/1.m3u8
    http://test.com/2.mp4
    """
    parsed_urls_only = parse_m3u(urls_only_m3u)
    for i, item in enumerate(parsed_urls_only):
        print(f"--- Item {i+1} ---")
        for key, value in item.items():
            print(f"{key}: {value}")
        print()
