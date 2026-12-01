import logging
import re
import uuid
from .context import BackendContext
from .. import security

_STREAM_BUFFER_SIZE_RE = re.compile(r'^[0-9]+[KMGkmg]?$')

class BaseHandler:
    def __init__(self, ctx: BackendContext):
        self.ctx = ctx
        # Aliases for easier access while maintaining some compatibility
        self.mpv_session = ctx.mpv
        self.file_io = ctx.io
        self.services = ctx.services
        self.ipc_utils = ctx.ipc
        self.send_message = ctx.sender
        self._item_processor = None
        self._server_token = None

    @property
    def item_processor(self):
        if self._item_processor is None:
            from ..item_processor import ItemProcessor
            self._item_processor = ItemProcessor(
                self.ctx.services, self.ctx.sender, self.ctx.io,
                metadata_cache=getattr(self.ctx, 'metadata_cache', None),
                task_manager=getattr(self.ctx, 'task_manager', None)
            )
        return self._item_processor

    @item_processor.setter
    def item_processor(self, value):
        self._item_processor = value

    @property
    def server_token(self):
        if self._server_token is None:
            existing_token = getattr(self.mpv_session, 'current_token', None)
            if isinstance(existing_token, str) and existing_token:
                self._server_token = existing_token
                logging.info("[PY] BaseHandler: Restored existing session token.")
            else:
                self._server_token = uuid.uuid4().hex
                logging.debug("[PY] BaseHandler: Generated new session token.")
        return self._server_token

    @server_token.setter
    def server_token(self, value):
        self._server_token = value

    def _get_merged_settings(self, request_settings):
        """Merges global settings with request-specific overrides."""
        settings = self.file_io.get_settings()
        if request_settings:
            # Handle both dict and object with __dict__
            attrs = request_settings.__dict__ if hasattr(request_settings, '__dict__') else request_settings
            for key, value in attrs.items():
                if value is None:
                    continue
                if key in ('ffmpeg_path', 'ytdlp_path'):
                    if not isinstance(value, str) or not security.is_safe_executable_path(value, setting_key=key):
                        logging.warning(f"[PY][SEC] Dropped invalid settings override for {key}.")
                        continue
                elif key == 'stream_buffer_size':
                    buf_str = str(value).strip()
                    if not _STREAM_BUFFER_SIZE_RE.match(buf_str):
                        logging.warning(f"[PY][SEC] Dropped invalid settings override for stream_buffer_size: '{value}'.")
                        continue
                    value = buf_str
                elif key == 'ytdlp_concurrent_fragments':
                    if isinstance(value, bool):
                        logging.warning(f"[PY][SEC] Dropped boolean override for ytdlp_concurrent_fragments: '{value}'.")
                        continue
                    try:
                        value = int(value)
                    except (ValueError, TypeError):
                        logging.warning(f"[PY][SEC] Dropped invalid override for ytdlp_concurrent_fragments: '{value}'.")
                        continue
                settings[key] = value
        return settings
