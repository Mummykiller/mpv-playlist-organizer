import io
import json
import os
import sys
import time
import unittest
from contextlib import redirect_stdout
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from base_test import BaseTestCase

import anilist_releases
from utils import anilist_service
from utils.native_link import translator


class TestAniListReleases(BaseTestCase):
    """Regression suite for anilist_releases.py, utils/anilist_service.py, and translator days normalization."""

    def test_convert_utc_to_local_handles_none_and_valid_timestamp(self):
        self.assertEqual(anilist_releases.convert_utc_to_local(None), "N/A")
        formatted = anilist_releases.convert_utc_to_local(1700000000)
        self.assertRegex(formatted, r"^\d{2}:\d{2}$")

    def test_main_handles_null_graphql_payloads_and_null_media(self):
        """Section 2.5: Null GraphQL data/Page/media/title payloads never crash with AttributeError/TypeError."""
        null_responses = [
            {"data": None},
            {"data": {"Page": None}},
            {"data": {"Page": {"pageInfo": None, "airingSchedules": None}}},
        ]
        for payload in null_responses:
            buf = io.StringIO()
            with patch.object(sys, "argv", ["anilist_releases.py"]), \
                 patch.object(anilist_releases, "get_today_airing_anime", return_value=payload), \
                 redirect_stdout(buf):
                anilist_releases.main()
            parsed = json.loads(buf.getvalue())
            self.assertEqual(parsed["releases"], [])
            self.assertEqual(parsed["total"], 0)

        # Partial schedule with null media/title and unsorted airingAt entries
        future_ts = int(time.time()) + 3600
        past_ts = int(time.time()) - 3600
        mixed_payload = {
            "data": {
                "Page": {
                    "pageInfo": {"total": 3, "hasNextPage": False},
                    "airingSchedules": [
                        {
                            "id": 2,
                            "airingAt": future_ts,
                            "episode": 5,
                            "media": {"id": 200, "title": {"english": None, "romaji": "Later Show", "native": None}, "coverImage": None},
                        },
                        {
                            "id": 1,
                            "airingAt": past_ts,
                            "episode": 1,
                            "media": None,
                        },
                    ],
                }
            }
        }
        buf = io.StringIO()
        with patch.object(sys, "argv", ["anilist_releases.py"]), \
             patch.object(anilist_releases, "get_today_airing_anime", return_value=mixed_payload), \
             redirect_stdout(buf):
            anilist_releases.main()

        parsed = json.loads(buf.getvalue())
        self.assertEqual(parsed["total"], 3)
        self.assertEqual(parsed["next_airing_at"], future_ts)
        self.assertEqual(len(parsed["releases"]), 2)
        # Sorted by airingAt ascending
        self.assertEqual(parsed["releases"][0]["title"], "Unknown Title")
        self.assertEqual(parsed["releases"][1]["title"], "Later Show")
        self.assertEqual(parsed["releases"][1]["cover_image"], "")

    def test_main_ping_mode_and_days_bounds(self):
        """Verifies --ping mode handles null fields and --days enforces [-30, 30]."""
        ping_payload = {
            "data": {
                "Page": {
                    "pageInfo": {"hasNextPage": False},
                    "airingSchedules": [{"airingAt": 1700001000}, {"airingAt": None}, None],
                }
            }
        }
        buf = io.StringIO()
        with patch.object(sys, "argv", ["anilist_releases.py", "--ping"]), \
             patch.object(anilist_releases, "get_today_airing_anime", return_value=ping_payload), \
             redirect_stdout(buf):
            anilist_releases.main()
        parsed = json.loads(buf.getvalue())
        self.assertEqual(parsed["airingAt_list"], [1700001000])
        self.assertEqual(parsed["total"], 1)

        with patch.object(sys, "argv", ["anilist_releases.py", "--days", "99"]), \
             patch("sys.stderr", new=io.StringIO()):
            with self.assertRaises(SystemExit) as ctx:
                anilist_releases.main()
            self.assertNotEqual(ctx.exception.code, 0)

    def test_anilist_service_normalizes_days_and_guards_corrupt_cache(self):
        """Section 2.5: days=None/bool normalized to 0 in translator & anilist_service; malformed day_cache handled safely."""
        # 1. Translator normalizes days=None / bool / string to int
        req_none = translator.translate({"action": "get_anilist_releases", "days": None})
        req_bool = translator.translate({"action": "get_anilist_releases", "days": True})
        req_str = translator.translate({"action": "get_anilist_releases", "days": "-2"})
        self.assertEqual(req_none.days, 0)
        self.assertEqual(req_bool.days, 0)
        self.assertEqual(req_str.days, -2)

        # 2. Malformed day_cache on disk triggers fresh fetch instead of KeyError/AttributeError
        cache_file = os.path.join(self.test_dir, "anilist_cache.json")
        with open(cache_file, "w", encoding="utf-8") as f:
            json.dump({"today_timestamp": time.time(), "offsets": {"0": "corrupt-entry"}}, f)

        captured_days = []

        def fake_fetch(_self, days=0):
            captured_days.append(days)
            return {
                "success": True,
                "output": json.dumps({"releases": [{"title": "Fresh"}], "total": 1, "raw_schedules_for_cache": []}),
            }

        with patch.object(anilist_service.AniListCache, "_fetch_from_anilist_script", fake_fetch):
            res = anilist_service.get_anilist_releases_with_cache(
                force_refresh=False,
                delete_cache=False,
                is_cache_disabled=False,
                days=None,
                cache_file=cache_file,
                script_dir=self.test_dir,
                send_message_func=MagicMock(),
            )
            self.assertTrue(res["success"])
            self.assertEqual(captured_days, [0])
            self.assertEqual(res["output"]["releases"][0]["title"], "Fresh")

            # Subsequent call hits cache without refetching
            res_cached = anilist_service.get_anilist_releases_with_cache(
                force_refresh=False,
                delete_cache=False,
                is_cache_disabled=False,
                days=False,
                cache_file=cache_file,
                script_dir=self.test_dir,
                send_message_func=MagicMock(),
            )
            self.assertTrue(res_cached["success"])
            self.assertEqual(captured_days, [0])
            self.assertEqual(res_cached["output"]["releases"][0]["title"], "Fresh")


if __name__ == "__main__":
    unittest.main()
