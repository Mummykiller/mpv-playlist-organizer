import json
import logging
import os
import threading
import time
import file_io
from utils import ipc_utils


def _safe_read_flag_file(flag_file):
    """Safely reads a natural completion flag file using O_NOFOLLOW and capped length (PY-M3)."""
    if not flag_file or not os.path.exists(flag_file):
        return None
    flags = os.O_RDONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = -1
    content = None
    try:
        fd = os.open(flag_file, flags)
        with os.fdopen(fd, 'r', encoding='utf-8', errors='replace') as f:
            fd = -1  # fdopen takes ownership of fd
            content = f.read(256).strip()
    except (OSError, UnicodeDecodeError) as e:
        logging.debug(f"Failed to safely read completion flag {flag_file}: {e}")
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError as ce:
                logging.debug(f"Error closing flag file descriptor: {ce}")
    try:
        if os.path.exists(flag_file):
            os.remove(flag_file)
    except OSError as e:
        logging.debug(f"Failed to remove completion flag {flag_file}: {e}")
    return content


def finalize_session_exit(session, gen, pid, folder_id, mpv_return_code=None, reason=None, extra_pids=None):
    """
    Idempotent, single-owner exit finalizer shared across health, process, and restored watchers.
    Guarded by session.sync_lock and session.dispatched_exit_generations so stats are captured
    before playlist_tracker teardown and `mpv_exited` is emitted exactly once per generation.
    """
    with session.sync_lock:
        current_gen = getattr(session, "session_generation", 0)
        if gen is not None and isinstance(current_gen, int) and gen != current_gen:
            return None

        dispatched = getattr(session, "dispatched_exit_generations", None)
        if not isinstance(dispatched, set):
            dispatched = set()
            session.dispatched_exit_generations = dispatched

        if gen in dispatched:
            records = getattr(session, "_generation_exit_records", None)
            if isinstance(records, dict):
                return records.get(gen)
            return None

        # Claim ownership of finalizing this generation before releasing lock
        dispatched.add(gen)

        is_manual = (
            getattr(session, "manual_quit", False) is True
            or getattr(session, "is_closing", False) is True
        )
        session_pid = getattr(session, "pid", None)
        flag_dir = getattr(session, "FLAG_DIR", None)
        effective_folder_id = folder_id if folder_id is not None else getattr(session, "owner_folder_id", None)

    effective_code = mpv_return_code if mpv_return_code is not None else -1
    exit_reason = reason

    candidate_pids = []
    for p in [pid, session_pid, *(extra_pids or [])]:
        if isinstance(p, int) and not isinstance(p, bool) and p > 0 and p not in candidate_pids:
            candidate_pids.append(p)

    if is_manual:
        logging.info(f"[PY][Session] Finalize exit (gen {gen}): manual_quit is TRUE. Ignoring natural completion flag.")
        exit_reason = exit_reason or "manual_quit"
    elif mpv_return_code in (None, 0, -1, 99) and isinstance(flag_dir, str) and flag_dir:
        for p in candidate_pids:
            flag_file = os.path.join(flag_dir, f"mpv_natural_completion_{p}.flag")
            content = _safe_read_flag_file(flag_file)
            if content is not None:
                exit_reason = content or "completed"
                logging.info(
                    f"[PY][Session] Finalize exit (gen {gen}): Natural completion flag FOUND "
                    f"for PID {p} (Reason: {exit_reason}). Overriding return code to 99."
                )
                effective_code = 99
                break

    raw_stats = session.clear(mpv_return_code=effective_code, session_generation=gen)
    stats = raw_stats if isinstance(raw_stats, dict) else {}

    # Recover cached stats if clear() was already invoked (e.g. by LauncherService.close())
    if not stats:
        with session.sync_lock:
            cached_map = getattr(session, "_generation_exit_stats", None)
            if isinstance(cached_map, dict) and gen in cached_map:
                cached = cached_map.get(gen)
                if isinstance(cached, dict):
                    stats = dict(cached)

    record = {
        "return_code": effective_code,
        "reason": exit_reason,
        "played_ids": list(stats.get("played_ids", [])),
        "watched_ids": list(stats.get("watched_ids", [])),
        "session_ids": list(stats.get("session_ids", [])),
    }

    with session.sync_lock:
        records = getattr(session, "_generation_exit_records", None)
        if not isinstance(records, dict):
            records = {}
            session._generation_exit_records = records
        records[gen] = record
        if len(records) > 20:
            oldest = min((k for k in records if isinstance(k, int)), default=None)
            if oldest is not None and oldest != gen:
                records.pop(oldest, None)

    session.send_message({
        "action": "mpv_exited",
        "folder_id": effective_folder_id,
        "return_code": effective_code,
        "reason": exit_reason,
        "played_ids": record["played_ids"],
        "watched_ids": record["watched_ids"],
        "session_ids": record["session_ids"],
    })
    return record


def start_health_watcher(session):
    """Starts a background thread to poll MPV health via IPC."""
    initial_folder = None

    def watcher(gen):
        logging.info(f"[PY][Health] Starting watcher for folder '{initial_folder}' (gen {gen}).")
        last_health = "ok"
        consecutive_failures = 0

        while True:
            with session.sync_lock:
                is_alive = session.is_alive
                ipc = session.ipc_manager
                pid = session.pid
                ipc_path = session.ipc_path
                folder_id = session.owner_folder_id
                current_gen = getattr(session, "session_generation", 0)

            if not is_alive or not ipc or current_gen != gen:
                break

            try:
                if ipc.get_property("pid", timeout=0.3):
                    current_health = "ok"
                    consecutive_failures = 0
                else:
                    consecutive_failures += 1
                    current_health = "stale" if consecutive_failures < 3 else "dead"
            except Exception as e:
                logging.debug(f"[PY][Health] IPC ping error: {e}")
                consecutive_failures += 1
                current_health = "stale" if consecutive_failures < 3 else "dead"

            if current_health != last_health:
                last_health = current_health
                with session.sync_lock:
                    if getattr(session, "session_generation", 0) == gen:
                        session.health = current_health
                logging.info(f"[PY][Health] State changed to: {current_health}")

                session.send_message({
                    "action": "playback_health_changed",
                    "folder_id": folder_id,
                    "health": current_health
                })

            if current_health == "dead":
                if not ipc_utils.is_pid_running(pid) or not ipc_utils.verify_mpv_process(pid, ipc_path=ipc_path):
                    logging.warning("[PY][Health] PID is gone or no longer MPV. Finalizing session exit.")
                    finalize_session_exit(session, gen, pid, folder_id)
                    break
                time.sleep(1.0)
                continue

            time.sleep(0.5)
        logging.info("[PY][Health] Watcher stopped.")

    with session.sync_lock:
        watcher_gen = getattr(session, "session_generation", 0)
        initial_folder = session.owner_folder_id
        existing_thread = getattr(session, "health_watcher_thread", None)
        if (
            existing_thread
            and existing_thread.is_alive()
            and getattr(existing_thread, "_watcher_gen", None) == watcher_gen
        ):
            return

        new_thread = threading.Thread(target=watcher, args=(watcher_gen,), daemon=True)
        new_thread._watcher_gen = watcher_gen
        session.health_watcher_thread = new_thread
        new_thread.start()


SAFE_OUTBOUND_PAYLOAD_SIZE = 800 * 1024

_TRIM_CANDIDATE_FIELDS = (
    "enrichedM3uContent", "enriched_m3u_content",
    "playlist",
    "enrichedUrlItems", "enriched_url_items",
)

_LOG_TAIL_TRIM_FIELDS = (
    "ipcLog", "ipc_log",
    "browserLog", "browser_log",
    "nativeLog", "native_log",
)

_TRUNCATION_MARKER = "[...truncated...]\n"


def _tail_truncate_string_to_budget(text, target_json_bytes):
    """Keeps the trailing portion of `text` so its JSON-encoded UTF-8 byte length fits target_json_bytes."""
    marker = _TRUNCATION_MARKER
    marker_len = len(json.dumps(marker, default=str).encode("utf-8"))
    if target_json_bytes <= marker_len:
        return "[...truncated...]"

    # Binary search for the largest suffix length whose JSON representation fits the budget
    low = 0
    high = len(text)
    best = 0
    while low <= high:
        mid = (low + high) // 2
        candidate = marker + text[len(text) - mid:]
        encoded_len = len(json.dumps(candidate, default=str).encode("utf-8"))
        if encoded_len <= target_json_bytes:
            best = mid
            low = mid + 1
        else:
            high = mid - 1

    if best <= 0:
        return "[...truncated...]"

    tail = text[len(text) - best:]
    # Prefer aligning to a clean line boundary if a newline appears near the start
    nl_idx = tail.find("\n")
    if 0 <= nl_idx < min(200, len(tail) - 1):
        tail = tail[nl_idx + 1:]
    return marker + tail


def persist_session_atomic(session):
    """Saves current session metadata to disk atomically with 0o600 permissions."""
    session_data = {
        "pid": session.pid,
        "ipc_path": session.ipc_path,
        "owner_folder_id": session.owner_folder_id,
        "token": getattr(session, 'current_token', None),
        "create_time": getattr(session, 'create_time', None),
        "session_generation": getattr(session, 'session_generation', 0)
    }
    if file_io._atomic_json_dump(session_data, session.session_file, create_backup=False, indent=None, mode=0o600):
        logging.info(f"[PY][Session] Saved session data to {session.session_file}")
    else:
        logging.warning(f"[PY][Session] Failed to write session file: {session.session_file}")


def trim_oversized_reply(payload, max_bytes=SAFE_OUTBOUND_PAYLOAD_SIZE, camel_case=False):
    """Omits optional large preview fields or tail-truncates diagnostic logs if payload exceeds max_bytes."""
    if not isinstance(payload, dict):
        return payload
    try:
        encoded = json.dumps(payload, default=str).encode('utf-8')
    except (TypeError, ValueError):
        return payload
    if len(encoded) <= max_bytes:
        return payload

    trimmed_fields = []
    cur_size = len(encoded)

    # 1. Drop optional preview fields first
    for field in _TRIM_CANDIDATE_FIELDS:
        if field in payload:
            payload.pop(field, None)
            trimmed_fields.append(field)
            try:
                cur_size = len(json.dumps(payload, default=str).encode('utf-8'))
                if cur_size <= max_bytes:
                    break
            except (TypeError, ValueError):
                break

    # 2. Tail-truncate diagnostic log fields if payload is still oversized
    if cur_size > max_bytes:
        # Leave headroom for the payload_truncated flag (~32 bytes)
        effective_max = max(0, max_bytes - 48)
        for field in _LOG_TAIL_TRIM_FIELDS:
            if cur_size <= effective_max:
                break
            val = payload.get(field)
            if not isinstance(val, str) or not val:
                continue
            field_encoded_len = len(json.dumps(val, default=str).encode("utf-8"))
            excess = cur_size - effective_max
            target_field_bytes = max(0, field_encoded_len - excess)
            new_val = _tail_truncate_string_to_budget(val, target_field_bytes)
            if new_val != val:
                payload[field] = new_val
                trimmed_fields.append(field)
                try:
                    cur_size = len(json.dumps(payload, default=str).encode("utf-8"))
                except (TypeError, ValueError):
                    break

    if trimmed_fields:
        flag_key = "payloadTruncated" if camel_case else "payload_truncated"
        payload[flag_key] = True
        new_size = len(json.dumps(payload, default=str).encode('utf-8'))
        logging.warning(
            f"[PY] Outbound reply exceeded {max_bytes} bytes; "
            f"trimmed {trimmed_fields} to stay under Chrome's 1 MiB limit (new size: {new_size} bytes)."
        )
    return payload


def restore_session(session):
    """Checks for a persisted session file and restores state if the process is still alive."""
    with session.sync_lock:
        if session.is_alive and session.pid and ipc_utils.is_pid_running(session.pid):
            logging.info(f"[PY][Session] Restore: Already connected to PID {session.pid}.")
            return trim_oversized_reply({
                "was_stale": False,
                "folder_id": session.owner_folder_id,
                "last_played_id": getattr(session, 'last_played_id_cache', None),
                "is_paused": bool(session.get_pause_state()),
                "is_idle": bool(session.get_idle_state()),
                "token": getattr(session, 'current_token', None),
                "playlist": session.playlist
            })

        session_file = session.session_file
        initial_gen = getattr(session, "session_generation", 0)

    if not os.path.exists(session_file):
        return None

    logging.info(f"[PY][Session] Found session file: {session_file}. Checking for live process.")
    pid = None
    ipc_path = None
    owner_folder_id = None
    new_ipc_manager = None
    committed = False
    try:
        # Phase 1: Disk read + IPC probe + shard load OUTSIDE session.sync_lock
        with open(session_file, 'r', encoding='utf-8') as f:
            session_data = json.load(f)

        pid = session_data.get("pid")
        ipc_path = session_data.get("ipc_path")
        owner_folder_id = session_data.get("owner_folder_id")
        token = session_data.get("token")

        if not all([pid, ipc_path, owner_folder_id]):
            raise ValueError("Session file is malformed.")

        actual_mpv_pid = None
        temp_manager = ipc_utils.IPCSocketManager()
        if temp_manager.connect(ipc_path, timeout=1.5, start_event_reader=False):
            actual_mpv_pid = temp_manager.get_property("pid", timeout=1.0)
            temp_manager.close(sweep_stale=False)

        is_alive = False
        if actual_mpv_pid:
            is_alive = True
        elif ipc_utils.verify_mpv_process(pid, ipc_path=ipc_path):
            is_alive = True
            logging.warning(f"[PY][Session] Restore: Verified MPV PID {pid} is running, attempting attachment.")

        if not is_alive:
            logging.warning(f"[PY][Session] Stale or unverified session for PID {pid} found. Cleaning up.")
            if os.path.exists(session_file):
                try:
                    os.remove(session_file)
                except OSError as e:
                    logging.debug(f"[PY][Session] Could not remove stale session file {session_file}: {e}")
            return {"was_stale": True, "folder_id": owner_folder_id, "return_code": -1}

        # Allow ad-hoc / play_m3u / deleted-folder sessions even when folder_data is None
        folder_data = file_io.get_folder_data(owner_folder_id)
        if not folder_data:
            logging.info(
                f"[PY][Session] Restore: No folder shard on disk for '{owner_folder_id}'; "
                "restoring as ad-hoc session from live MPV state."
            )

        settings = file_io.get_settings()

        new_ipc_manager = ipc_utils.IPCSocketManager()
        if not new_ipc_manager.connect(ipc_path, timeout=3.0):
            logging.error("[PY][Session] Restore: Persistent IPC connection failed.")
            new_ipc_manager.close(sweep_stale=False)
            new_ipc_manager = None
            return None

        # Phase 2: Commit restored state under session.sync_lock after verifying generation did not advance
        with session.sync_lock:
            if (
                getattr(session, "session_generation", 0) != initial_gen
                or session.is_alive
                or getattr(session, "_is_launching", False) is True
            ):
                logging.info("[PY][Session] Restore aborted: a newer session became active while probing.")
                stale_ipc = new_ipc_manager
                new_ipc_manager = None
                stale_ipc.close(sweep_stale=False)
                return None

            session.pid = actual_mpv_pid if actual_mpv_pid else pid
            session.ipc_path = ipc_path
            session.owner_folder_id = owner_folder_id
            session.current_token = token
            session.is_alive = True
            session.ipc_manager = new_ipc_manager
            new_ipc_manager = None
            committed = True

            session._sync_playlist_from_mpv()
            session.register_ipc_callbacks()

            last_played_id = None
            try:
                last_played_id = session.ipc_manager.get_property("user-data/id", timeout=1.0)
                if not last_played_id:
                    curr_path = session.ipc_manager.get_property("path")
                    if curr_path:
                        for item in session.playlist:
                            if item.get('url') == curr_path or item.get('original_url') == curr_path:
                                last_played_id = item.get('id')
                                break
                session.last_played_id_cache = last_played_id
            except Exception as e:
                logging.warning(f"Failed to query active item during restore: {e}")

            from playlist_tracker import PlaylistTracker
            if session.playlist_tracker:
                session.playlist_tracker.stop_tracking()

            session.playlist_tracker = PlaylistTracker(
                owner_folder_id, session.playlist, file_io,
                settings, session.ipc_path, session.send_message
            )

            if last_played_id:
                with session.playlist_tracker.lock:
                    session.playlist_tracker.current_id = last_played_id
                    session.playlist_tracker.last_played_id = last_played_id

            session.session_generation += 1
            restored_gen = session.session_generation
            session.manual_quit = False
            session.create_time = session_data.get("create_time", time.time())
            session.dispatched_exit_generations.discard(restored_gen)

            if actual_mpv_pid and actual_mpv_pid != pid:
                session.persist_session()

            session.playlist_tracker.start_tracking()
            session._start_health_watcher()
            session.launcher.start_restored_process_watcher(
                session.pid, ipc_path, owner_folder_id, session_generation=restored_gen
            )

            playlist_snapshot = list(session.playlist or [])

        logging.info(f"[PY][Session] Successfully restored session for folder '{owner_folder_id}'. Active item: {last_played_id}")
        return trim_oversized_reply({
            "was_stale": False,
            "folder_id": owner_folder_id,
            "last_played_id": last_played_id,
            "is_paused": bool(session.get_pause_state()),
            "is_idle": bool(session.get_idle_state()),
            "token": token,
            "playlist": playlist_snapshot
        })

    except Exception as e:
        logging.warning(f"[PY][Session] Could not restore session: {e}.")
        if new_ipc_manager is not None:
            try:
                new_ipc_manager.close(sweep_stale=False)
            except Exception as ce:
                logging.debug(f"[PY][Session] Error closing uncommitted ipc_manager on restore exception: {ce}")

        if committed:
            with session.sync_lock:
                session.pid = None
                session.ipc_path = None
                session.owner_folder_id = None
                session.current_token = None
                session.is_alive = False
                if session.ipc_manager:
                    try:
                        session.ipc_manager.close(sweep_stale=False)
                    except Exception as ce:
                        logging.debug(f"[PY][Session] Error closing ipc_manager on restore exception: {ce}")
                    session.ipc_manager = None

        if not (pid and ipc_utils.verify_mpv_process(pid, ipc_path=ipc_path)):
            if os.path.exists(session_file):
                try:
                    os.remove(session_file)
                except OSError as se:
                    logging.debug(f"[PY][Session] Could not remove invalid session file {session_file}: {se}")
        else:
            logging.info(f"[PY][Session] Preserving session.json for verified PID {pid} despite transient restore error.")
        return None
