import contextvars
import logging
import pathlib
import uuid
import os
import time
from .base_handler import BaseHandler
from .registry import command
from .. import native_link, session_ipc_ops

class PlaybackHandler(BaseHandler):
    def __init__(self, ctx):
        super().__init__(ctx)
        from ..m3u_server import M3UServer
        self.m3u_server = M3UServer(ctx.script_dir, ctx.temp_playlists_dir, self.server_token)

    def _orchestrate_playback(self, request: native_link.PlaybackRequest, input_type: str):
        """
        Unified pipeline for all playback types.
        """
        logging.info(f"[PY][Handler] _orchestrate_playback start: input_type='{input_type}', folder_id='{request.folder_id}'")
        folder_id = request.folder_id or str(uuid.uuid4())
        settings = self._get_merged_settings(request.settings)

        # 1. Resolve Input
        raw_input = None
        effective_input_type = input_type

        if input_type == 'single':
            if request.url_item:
                logging.info(f"[PY][Handler] Incoming single item: '{request.url_item.get('title')}', resume_time={request.url_item.get('resume_time')}")
            # Check if we should promote to folder-level playback for managed sessions
            if not request.play_new_instance and request.folder_id:
                shard_playlist = self.file_io.get_playlist_shard(request.folder_id)
                if shard_playlist:
                    logging.info(f"[PY][Handler] Promoting single play request to folder batch for '{request.folder_id}'.")

                    # CRITICAL: Merge the latest data from request.url_item into the shard item
                    if request.url_item and request.url_item.get('id'):
                        target_id = request.url_item.get('id')
                        request.playlist_start_id = target_id

                        for i, shard_item in enumerate(shard_playlist):
                            if shard_item.get('id') == target_id:
                                # Prioritize incoming browser data for this specific item
                                # (Title, Resume Time, etc.)
                                updated_item = {**shard_item, **request.url_item}
                                shard_playlist[i] = updated_item
                                logging.info(f"[PY][Handler] Merged browser state for {target_id}. Resume: {updated_item.get('resume_time')}s")
                                break

                    raw_input = shard_playlist
                    effective_input_type = 'batch'

            if not raw_input:
                if (
                    request.url_item
                    and 'resume_time' in request.url_item
                    and not settings.get('enable_precise_resume', True)
                ):
                    request.url_item['resume_time'] = None
                raw_input = [request.url_item]
        elif input_type == 'batch':
            raw_input = request.playlist
        elif input_type == 'm3u':
            m3u_data = request.m3u_data
            if not m3u_data or 'value' not in m3u_data:
                msg = "Missing M3U data."
                logging.warning(f"[PY][Handler] {msg}")
                return native_link.failure(msg, log={"text": f"[Native Host]: {msg}", "type": "error"})
            raw_input = m3u_data['value']

        # Resolve to standard list of items
        logging.info("[PY][Handler] Resolving input items...")
        items, is_expanded = self.item_processor.resolve_input_items(
            raw_input, None, (request.url_item or {}).get('headers')
        )
        logging.info(f"[PY][Handler] Resolved {len(items) if items else 0} items.")

        if not items:
            msg = "Could not resolve any playable items."
            logging.warning(f"[PY][Handler] {msg}")
            return native_link.failure(msg, log={"text": f"[Native Host]: {msg}", "type": "error"})

        # 2. Active Session Pre-check
        pending_append_items = None
        with self.mpv_session.sync_lock:
            is_same_folder = bool(
                self.mpv_session.owner_folder_id and folder_id and
                self.mpv_session.owner_folder_id.lower() == folder_id.lower()
            )
            if not request.play_new_instance and self.mpv_session.is_alive and not getattr(self.mpv_session, 'is_closing', False) and is_same_folder:
                logging.info(f"[PY][Handler] Session already alive for folder '{folder_id}'. Checking for pause cycle or unqueued items.")
                if self.mpv_session.ipc_manager and self.mpv_session.ipc_manager.is_connected():
                    current_playing_id = self.mpv_session.ipc_manager.get_property("user-data/id", timeout=0.5)

                    should_toggle_pause = False
                    if effective_input_type == 'single' and request.url_item:
                        target_id = request.url_item.get('id')
                        if target_id and current_playing_id == target_id:
                            should_toggle_pause = True
                    elif (effective_input_type == 'batch' or effective_input_type == 'm3u') and not request.playlist_start_id:
                        self.mpv_session._sync_playlist_from_mpv()
                        current_ids = {item.get('id') for item in (self.mpv_session.playlist or []) if item.get('id')}
                        new_items = [item for item in items if self.item_processor.ensure_id(item)['id'] not in current_ids]
                        if not new_items:
                            should_toggle_pause = True
                        else:
                            logging.info(f"[PY][Handler] Active session for '{folder_id}' has {len(new_items)} new unqueued items. Appending.")
                            pending_append_items = new_items

                    if should_toggle_pause:
                        logging.info("[PY][Handler] Toggling pause for active session.")
                        self.mpv_session.ipc_manager.send({"command": ["cycle", "pause"]})
                        session_ids = [item.get('id') for item in (self.mpv_session.playlist or []) if item.get('id')]
                        return native_link.success(
                            already_active=True,
                            folder_id=folder_id,
                            is_running=True,
                            needs_append=False,
                            session_ids=session_ids
                        )

        if pending_append_items is not None:
            return self.handle_append(native_link.PlaybackRequest(
                action="append",
                folder_id=folder_id,
                url_items=pending_append_items,
                settings=request.settings
            ))

        # 3. Parallel Enrichment & Initial Launch
        logging.info("[PY][Handler] Starting enrichment and launch payload construction...")
        with self.mpv_session.sync_lock:
            had_active_session = bool(self.mpv_session.is_alive or self.mpv_session.pid)
            launch_gen = getattr(self.mpv_session, 'session_generation', 0)
        launch_payload = items if len(items) > 1 else items[0]

        # Log the intent to the browser
        if len(items) > 1:
            log_text = f"Launching batch playback ({len(items)} items) for '{folder_id}'..."
        else:
            item_title = items[0].get('title') or "Selected Item"
            log_text = f"Launching playback for: {item_title}"

        self.ctx.sender({"action": "log_from_native_host", "log": {"text": log_text, "type": "info"}})

        try:
            logging.info("[PY][Handler] Calling mpv_session.start (first pass)...")
            first_call_result = self.mpv_session.start(
                launch_payload, folder_id, settings, self.file_io,
                geometry=request.geometry, custom_width=request.custom_width,
                custom_height=request.custom_height, custom_mpv_flags=request.custom_mpv_flags,
                automatic_mpv_flags=request.automatic_mpv_flags,
                start_paused=request.start_paused, force_terminal=request.force_terminal,
                playlist_start_id=request.playlist_start_id
            )
            logging.info(f"[PY][Handler] First pass result: success={first_call_result.get('success')}, handled_directly={first_call_result.get('handled_directly')}")

            # --- CANCELLATION CHECK ---
            with self.mpv_session.sync_lock:
                is_cancelled = getattr(self.mpv_session, 'launch_cancelled', False)
                session_alive = bool(self.mpv_session.is_alive)
            if is_cancelled:
                logging.info("[PY][Handler] Launch cancelled by user during Pass 1. Aborting Pass 2.")
                return native_link.failure("Launch cancelled")

            if not first_call_result["success"] or first_call_result.get("handled_directly") or session_alive:
                return first_call_result

            # Final Launch Orchestration
            enriched_url_items = first_call_result.get("enriched_url_items")
            first_item = enriched_url_items[0] if enriched_url_items else {}
            enriched_m3u_content = first_call_result.get("enriched_m3u_content")

            target_payload = enriched_url_items
            if enriched_url_items is None and enriched_m3u_content:
                self.m3u_server.stop()
                logging.info("[PY][Handler] Starting local M3U server for M3U payload.")
                local_server_url = self.m3u_server.start(enriched_m3u_content)
                if local_server_url:
                    target_payload = local_server_url
                    logging.info(f"[PY][Handler] Local M3U server started at {local_server_url}")
            else:
                # Managed multi-item sessions launch item #1 directly and batch-append via
                # EnrichmentService; stop any prior M3UServer to prevent leaked subprocesses.
                self.m3u_server.stop()

            logging.info("[PY][Handler] Calling mpv_session.start (final pass)...")
            return self.mpv_session.start(
                target_payload, folder_id, settings, self.file_io,
                geometry=request.geometry, custom_width=request.custom_width,
                custom_height=request.custom_height, custom_mpv_flags=request.custom_mpv_flags,
                automatic_mpv_flags=request.automatic_mpv_flags,
                start_paused=request.start_paused, enriched_items_list=enriched_url_items,
                headers=first_item.get('headers'),
                ytdl_raw_options=first_item.get('ytdl_raw_options'),
                use_ytdl_mpv=any(item.get('use_ytdl_mpv', False) for item in (enriched_url_items or [])),
                is_youtube=any(item.get('is_youtube', False) for item in (enriched_url_items or [])),
                disable_http_persistent=first_item.get('disable_http_persistent', False),
                force_terminal=request.force_terminal,
                playlist_start_id=request.playlist_start_id,
                had_active_session=had_active_session
            )
        except Exception as e:
            logging.error(f"[PY][Handler] Error during playback orchestration: {e}", exc_info=True)
            if "Launch cancelled" in str(e):
                self.mpv_session.clear(session_generation=launch_gen)
                return native_link.failure("Cancelled")
            raise e

    @command('play')
    def handle_play(self, request: native_link.PlaybackRequest):
        if not request.folder_id or not request.url_item:
            return native_link.failure("Missing folder_id or url_item for play action.")
        return self._orchestrate_playback(request, 'single')

    @command('play_batch')
    def handle_play_batch(self, request: native_link.PlaybackRequest):
        if not request.folder_id or not request.playlist:
            return native_link.failure("Missing folder_id or playlist for play_batch action.")
        return self._orchestrate_playback(request, 'batch')

    @command('play_m3u')
    def handle_play_m3u(self, request: native_link.PlaybackRequest):
        return self._orchestrate_playback(request, 'm3u')

    @command('append')
    def handle_append(self, request: native_link.PlaybackRequest):
        url_item = request.url_item
        url_items_list = request.url_items
        folder_id = request.folder_id
        if not folder_id or (not url_item and not url_items_list):
            return native_link.failure("Missing folder_id or items for append action.")

        canonical_id = self.file_io._get_canonical_folder_id(folder_id)

        with self.mpv_session.sync_lock:
            is_alive = bool(self.mpv_session.is_alive)
            owner_folder = self.mpv_session.owner_folder_id

        if not is_alive:
            return native_link.failure("No active session.")
        if owner_folder and owner_folder.lower() != canonical_id.lower():
            return native_link.failure("Folder mismatch for append_batch.")

        items_to_process = url_items_list if url_items_list else [url_item]
        settings = self._get_merged_settings(request.settings)

        job_id = None
        if len(items_to_process) > 1:
            log_msg = f"Appending {len(items_to_process)} items to playlist '{canonical_id}'..."
            self.ctx.sender({"action": "log_from_native_host", "log": {"text": log_msg, "type": "info"}})
            job_id = self.ctx.task_manager.create_job("append_batch", log_msg, total=len(items_to_process))
            self.ctx.task_manager.update_job(job_id, status="processing")

        final_processed_items = []
        processed_count = 0
        cancelled = False
        from concurrent.futures import ThreadPoolExecutor
        executor = ThreadPoolExecutor(max_workers=5)
        try:
            def process_wrapper(item):
                # Direct enrichment without folder context overhead
                return self.item_processor.enrich_single_item(
                    item, canonical_id,
                    session_cookies=self.mpv_session.session_cookies,
                    sync_lock=self.mpv_session.sync_lock,
                    settings=settings,
                    session=self.mpv_session,
                    quiet=(len(items_to_process) > 1)
                )

            futures = [
                executor.submit(contextvars.copy_context().run, process_wrapper, itm)
                for itm in items_to_process
            ]
            for future in futures:
                if job_id and self.ctx.task_manager.is_cancelled(job_id):
                    cancelled = True
                    for f in futures:
                        f.cancel()
                    break

                try:
                    res = future.result()
                    if res: final_processed_items.extend(res)
                except Exception as e:
                    logging.error(f"Error enriching item in append batch: {e}")

                processed_count += 1
                if job_id:
                    self.ctx.task_manager.update_job(job_id, progress=processed_count)
        finally:
            try:
                executor.shutdown(wait=not cancelled, cancel_futures=cancelled)
            except TypeError:
                executor.shutdown(wait=not cancelled)

        if job_id and (cancelled or self.ctx.task_manager.is_cancelled(job_id)):
            self.ctx.task_manager.update_job(job_id, status="cancelled")
            return native_link.failure("Append cancelled")

        if job_id:
            self.ctx.task_manager.update_job(job_id, status="completed")

        # Filter out empty results (e.g. enrichment failures that returned empty list)
        final_processed_items = [i for i in final_processed_items if i]

        if not final_processed_items:
            with self.mpv_session.sync_lock:
                is_running = bool(self.mpv_session.is_alive)
                session_ids = [item.get('id') for item in (self.mpv_session.playlist or []) if item.get('id')]
            return native_link.success(
                message="No new items to append.",
                folder_id=canonical_id,
                is_running=is_running,
                is_paused=(self.mpv_session.get_pause_state() or False) if is_running else False,
                needs_append=False,
                session_ids=session_ids
            )

        # Pass to session manager first so disk shard is only mutated if live append succeeds
        res = self.mpv_session.append_batch(final_processed_items, folder_id=canonical_id)
        if res.get("success"):
            unique_new_items = []
            def _append_to_shard(playlist, _index_entry):
                nonlocal unique_new_items
                existing_ids = {itm.get('id') for itm in playlist if itm.get('id')}
                unique_new_items = [itm for itm in final_processed_items if itm.get('id') not in existing_ids]
                if not unique_new_items:
                    return None
                playlist.extend(unique_new_items)
                return True

            self.file_io.update_shard(canonical_id, _append_to_shard, update_index=True)

            with self.mpv_session.sync_lock:
                session_ids = [item.get('id') for item in (self.mpv_session.playlist or []) if item.get('id')]
            return native_link.success(
                message=res.get("message", f"Added {len(unique_new_items)} items."),
                folder_id=canonical_id,
                is_running=True,
                is_paused=self.mpv_session.get_pause_state() or False,
                needs_append=False,
                session_ids=session_ids
            )
        return res

    @command('remove_item_live')
    def handle_remove_item_live(self, request: native_link.LiveUpdateRequest):
        logging.info(f"[PY][Handler] Received remove_item_live: folder_id='{request.folder_id}', item_id='{request.item_id}'")
        logging.debug(f"[PY][Handler] remove_item_live payload: {request}")
        if not request.folder_id or not request.item_id:
            logging.warning(f"[PY][Handler] remove_item_live FAILED: Missing folder_id or item_id in request. folder_id={request.folder_id}, item_id={request.item_id}")
            return native_link.failure("Missing folder_id or item_id.")
        canonical_id = self.file_io._get_canonical_folder_id(request.folder_id)
        res = self.mpv_session.remove(request.item_id, canonical_id)
        logging.info(f"[PY][Handler] remove_item_live final result for {request.item_id}: {res}")
        return res

    @command('reorder_live')
    def handle_reorder_live(self, request: native_link.LiveUpdateRequest):
        if not request.folder_id or not request.new_order:
            return native_link.failure("Missing folder_id or new_order.")
        canonical_id = self.file_io._get_canonical_folder_id(request.folder_id)
        return self.mpv_session.reorder(canonical_id, request.new_order)

    @command('clear_live')
    def handle_clear_live(self, request: native_link.LiveUpdateRequest):
        if not request.folder_id:
            return native_link.failure("Missing folder_id.")
        canonical_id = self.file_io._get_canonical_folder_id(request.folder_id)
        result = self.mpv_session.clear_live(canonical_id)
        if isinstance(result, dict):
            return result
        if result is False:
            return native_link.failure("Failed to clear live playlist.")
        return native_link.success() if result else native_link.failure("Failed to clear live playlist.")

    @command('close_mpv')
    def handle_close_mpv(self, request: native_link.LiveUpdateRequest):
        # Force cancel any pending/in-flight launches
        with self.mpv_session.sync_lock:
            self.mpv_session.launch_cancelled = True

        response = self.mpv_session.close()
        self.m3u_server.stop()
        return response

    @command('update_item_marked_as_watched')
    def handle_update_item_marked_as_watched(self, request: native_link.LiveUpdateRequest):
        logging.info(f"[PY][Handler] Received update_item_marked_as_watched: folder_id='{request.folder_id}', item_id='{request.item_id}', marked={request.marked_as_watched}")
        if not request.folder_id or not request.item_id:
            logging.warning(f"[PY][Handler] update_item_marked_as_watched: Missing folder_id or item_id. folder_id={request.folder_id}, item_id={request.item_id}")
            return native_link.failure("Missing folder_id or item_id.")

        canonical_id = self.file_io._get_canonical_folder_id(request.folder_id)
        res = self.mpv_session.update_item_watch_status(
            request.item_id,
            canonical_id,
            marked_as_watched=request.marked_as_watched,
            watched=request.watched
        )
        logging.info(f"[PY][Handler] update_item_marked_as_watched result: {res}")
        return res

    def _check_session_liveness(self, is_alive, pid, ipc_manager, ipc_path, snap_gen=None):
        """Verifies a session's MPV process is alive and not a zombie or reused PID."""
        is_running = is_alive and pid is not None

        # 1. Fast PID check first
        if is_running and not self.ipc_utils.is_pid_running(pid):
            is_running = False

        # 2. Socket check if PID seems alive (a slow IPC reply must not tear down a live session,
        #    but a dead/reused/zombie PID must be cleared)
        if is_running:
            if ipc_manager and ipc_manager.is_connected():
                if ipc_manager.get_property("pid", timeout=0.3) is None:
                    if not self.ipc_utils.verify_mpv_process(pid, ipc_path=None):
                        is_running = False
                    else:
                        logging.debug("[PY][Handler] IPC ping timed out but MPV PID is verified alive; keeping session.")
            else:
                is_running = self.ipc_utils.is_process_alive(pid, ipc_path)

        if not is_running and pid is not None:
            with self.mpv_session.sync_lock:
                current_gen = getattr(self.mpv_session, 'session_generation', None)
                should_clear = (
                    bool(self.mpv_session.pid or self.mpv_session.is_alive)
                    and current_gen == snap_gen
                )
            if should_clear:
                self.mpv_session.clear(session_generation=snap_gen)

        return is_running

    @command('is_mpv_running')
    def handle_is_mpv_running(self, request: native_link.LiveUpdateRequest):
        with self.mpv_session.sync_lock:
            is_alive = self.mpv_session.is_alive
            pid = self.mpv_session.pid
            ipc_manager = self.mpv_session.ipc_manager
            ipc_path = self.mpv_session.ipc_path
            owner_folder_id = self.mpv_session.owner_folder_id
            snap_gen = getattr(self.mpv_session, 'session_generation', None)

        is_running = self._check_session_liveness(is_alive, pid, ipc_manager, ipc_path, snap_gen=snap_gen)

        return native_link.success({
            "is_running": is_running,
            "folder_id": self.file_io._get_canonical_folder_id(owner_folder_id) if is_running else None
        })

    @command('get_playback_status')
    def handle_get_playback_status(self, request: native_link.LiveUpdateRequest):
        with self.mpv_session.sync_lock:
            is_alive = self.mpv_session.is_alive
            pid = self.mpv_session.pid
            ipc_manager = self.mpv_session.ipc_manager
            ipc_path = self.mpv_session.ipc_path
            owner_folder_id = self.mpv_session.owner_folder_id
            snap_gen = getattr(self.mpv_session, 'session_generation', None)
            playlist_snapshot = list(self.mpv_session.playlist or [])
            playlist_tracker = self.mpv_session.playlist_tracker
            last_played_id_cache = getattr(self.mpv_session, 'last_played_id_cache', None)

        if not self._check_session_liveness(is_alive, pid, ipc_manager, ipc_path, snap_gen=snap_gen):
            return native_link.success({"is_running": False, "is_paused": False})

        is_paused = self.mpv_session.get_pause_state()
        is_idle = self.mpv_session.get_idle_state()
        session_ids = [item.get('id') for item in playlist_snapshot if item.get('id')]

        if is_paused is None: is_paused = False
        if is_idle is None: is_idle = False

        last_played_id = None
        if playlist_tracker:
            last_played_id = getattr(playlist_tracker, 'last_played_id', None)

        if not last_played_id:
            last_played_id = last_played_id_cache

        return native_link.success({
            "is_running": True,
            "is_paused": is_paused,
            "is_idle": is_idle,
            "folder_id": owner_folder_id,
            "last_played_id": last_played_id,
            "session_ids": session_ids
        })

    @command('play_new_instance')
    def handle_play_new_instance(self, request: native_link.PlaybackRequest):
        settings = self._get_merged_settings(request.settings)

        # Support both 'playlist' and 'url_item' inputs
        playlist = request.playlist
        if not playlist and request.url_item:
            playlist = [request.url_item]

        return self._launch_unmanaged_mpv(
            playlist or [], request.geometry, request.custom_width,
            request.custom_height, request.custom_mpv_flags, request.automatic_mpv_flags,
            settings=settings, folder_id=request.folder_id
        )

    def _launch_unmanaged_mpv(self, playlist, geometry, custom_width, custom_height, custom_mpv_flags, automatic_mpv_flags, settings=None, folder_id=None):
        mpv_exe = self.file_io.get_mpv_executable()
        if settings is None:
            settings = self.file_io.get_settings()

        # 0.5 Log batch preparation
        if not playlist:
            return native_link.failure("Could not resolve any items for unmanaged launch.")
        elif len(playlist) > 1:
            self.ctx.sender({"action": "log_from_native_host", "log": {"text": f"Preparing unmanaged/detached playlist ({len(playlist)} items)...", "type": "info"}})
        else:
            item_title = (playlist[0] if isinstance(playlist[0], dict) else {}).get('title') or "Selected Item"
            self.ctx.sender({"action": "log_from_native_host", "log": {"text": f"Launching unmanaged instance for: {item_title}", "type": "info"}})

        # 1. Enrich the items
        enriched_playlist = []
        for item in playlist:
            item_to_enrich = item if isinstance(item, dict) else {"url": item}
            try:
                # enrich_single_item returns a list (handles expansions)
                results = self.item_processor.enrich_single_item(item_to_enrich, settings=settings, quiet=(len(playlist) > 1))
                enriched_playlist.extend(results)
            except Exception as e:
                logging.warning(f"Failed to enrich item for unmanaged launch: {e}")
                enriched_playlist.append(item_to_enrich)

        if not enriched_playlist:
            return native_link.failure("Could not resolve any items for unmanaged launch.")

        # Extract metadata from enriched first item
        first_item = enriched_playlist[0]
        if not first_item.get('folder_id') and folder_id:
            first_item['folder_id'] = folder_id

        headers = first_item.get('headers')
        cookies_browser = first_item.get('cookies_browser')
        cookies_file = first_item.get('cookies_file')
        ytdl_raw_options = first_item.get('ytdl_raw_options')
        is_youtube = first_item.get('is_youtube', False)
        use_ytdl_mpv = first_item.get('use_ytdl_mpv', False)

        handshake_path = None
        temp_m3u_path = None
        process = None
        try:
            # 2.5 Generate Metadata Handshake File
            flag_dir = os.path.join(os.path.dirname(self.ctx.temp_playlists_dir), "flags")
            handshake_path, _ = self.services.create_handshake_file(
                flag_dir=flag_dir,
                folder_id=folder_id,
                script_dir=self.ctx.script_dir,
                item=first_item,
                settings=settings,
                playlist_start_index=0,
                is_unmanaged=True,
                is_youtube=is_youtube,
                use_ytdl_mpv=use_ytdl_mpv,
                headers=headers,
                cookies_browser=cookies_browser
            )

            # For multi-item unmanaged launches or very long URL payloads, write a 0o600
            # temporary M3U playlist file to avoid hitting OS command-line length limits.
            total_url_len = sum(len(str(itm.get('url') or '')) for itm in enriched_playlist)
            if len(enriched_playlist) > 1 or total_url_len > 4000:
                m3u_content = session_ipc_ops.generate_m3u_content(enriched_playlist)
                os.makedirs(self.ctx.temp_playlists_dir, mode=0o700, exist_ok=True)
                temp_m3u_path = os.path.join(
                    self.ctx.temp_playlists_dir,
                    f"unmanaged_{uuid.uuid4().hex[:8]}.m3u",
                )
                fd = os.open(temp_m3u_path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
                with os.fdopen(fd, 'w', encoding='utf-8') as f:
                    f.write(m3u_content)
                launch_target = pathlib.Path(os.path.abspath(temp_m3u_path)).as_uri()
            else:
                launch_target = enriched_playlist

            # NOTE: We do NOT pass start_time here via CLI args, because it creates a global
            # '--start' flag that applies to ALL videos. We rely on the handshake/Lua for that.
            full_command, has_terminal_flag = self.services.construct_mpv_command(
                mpv_exe=mpv_exe,
                url=launch_target,
                geometry=geometry,
                custom_width=custom_width,
                custom_height=custom_height,
                custom_mpv_flags=custom_mpv_flags,
                automatic_mpv_flags=automatic_mpv_flags,
                settings=settings,
                playlist_start_index=0,
                headers=headers,
                cookies_browser=cookies_browser,
                cookies_file=cookies_file,
                ytdl_raw_options=ytdl_raw_options,
                is_youtube=is_youtube,
                use_ytdl_mpv=use_ytdl_mpv,
                script_dir=self.ctx.script_dir,
                # metadata_item and temp_dir are now legacy, handshake handles it
                flag_dir=flag_dir,
                handshake_path=handshake_path
            )

            import subprocess
            import threading
            from .. import security
            env = security.get_scrubbed_env(keep_terminal=has_terminal_flag)
            process = subprocess.Popen(full_command, env=env, **self.services.get_mpv_popen_kwargs(has_terminal_flag))

            # Handshake and temp playlist cleanup for unmanaged instances needs a small delay or a thread
            def delayed_cleanup(paths, proc):
                # MPV reads script-opts/playlist at startup; remove temp files shortly after, then reap child.
                time.sleep(10)
                for p in paths:
                    if p and os.path.exists(p):
                        try:
                            os.remove(p)
                        except OSError as e:
                            logging.debug(f"[PY][PlaybackHandler] Failed to remove unmanaged temp file {p}: {e}")
                try:
                    proc.wait()
                except OSError as e:
                    logging.debug(f"[PY][PlaybackHandler] Failed to reap unmanaged mpv process: {e}")

            threading.Thread(target=delayed_cleanup, args=([handshake_path, temp_m3u_path], process), daemon=True).start()

            # Use the new non-blocking stream observer
            if process.stdout:
                observer = self.ctx.log_stream(tag="MPV-UNMANAGED", send_message_func=self.ctx.sender)
                threading.Thread(target=observer, args=(process.stdout,), daemon=True).start()

            return native_link.success(message="Unmanaged session launched.")
        except Exception as e:
            if process is None:
                for p in (handshake_path, temp_m3u_path):
                    if p and os.path.exists(p):
                        try:
                            os.remove(p)
                        except OSError as rm_err:
                            logging.debug(f"[PY][PlaybackHandler] Failed to remove temp file {p} on launch error: {rm_err}")
            import traceback
            logging.error(f"Error launching unmanaged mpv: {e}\n{traceback.format_exc()}")
            return native_link.failure(f"Error launching new mpv instance: {e}")

    def _stop_local_m3u_server(self):
        """Helper for external cleanup (atexit)."""
        self.m3u_server.stop()
