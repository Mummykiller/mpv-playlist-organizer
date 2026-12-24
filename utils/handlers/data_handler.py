import json
import logging
import os
import subprocess
import platform
import threading
from .base_handler import BaseHandler
from .registry import command
from .. import native_link, security
from ..smart_reorder import SmartReorder

MAX_JS_DIAGNOSTICS_BYTES = 100 * 1024

class DataHandler(BaseHandler):
    def __init__(self, ctx):
        super().__init__(ctx)

    @command('log_event')
    def handle_log_event(self, request: native_link.LogRequest):
        level_map = {
            "DEBUG": logging.DEBUG,
            "INFO": logging.INFO,
            "WARN": logging.WARNING,
            "WARNING": logging.WARNING,
            "ERROR": logging.ERROR,
            "CRITICAL": logging.CRITICAL,
            "FATAL": logging.CRITICAL,
        }
        level_name = str(request.level or "INFO").upper()
        level = level_map.get(level_name, logging.INFO)

        msg = str(request.message or "")[:4096]
        stack = str(getattr(request, 'stack', None) or "")[:4096]

        # If it's an error from the frontend/browser, route it to the dedicated browser_errors log
        if level in (logging.ERROR, logging.CRITICAL):
            browser_logger = logging.getLogger("browser_errors")
            formatted = f"[{request.context}] {msg}"
            if stack:
                formatted += f"\n  Stack: {stack}"
            browser_logger.error(formatted)

        # Log it using the standard logger
        logging.log(level, f"[JS-{request.context}] {msg}")
        return native_link.success()

    @command('log_browser_error')
    def handle_log_browser_error(self, request: native_link.LogBrowserErrorRequest):
        browser_logger = logging.getLogger("browser_errors")
        msg = str(request.message or "")[:4096]
        stack = str(getattr(request, 'stack', None) or "")[:4096]
        formatted = f"[{request.context}] {msg}"
        if stack:
            formatted += f"\n  Stack: {stack}"
        browser_logger.error(formatted)
        return native_link.success()

    @command('save_browser_diagnostics')
    def handle_save_browser_diagnostics(self, request: native_link.DataSyncRequest):
        snapshot = request.data
        if not isinstance(snapshot, dict):
            return native_link.failure("Invalid browser diagnostics payload.")
        try:
            raw_json = json.dumps(snapshot, ensure_ascii=False, default=str)
            if len(raw_json.encode('utf-8')) > MAX_JS_DIAGNOSTICS_BYTES:
                return native_link.failure("Browser diagnostics snapshot exceeds size limit.")
            masked_json = security.mask_path(raw_json, self.ctx.data_dir, self.ctx.script_dir)
            target_path = os.path.join(self.ctx.data_dir, "browser_diagnostics.json")
            tmp_path = f"{target_path}.{os.getpid()}.{threading.get_ident()}.tmp"
            flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
            if hasattr(os, "O_NOFOLLOW"):
                flags |= os.O_NOFOLLOW
            fd = os.open(tmp_path, flags, 0o600)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    fh.write(masked_json)
                    fh.flush()
                    os.fsync(fh.fileno())
            except Exception:
                try:
                    os.unlink(tmp_path)
                except OSError as rm_err:
                    logging.debug(f"[PY][Diag] Cleanup of temp diagnostics snapshot failed: {rm_err}")
                raise
            os.replace(tmp_path, target_path)
            return native_link.success()
        except Exception as exc:
            logging.debug(f"[PY][Diag] Failed to persist browser diagnostics snapshot: {exc}")
            return native_link.failure("Failed to save browser diagnostics snapshot.")

    @command('get_unified_diagnostics')
    def handle_get_unified_diagnostics(self, request: native_link.DataSyncRequest):
        # Safely flush active log handlers without tearing down QueueListener/root.handlers
        from utils import logger as logger_module
        with logger_module._init_lock:
            resolved_dir = logger_module._active_data_dir or self.ctx.data_dir
            listener = logger_module._listener
            handlers = list(listener.handlers) if listener else []
        for handler in handlers:
            try:
                handler.flush()
            except Exception as e:
                logging.debug(f"[PY][Diag] Could not flush log handler {handler}: {e}")

        js_diagnostics = request.data or {}
        try:
            raw_js_diag = json.dumps(js_diagnostics, default=str)
            raw_js_bytes = len(raw_js_diag.encode('utf-8'))
            if raw_js_bytes > MAX_JS_DIAGNOSTICS_BYTES:
                js_diagnostics = {
                    "truncated": True,
                    "original_bytes": raw_js_bytes,
                    "preview": security.mask_path(
                        raw_js_diag[:MAX_JS_DIAGNOSTICS_BYTES],
                        resolved_dir,
                        self.ctx.script_dir,
                    ),
                }
        except Exception as diag_err:
            logging.debug(f"[PY][Diag] Could not measure js_diagnostics size: {diag_err}")
            js_diagnostics = {"truncated": True}

        def read_tail(filename, kb=100):
            path = os.path.join(resolved_dir, filename)
            if not os.path.exists(path):
                return f"[File not found: {filename}]"
            try:
                size = os.path.getsize(path)
                read_size = min(size, kb * 1024)
                with open(path, 'rb') as f:
                    if size > read_size:
                        f.seek(-read_size, 2)
                    content = f.read().decode('utf-8', errors='replace')
                    return security.mask_path(content, resolved_dir, self.ctx.script_dir)
            except Exception as e:
                return security.mask_path(f"[Error reading {filename}: {e}]", resolved_dir, self.ctx.script_dir)

        native_log = read_tail("native_host.log")
        ipc_log = read_tail("ipc_events.log")
        browser_log = read_tail("browser_errors.log")

        import sys
        system_info = {
            "python_version": sys.version,
            "platform": platform.platform(),
            "data_dir": "<DATA_DIR>"
        }

        diag_collector = getattr(self.ctx, 'diagnostic_collector', None)
        native_errors = diag_collector.get_errors() if diag_collector else []

        return native_link.success({
            "js_diagnostics": js_diagnostics,
            "native_diagnostics": native_errors,
            "native_log": native_log,
            "ipc_log": ipc_log,
            "browser_log": browser_log,
            "system_info": system_info
        })

    @command('export_data')
    def handle_export_data(self, request: native_link.DataSyncRequest):
        data = request.data
        if data is None:
            return native_link.failure("No data provided.")

        if request.is_incremental:
            success = self.file_io.save_library_batch(data, is_incremental=True)
            if success:
                return native_link.success(message="Incremental sync complete.", log={"text": "[Native Host]: Incremental sync complete.", "type": "info"})
            else:
                return native_link.failure("Incremental sync failed.")
        else:
            res = self.file_io.write_folders_file(data)
            if res["success"]:
                res["log"] = {"text": "[Native Host]: Data export successful.", "type": "info"}
            return res

    @command('export_playlists')
    def handle_export_playlists(self, request: native_link.DataSyncRequest):
        if not request.data or not request.filename:
            return native_link.failure("Missing data or filename.")
        res = self.file_io.write_export_file(request.filename, request.data, subfolder=request.subfolder)
        if res["success"]:
            res["log"] = {"text": f"[Native Host]: Playlist '{request.filename}' exported successfully.", "type": "info"}
        return res

    @command('export_all_playlists_separately')
    def handle_export_all_separately(self, request: native_link.DataSyncRequest):
        folders = request.data
        custom_names = request.custom_names if isinstance(request.custom_names, dict) else {}
        if not isinstance(folders, dict) or not folders:
            return native_link.failure("No folder data provided.")
        count = 0
        for idx, (f_id, f_data) in enumerate(folders.items(), start=1):
            if not isinstance(f_data, dict) or 'playlist' not in f_data:
                continue
            target_name = custom_names.get(f_id, f_id)
            if not isinstance(target_name, str):
                target_name = str(f_id)
            safe_name = "".join(c if c.isalnum() or c in ('-', '_', ' ') else '_' for c in target_name).strip(" ._")
            if not safe_name:
                safe_name = f"playlist_{idx}"
            if self.file_io.write_export_file(safe_name, f_data)["success"]:
                count += 1
        return native_link.success(message=f"Successfully exported {count} playlists.")

    @command('list_import_files')
    def handle_list_import_files(self, request: native_link.BaseRequest):
        return self.file_io.list_import_files()

    @command('import_from_file')
    def handle_import_from_file(self, request: native_link.DataSyncRequest):
        if not request.filename: return native_link.failure("No filename provided.")
        try:
            export_dir_real = os.path.realpath(self.file_io.EXPORT_DIR)
            target_path = os.path.join(export_dir_real, request.filename)
            filepath = os.path.realpath(target_path)
            if os.path.commonpath([export_dir_real, filepath]) != export_dir_real or not filepath.lower().endswith('.json'):
                msg = "Access denied: Path outside export directory."
                return native_link.failure(msg, log={"text": f"[Native Host]: {msg}", "type": "error"})

            with open(filepath, 'r', encoding='utf-8') as f:
                import json
                data = json.load(f)
                return native_link.success(data=data, preserve_data_keys=True)
        except Exception as e:
            msg = f"Failed to read or parse file: {e}"
            return native_link.failure(msg, log={"text": f"[Native Host]: {msg}", "type": "error"})

    @command('open_export_folder')
    def handle_open_export_folder(self, request: native_link.BaseRequest):
        try:
            os.makedirs(self.file_io.EXPORT_DIR, exist_ok=True)
            path = os.path.abspath(self.file_io.EXPORT_DIR)
            platform_name = platform.system()
            popen_kwargs = {
                'stdin': subprocess.DEVNULL,
                'stdout': subprocess.DEVNULL,
                'stderr': subprocess.DEVNULL,
            }
            if platform_name == "Windows":
                proc = subprocess.Popen(['explorer', os.path.normpath(path)], **popen_kwargs)
            elif platform_name == "Darwin":
                proc = subprocess.Popen(['open', path], start_new_session=True, **popen_kwargs)
            else:
                proc = subprocess.Popen(['xdg-open', path], start_new_session=True, **popen_kwargs)
            threading.Thread(target=proc.wait, daemon=True).start()
            return native_link.success(message="Opening export folder.")
        except Exception as e:
            msg = f"Failed to open folder: {e}"
            return native_link.failure(msg, log={"text": f"[Native Host]: {msg}", "type": "error"})

    @command('get_metadata_cache')
    def handle_get_metadata_cache(self, request: native_link.DataSyncRequest):
        """Returns the global metadata cache for a specific shard or all shards."""
        if hasattr(request, 'shard') and request.shard:
            data = self.ctx.metadata_cache.get_shard(request.shard)
            return native_link.success({"shard": request.shard, "data": data}, preserve_data_keys=True)
        else:
            shards = self.ctx.metadata_cache.list_shards()
            return native_link.success({"shards": shards})

    @command('cancel_task')
    def handle_cancel_task(self, request: native_link.DataSyncRequest):
        """Cancels a specific background task by ID."""
        task_id = getattr(request, 'task_id', None)
        if task_id:
            self.ctx.task_manager.cancel_job(task_id)
            return native_link.success(message=f"Task {task_id} cancellation requested.")
        return native_link.failure("Missing task_id.")

    @command('get_smart_reorder')
    def handle_get_smart_reorder(self, request: native_link.DataSyncRequest):
        folder_id = getattr(request, 'folder_id', None)
        if not folder_id:
            return native_link.failure("No folder ID provided.")

        try:
            new_playlist = []
            def _reorder_shard(playlist, _index_entry):
                nonlocal new_playlist
                if not playlist:
                    new_playlist = []
                    return None
                reorderer = SmartReorder(threshold=0.85)
                new_playlist = reorderer.organize(playlist)
                return new_playlist

            self.file_io.update_shard(folder_id, _reorder_shard, update_index=True)
            return native_link.success({"playlist": new_playlist})
        except Exception as e:
            logging.error(f"Smart reorder failed: {e}")
            return native_link.failure(str(e))
