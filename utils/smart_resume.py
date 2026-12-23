import math
import os
import sys

# Prevent __pycache__ generation
sys.dont_write_bytecode = True
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'

WATCHED_COMPLETION_RATIO = 0.80


def _is_valid_number(value):
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def has_met_completion_threshold(watched_time, duration, ratio=WATCHED_COMPLETION_RATIO):
    """Returns True when actual monotonic watched_time reaches >= ratio of media duration."""
    if not _is_valid_number(duration) or duration <= 0:
        return False
    if not _is_valid_number(watched_time) or watched_time < 0:
        return False
    return watched_time >= (duration * ratio)


def evaluate_track_transition(
    old_id,
    new_id,
    old_watched_time,
    old_duration,
    playlist_ids,
    old_already_completed=False,
    ratio=WATCHED_COMPLETION_RATIO,
):
    """
    Decides how to handle a track transition from old_id -> new_id for Smart Resume.

    - If the user watched >= 80% of old_id (or old_id already finished via EOF) and moved
      forward to new_id, clear old_id's resume_time/watched_time and immediately promote
      new_id as last_played_id.
    - Otherwise (partial watch < 80% or navigating backwards), preserve old_id's exact
      resume_time/watched_time and let the normal 2s confirmation promote new_id.
    """
    old_idx = None
    new_idx = None
    if playlist_ids:
        for idx, item_id in enumerate(playlist_ids):
            if old_idx is None and item_id == old_id:
                old_idx = idx
            if new_idx is None and item_id == new_id:
                new_idx = idx

    is_forward = old_idx is not None and new_idx is not None and new_idx > old_idx
    reached_threshold = has_met_completion_threshold(
        old_watched_time, old_duration, ratio=ratio
    )
    should_clear_old_resume = bool(
        (not old_already_completed) and reached_threshold and is_forward
    )
    should_save_old_resume = bool(
        (not old_already_completed) and not should_clear_old_resume
    )
    promote_new_immediately = bool(
        is_forward and (old_already_completed or reached_threshold)
    )

    return {
        "is_forward": is_forward,
        "reached_threshold": reached_threshold,
        "should_clear_old_resume": should_clear_old_resume,
        "should_save_old_resume": should_save_old_resume,
        "promote_new_immediately": promote_new_immediately,
    }


def resolve_smart_resume_index(
    url_items,
    folder_id,
    file_io_mod,
    playlist_start_id=None,
    enable_smart_resume=True,
):
    """
    Resolves the playlist start index for Smart Resume.

    Priority:
      1. Explicit playlist_start_id
      2. Item marked currently_playing (most recently modified)
      3. Canonical index.json last_played_id
      4. First unwatched item (fallback when last_played_id is missing or removed)
      5. Index 0
    """
    if not url_items or not enable_smart_resume:
        return 0, None, "disabled"

    def _find_index(target_id):
        if not target_id:
            return None
        for idx, item in enumerate(url_items):
            if item.get("id") == target_id:
                return idx
        return None

    if playlist_start_id:
        idx = _find_index(playlist_start_id)
        if idx is not None:
            return idx, playlist_start_id, "explicit_start_id"

    candidate_items = [item for item in url_items if item.get("currently_playing")]
    if candidate_items:
        candidate_items.sort(key=lambda x: x.get("last_modified", 0), reverse=True)
        target_id = candidate_items[0].get("id")
        idx = _find_index(target_id)
        if idx is not None:
            return idx, target_id, "currently_playing"

    index = file_io_mod.get_index() if file_io_mod else {}
    if isinstance(index, dict) and folder_id:
        if hasattr(file_io_mod, "_get_canonical_folder_id"):
            canonical_id = file_io_mod._get_canonical_folder_id(folder_id, index)
        else:
            canonical_id = next(
                (
                    k
                    for k in index
                    if isinstance(k, str) and k.lower() == folder_id.lower()
                ),
                folder_id,
            )
        entry = index.get(canonical_id)
        if isinstance(entry, dict):
            target_id = entry.get("last_played_id")
            idx = _find_index(target_id)
            if idx is not None:
                return idx, target_id, "last_played_id"

    for idx, item in enumerate(url_items):
        if not item.get("watched") and not item.get("marked_as_watched"):
            return idx, item.get("id"), "first_unwatched"

    return 0, url_items[0].get("id"), "default_first"
