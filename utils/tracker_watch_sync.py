import logging
import os
import sys
import threading
import time

# Prevent __pycache__ generation
sys.dont_write_bytecode = True
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'

from utils import url_analyzer
from utils.fallback_sync import sync_state

MAX_MARK_WATCHED_ATTEMPTS = 2
BASE_RETRY_BACKOFF_SECONDS = 5.0


def _retry_cooldown_seconds(attempts):
    """Returns the cooldown/backoff interval in seconds before the next attempt."""
    if attempts <= 0:
        return BASE_RETRY_BACKOFF_SECONDS
    return BASE_RETRY_BACKOFF_SECONDS * (2 ** attempts)


def check_mark_watched(tracker, item_id):
    """
    Evaluates whether an item should be marked watched locally and/or on YouTube.
    Runs lazy cookie extraction and YouTube mark-watched network calls strictly
    off the PlaylistTracker IPC thread inside a background daemon worker.
    """
    target_snapshot = None
    with tracker.lock:
        if item_id in tracker.watched_this_session:
            return

        attempts = tracker.mark_watched_attempts.get(item_id, 0)
        if attempts >= MAX_MARK_WATCHED_ATTEMPTS:
            tracker.watched_this_session.add(item_id)
            return

        # Cooldown / exponential backoff check
        now = time.time()
        last_try = tracker.last_mark_try_time.get(item_id, 0)
        if now - last_try < _retry_cooldown_seconds(attempts):
            return
        tracker.last_mark_try_time[item_id] = now

        for item in tracker.playlist:
            if item.get('id') == item_id:
                target_snapshot = dict(item)
                break

    if not target_snapshot:
        logging.debug(f"[PY][Tracker] Cannot mark watched: Item ID {item_id} not found in internal playlist.")
        return

    is_yt = target_snapshot.get('is_youtube')
    if is_yt is None:
        is_yt = (
            tracker.file_io.is_youtube_url(target_snapshot.get('url'))
            or tracker.file_io.is_youtube_url(target_snapshot.get('original_url'))
        )

    is_enabled = target_snapshot.get('mark_watched')
    if is_enabled is None:
        is_enabled = (target_snapshot.get('settings') or {}).get('yt_mark_watched', True)

    has_marked_flag = bool(target_snapshot.get('marked_as_watched', False))
    has_watched_flag = bool(target_snapshot.get('watched', False))

    cookies_file = target_snapshot.get('cookies_file')
    browser = target_snapshot.get('cookies_browser') or tracker.settings.get('browser_for_url_analysis')
    watch_url = target_snapshot.get('original_url') or target_snapshot.get('url')
    headers = target_snapshot.get('headers') or {}
    ua = headers.get('User-Agent') if isinstance(headers, dict) else None

    logging.debug(
        f"[PY][Tracker] Mark-watched check for {item_id}: enabled={is_enabled}, "
        f"has_marked={has_marked_flag}, cookies={bool(cookies_file)}, "
        f"browser={bool(browser)}, url={bool(watch_url)}"
    )

    title = target_snapshot.get('title') or watch_url or item_id
    if len(title) > 50:
        title = title[:47] + "..."

    # 1. Local Mark (30s threshold mark) - applies to all videos regardless of provider.
    if not has_watched_flag:
        logging.info(f"[PY][Tracker] Marking item {item_id} as watched (30s threshold reached).")
        tracker._update_marked_as_watched(item_id, watched_status=True, persist=bool(tracker.folder_id))
        tracker._commit_to_disk()

    # 2. External Mark (YouTube only)
    if not is_yt:
        with tracker.lock:
            tracker.watched_this_session.add(item_id)
        return

    if not (is_enabled and not has_marked_flag):
        with tracker.lock:
            tracker.watched_this_session.add(item_id)
        return

    if not watch_url or (not cookies_file and not browser):
        return

    # Claim an attempt slot under lock to prevent duplicate concurrent worker threads.
    with tracker.lock:
        if item_id in tracker.watched_this_session:
            return
        attempts_so_far = tracker.mark_watched_attempts.get(item_id, 0)
        if attempts_so_far >= MAX_MARK_WATCHED_ATTEMPTS:
            tracker.watched_this_session.add(item_id)
            return
        tracker.watched_this_session.add(item_id)
        attempt_num = attempts_so_far + 1
        tracker.mark_watched_attempts[item_id] = attempt_num
        tracker.last_mark_try_time[item_id] = time.time()

    def _worker():
        effective_cookies = cookies_file
        try:
            # Lazy cookie extraction runs exclusively on this background daemon thread.
            if not effective_cookies and browser:
                logging.info(
                    f"[PY][Tracker] Lazy-extracting cookies from '{browser}' for history update "
                    f"(attempt {attempt_num}/{MAX_MARK_WATCHED_ATTEMPTS})..."
                )
                tracker._remote_log("AdaptiveHeaders: Extracting cookies for history...")
                extracted_path = url_analyzer.get_cookies_file(browser, watch_url, force_refresh=False)
                if extracted_path:
                    with tracker.lock:
                        for live_item in tracker.playlist:
                            if live_item.get('id') == item_id:
                                live_item['cookies_file'] = extracted_path
                                break
                    effective_cookies = extracted_path
                    logging.info(f"[PY][Tracker] Cookies extracted to {extracted_path}")
                else:
                    logging.warning(
                        f"[PY][Tracker] Failed to lazy-extract cookies from '{browser}' "
                        f"(attempt {attempt_num}/{MAX_MARK_WATCHED_ATTEMPTS})."
                    )
                    _handle_failure(
                        tracker, item_id, title, attempt_num,
                        f"Could not extract cookies from '{browser}'",
                        notify_ipc=False,
                    )
                    return

            if not effective_cookies:
                _handle_failure(tracker, item_id, title, attempt_num, "Missing cookies", notify_ipc=False)
                return

            logging.info(f"[PY][Tracker] Triggering watch history update for: {watch_url}")
            tracker.send_message({"log": {"text": "[Tracker]: Mark-as-watched triggered for YouTube video.", "type": "info"}})
            tracker._remote_log(f"AdaptiveHeaders: Marking {title} as watched on YouTube.")

            if tracker.ipc_manager and tracker.ipc_manager.is_connected():
                tracker.ipc_manager.send(
                    {"command": ["show-text", "YouTube: Marking as watched...", 3000]},
                    expect_response=False,
                )

            success, msg = sync_state(
                tracker.folder_id,
                item_id,
                mark_watched=True,
                url=watch_url,
                cookies=effective_cookies,
                ua=ua,
            )

            if success:
                tracker._update_marked_as_watched(item_id, marked_status=True, persist=bool(tracker.folder_id))
                tracker._commit_to_disk()
                tracker.send_message({"log": {"text": "[Tracker]: Successfully marked YouTube video as watched.", "type": "info"}})
                if tracker.ipc_manager and tracker.ipc_manager.is_connected():
                    tracker.ipc_manager.send(
                        {"command": ["show-text", "YouTube: Video marked as watched", 2000]},
                        expect_response=False,
                    )
                    tracker._remote_log(f"AdaptiveHeaders: YouTube watch history updated for: {title}")
                    tracker.ipc_manager.send(
                        {"command": ["set_property", "user-data/marked-as-watched", "yes"]},
                        expect_response=False,
                    )
            else:
                _handle_failure(tracker, item_id, title, attempt_num, msg, notify_ipc=True)
        except Exception as e:
            logging.error(f"[PY][Tracker] Background mark-watched worker error for {item_id}: {e}")
            _handle_failure(tracker, item_id, title, attempt_num, str(e), notify_ipc=False)

    thread = threading.Thread(target=_worker, daemon=True)
    with tracker.lock:
        tracker.pending_threads = [t for t in tracker.pending_threads if t.is_alive()]
        tracker.pending_threads.append(thread)
    thread.start()


def _handle_failure(tracker, item_id, title, attempt_num, msg, notify_ipc=True):
    """Updates retry state/backoff on failure and enforces MAX_MARK_WATCHED_ATTEMPTS."""
    if notify_ipc:
        tracker.send_message({"log": {"text": f"[Tracker]: Failed to mark YouTube video as watched: {msg}", "type": "error"}})

    with tracker.lock:
        tracker.last_mark_try_time[item_id] = time.time()
        if attempt_num < MAX_MARK_WATCHED_ATTEMPTS:
            tracker.watched_this_session.discard(item_id)
        else:
            tracker.watched_this_session.add(item_id)
            logging.info(
                f"[PY][Tracker] Reached max mark-watched attempts ({MAX_MARK_WATCHED_ATTEMPTS}) "
                f"for {item_id}; suppressing further retries this session."
            )

    if notify_ipc and tracker.ipc_manager and tracker.ipc_manager.is_connected():
        tracker.ipc_manager.send(
            {"command": ["show-text", f"YouTube: Mark watched failed ({msg})", 3000]},
            expect_response=False,
        )
        tracker._remote_log(f"AdaptiveHeaders: Mark watched failed for {title}: {msg}")
