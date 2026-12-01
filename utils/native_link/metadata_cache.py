import os
import logging
import time
from urllib.parse import urlparse

class MetadataCache:
    """
    Global persistent metadata cache for URLs.
    Prevents redundant yt-dlp calls and API hits.
    """
    def __init__(self, data_dir, file_io):
        self.cache_dir = os.path.join(data_dir, "metadata_cache")
        self.file_io = file_io
        try:
            os.makedirs(self.cache_dir, exist_ok=True)
        except Exception as e:
            logging.warning(f"[MetadataCache] Could not create cache dir: {e}")

    def _get_cache_path(self, url):
        try:
            parsed = urlparse(url)
            domain = parsed.netloc or "unknown"
            # Sanitize domain for filename safety
            safe_domain = "".join([c if c.isalnum() or c in ".-" else "_" for c in domain])
            return os.path.join(self.cache_dir, f"{safe_domain}.json")
        except Exception as e:
            logging.debug(f"[MetadataCache] Fallback to generic cache path for {url}: {e}")
            return os.path.join(self.cache_dir, "generic.json")

    def get(self, url):
        """Retrieves cached metadata for a URL."""
        if not url:
            return None

        path = self._get_cache_path(url)
        if not os.path.exists(path):
            return None

        try:
            with self.file_io.FileLock(path):
                # Use file_io for robust loading
                cache = self.file_io._safe_json_load(path)
                entry = cache.get(url)

                if entry:
                    # Optional: check expiration (e.g. 7 days)
                    if time.time() - entry.get("cached_at", 0) > 604800:
                        return None
                    return entry
        except Exception as e:
            logging.debug(f"[MetadataCache] Load error for {url}: {e}")
        return None

    def set(self, url, metadata):
        """Saves metadata for a URL to the global cache."""
        if not url or not isinstance(metadata, dict):
            return

        # Never cache externally resolved ephemeral stream URLs
        resolved_url = metadata.get("url")
        if resolved_url and resolved_url != url and not metadata.get("use_ytdl_mpv"):
            logging.debug(f"[MetadataCache] Skipping cache for externally resolved stream URL: {url}")
            return

        path = self._get_cache_path(url)
        try:
            # Extract only stable metadata (no session-specific RAM paths)
            stable_meta = {
                "title": metadata.get("title"),
                "headers": metadata.get("headers"),
                "is_youtube": metadata.get("is_youtube"),
                "use_ytdl_mpv": metadata.get("use_ytdl_mpv"),
                "ytdl_format": metadata.get("ytdl_format"),
                "cookies_browser": metadata.get("cookies_browser"),
                "disable_http_persistent": metadata.get("disable_http_persistent", False),
                "mark_watched": metadata.get("mark_watched", False),
                "cached_at": time.time()
            }

            # Don't cache if no useful info
            if not stable_meta["title"] and not stable_meta["headers"]:
                return

            with self.file_io.FileLock(path):
                cache = self.file_io._safe_json_load(path)
                cache[url] = stable_meta

                # Limit cache size per domain shard (e.g. 1000 items)
                if len(cache) > 1000:
                    # Remove oldest entries
                    sorted_urls = sorted(cache.keys(), key=lambda x: cache[x].get("cached_at", 0))
                    for i in range(len(cache) - 1000):
                        del cache[sorted_urls[i]]

                self.file_io._atomic_json_dump(cache, path)
        except Exception as e:
            logging.warning(f"[MetadataCache] Save error for {url}: {e}")

    def list_shards(self):
        """Returns a list of all available domain shards."""
        try:
            return [f[:-5] for f in os.listdir(self.cache_dir) if f.endswith(".json")]
        except Exception as e:
            logging.debug(f"[MetadataCache] Error listing shards: {e}")
            return []

    def get_shard(self, shard_name):
        """Returns the full content of a specific shard."""
        safe_shard = "".join([c if c.isalnum() or c in "._-" else "_" for c in str(shard_name or "")])
        if not safe_shard or safe_shard in (".", "..") or ".." in safe_shard:
            return {}
        path = os.path.join(self.cache_dir, f"{safe_shard}.json")
        if not os.path.exists(path):
            return {}
        with self.file_io.FileLock(path):
            return self.file_io._safe_json_load(path)
