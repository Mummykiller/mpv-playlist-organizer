import json
import os
import pathlib
import shutil
import subprocess
import sys
import time
import unittest
import wave

# Prevent __pycache__ generation
sys.dont_write_bytecode = True
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from base_test import BaseTestCase

from utils import ipc_utils

MPV_BIN = shutil.which("mpv")


def _write_silent_wav(path, duration_secs=0.5, sample_rate=8000):
    """Generates a tiny valid PCM WAV file for deterministic offline headless MPV playback."""
    num_frames = int(sample_rate * duration_secs)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(1)  # 8-bit unsigned PCM (silence = 0x80)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x80" * num_frames)


def _isolated_mpv_env(temp_dir):
    env = os.environ.copy()
    env["XDG_DATA_HOME"] = os.path.join(temp_dir, "xdg_data")
    env["XDG_CONFIG_HOME"] = os.path.join(temp_dir, "xdg_config")
    env["XDG_CACHE_HOME"] = os.path.join(temp_dir, "xdg_cache")
    env["XDG_RUNTIME_DIR"] = os.path.join(temp_dir, "xdg_runtime")
    env["HOME"] = os.path.join(temp_dir, "home")
    env["TMPDIR"] = os.path.join(temp_dir, "tmp")
    for key in ("XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "HOME", "TMPDIR"):
        os.makedirs(env[key], mode=0o700, exist_ok=True)
    return env


@unittest.skipIf(MPV_BIN is None, "mpv binary is not installed; skipping headless Lua tests")
class TestHeadlessMpvLuaScripts(BaseTestCase):
    """Section 7.3: Functional headless MPV tests for adaptive_headers.lua, python_loader.lua, and on_completion.lua."""

    def setUp(self):
        super().setUp()
        self.mpv_env = _isolated_mpv_env(self.test_dir)
        self.scripts_dir = os.path.join(REPO_ROOT, "mpv_scripts")

    def _wait_for_property(self, ipc, prop_name, expected, timeout=4.0):
        deadline = time.monotonic() + timeout
        last_val = None
        while time.monotonic() < deadline:
            last_val = ipc.get_property(prop_name, timeout=0.3)
            if last_val == expected:
                return last_val
            time.sleep(0.05)
        return last_val

    def test_adaptive_headers_per_track_reset_and_user_data_id_lookup(self):
        """Section 3.5 & 7.3: adaptive_headers.lua resolves user-data/id via native property and resets Track 1 headers."""
        wav1 = os.path.join(self.test_dir, "track1.wav")
        wav2 = os.path.join(self.test_dir, "track2.wav")
        _write_silent_wav(wav1, duration_secs=4.0)
        _write_silent_wav(wav2, duration_secs=4.0)

        sock_path = os.path.join(self.mpv_env["XDG_RUNTIME_DIR"], "mpv_lua_test.sock")
        script_path = os.path.join(self.scripts_dir, "adaptive_headers.lua")

        cmd = [
            MPV_BIN,
            "--no-config",
            "--vo=null",
            "--ao=null",
            "--idle=yes",
            "--pause=yes",
            f"--input-ipc-server={sock_path}",
            f"--script={script_path}",
            "--referrer=https://kwik.cx/",
            "--user-agent=Track1CliUA",
            "--ytdl-raw-options=ignore-config=,cookies-from-browser=firefox,user-agent=Track1CliUA",
        ]

        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=self.mpv_env)
        ipc = ipc_utils.IPCSocketManager()
        try:
            self.assertTrue(ipc.connect(sock_path, timeout=5.0), "Failed to connect to headless mpv IPC")

            url1 = f"{pathlib.Path(wav1).as_uri()}#mpv_organizer_id=item_a"
            url2 = f"{pathlib.Path(wav2).as_uri()}#mpv_organizer_id=item_b"

            opts_a = {
                "id": "item_a",
                "title": "Episode Alpha",
                "use_ytdl_mpv": False,
                "headers": {"Referer": "https://site-a.example/", "User-Agent": "AgentAlpha"},
            }
            opts_b = {
                "id": "item_b",
                "title": "Episode Beta",
                "use_ytdl_mpv": False,
            }

            ipc.send({"command": ["script-message", "set_url_options", url1, json.dumps(opts_a), "0"]})
            ipc.send({"command": ["script-message", "set_url_options", url2, json.dumps(opts_b), "1"]})

            # Load Track 1 (item_a) and verify user-data/id lookup matched id_options["item_a"]
            ipc.send({"command": ["loadfile", url1, "replace"]})
            self.assertEqual(self._wait_for_property(ipc, "user-data/id", "item_a"), "item_a")
            self.assertEqual(self._wait_for_property(ipc, "force-media-title", "Episode Alpha"), "Episode Alpha")
            self.assertEqual(ipc.get_property("referrer"), "https://site-a.example/")
            self.assertEqual(ipc.get_property("user-agent"), "AgentAlpha")

            # Load Track 2 (item_b) and verify Track 1's CLI/item headers and cookies did NOT leak
            ipc.send({"command": ["loadfile", url2, "replace"]})
            self.assertEqual(self._wait_for_property(ipc, "user-data/id", "item_b"), "item_b")
            self.assertEqual(self._wait_for_property(ipc, "force-media-title", "Episode Beta"), "Episode Beta")
            self.assertEqual(ipc.get_property("referrer") or "", "")
            self.assertEqual(ipc.get_property("user-agent"), "libmpv")

            ytdl_raw = ipc.get_property("ytdl-raw-options")
            ytdl_raw_str = json.dumps(ytdl_raw) if not isinstance(ytdl_raw, str) else ytdl_raw
            self.assertNotIn("cookies-from-browser", ytdl_raw_str)
            self.assertNotIn("Track1CliUA", ytdl_raw_str)

            # Verify remove_item and clear_live_playlist script-message handlers execute cleanly
            ipc.send({"command": ["script-message", "remove_item", "0", "item_a"]})
            ipc.send({"command": ["script-message", "clear_live_playlist", "item_b"]})
            self.assertIsNotNone(ipc.get_property("pid", timeout=1.0))

            ipc.send({"command": ["quit"]}, expect_response=False)
            proc.wait(timeout=5.0)
        finally:
            ipc.close(sweep_stale=False)
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=2.0)
            if proc.stdout:
                proc.stdout.close()

    def test_python_loader_preserves_apostrophe_in_folder_name(self):
        """Section 3.5 & 7.3: python_loader.lua preserves single quotes/apostrophes in folder_id."""
        fake_root = os.path.join(self.test_dir, "fake_project")
        os.makedirs(os.path.join(fake_root, "utils"), exist_ok=True)
        capture_file = os.path.join(self.test_dir, "captured_argv.json")

        stub_sync = os.path.join(fake_root, "utils", "fallback_sync.py")
        with open(stub_sync, "w", encoding="utf-8") as fh:
            fh.write(
                "import json, sys\n"
                f"with open({capture_file!r}, 'w', encoding='utf-8') as f:\n"
                "    json.dump(sys.argv[1:], f)\n"
            )

        wav_path = os.path.join(self.test_dir, "short.wav")
        _write_silent_wav(wav_path, duration_secs=1.5)
        media_uri = wav_path

        handshake_path = os.path.join(self.test_dir, "handshake.json")
        folder_name = "Shinku's Anime"
        with open(handshake_path, "w", encoding="utf-8") as fh:
            json.dump(
                {
                    "folder_id": folder_name,
                    "project_root": fake_root,
                    "python_executable": sys.executable,
                    "is_unmanaged": False,
                    "lua_options": {"id": "item_apo_1", "title": "Ep 1"},
                },
                fh,
            )

        cmd = [
            MPV_BIN,
            "--no-config",
            "--vo=null",
            "--ao=null",
            "--idle=no",
            f"--script={os.path.join(self.scripts_dir, 'adaptive_headers.lua')}",
            f"--script={os.path.join(self.scripts_dir, 'python_loader.lua')}",
            f"--script-opts-append=mpv_organizer-handshake={handshake_path}",
            "--",
            media_uri,
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=10.0, env=self.mpv_env)
        self.assertEqual(res.returncode, 0, f"mpv failed: {res.stdout}\n{res.stderr}")

        # Wait briefly for detached fallback_sync.py child to finish writing capture_file
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and not os.path.exists(capture_file):
            time.sleep(0.05)

        self.assertTrue(os.path.exists(capture_file), "fallback_sync.py stub was not invoked by python_loader.lua")
        with open(capture_file, "r", encoding="utf-8") as fh:
            argv = json.load(fh)
        self.assertIn("--folder", argv)
        folder_arg = argv[argv.index("--folder") + 1]
        self.assertEqual(folder_arg, folder_name)
        self.assertIn("--item", argv)
        self.assertEqual(argv[argv.index("--item") + 1], "item_apo_1")

    def test_on_completion_writes_flag_and_exits_with_code_99(self):
        """Section 3.5 & 7.3: on_completion.lua writes mpv_natural_completion_<pid>.flag in isolated flag_dir and quits 99."""
        flag_dir = os.path.join(self.test_dir, "isolated_flags")
        os.makedirs(flag_dir, exist_ok=True)

        wav_path = os.path.join(self.test_dir, "complete_7s.wav")
        _write_silent_wav(wav_path, duration_secs=7.0)
        media_uri = wav_path

        handshake_path = os.path.join(self.test_dir, "handshake_comp.json")
        with open(handshake_path, "w", encoding="utf-8") as fh:
            json.dump(
                {
                    "folder_id": "CompFolder",
                    "project_root": REPO_ROOT,
                    "flag_dir": flag_dir,
                    "lua_options": {"id": "comp_1", "title": "Finish Me", "resume_time": 5.5},
                },
                fh,
            )

        cmd = [
            MPV_BIN,
            "--no-config",
            "--vo=null",
            "--ao=null",
            "--ao-null-untimed=no",
            "--audio-buffer=0.05",
            "--idle=yes",
            "--speed=5",
            f"--script={os.path.join(self.scripts_dir, 'adaptive_headers.lua')}",
            f"--script={os.path.join(self.scripts_dir, 'on_completion.lua')}",
            f"--script-opts-append=mpv_organizer-handshake={handshake_path}",
            f"--script-opts-append=on_completion-flag_dir={flag_dir}",
            "--",
            media_uri,
        ]

        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=self.mpv_env)
        try:
            stdout, _ = proc.communicate(timeout=10.0)
        except subprocess.TimeoutExpired:
            proc.kill()
            stdout, _ = proc.communicate(timeout=2.0)
            self.fail(f"mpv with on_completion.lua timed out without quitting 99:\n{stdout}")

        self.assertEqual(proc.returncode, 99, f"Expected exit code 99, got {proc.returncode}:\n{stdout}")
        expected_flag = os.path.join(flag_dir, f"mpv_natural_completion_{proc.pid}.flag")
        self.assertTrue(os.path.exists(expected_flag), f"Expected completion flag at {expected_flag}")
        with open(expected_flag, "r", encoding="utf-8") as fh:
            flag_text = fh.read().strip()
        self.assertTrue(len(flag_text) > 0)

    def test_adaptive_headers_handshake_and_primed_resume_time_consumption(self):
        """adaptive_headers.lua applies handshake resume_time & primed-resume-time once and resets on next track."""
        wav1 = os.path.join(self.test_dir, "resume_t1.wav")
        wav2 = os.path.join(self.test_dir, "resume_t2.wav")
        wav3 = os.path.join(self.test_dir, "resume_t3.wav")
        _write_silent_wav(wav1, duration_secs=10.0)
        _write_silent_wav(wav2, duration_secs=10.0)
        _write_silent_wav(wav3, duration_secs=10.0)

        handshake_path = os.path.join(self.test_dir, "handshake_resume.json")
        with open(handshake_path, "w", encoding="utf-8") as fh:
            json.dump(
                {
                    "folder_id": "ResumeFolder",
                    "project_root": REPO_ROOT,
                    "playlist_start_index": 0,
                    "lua_options": {
                        "id": "hs_t1",
                        "title": "Handshake Track 1",
                        "resume_time": 4.0,
                        "use_ytdl_mpv": False,
                    },
                },
                fh,
            )

        sock_path = os.path.join(self.mpv_env["XDG_RUNTIME_DIR"], "mpv_resume_test.sock")
        script_path = os.path.join(self.scripts_dir, "adaptive_headers.lua")
        url1 = f"{pathlib.Path(wav1).as_uri()}#mpv_organizer_id=hs_t1"
        url2 = f"{pathlib.Path(wav2).as_uri()}#mpv_organizer_id=hs_t2"
        url3 = f"{pathlib.Path(wav3).as_uri()}#mpv_organizer_id=hs_t3"

        cmd = [
            MPV_BIN,
            "--no-config",
            "--vo=null",
            "--ao=null",
            "--idle=yes",
            "--pause=yes",
            f"--input-ipc-server={sock_path}",
            f"--script={script_path}",
            f"--script-opts-append=mpv_organizer-handshake={handshake_path}",
            "--",
            url1,
        ]

        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=self.mpv_env)
        ipc = ipc_utils.IPCSocketManager()
        try:
            self.assertTrue(ipc.connect(sock_path, timeout=5.0), "Failed to connect to headless mpv IPC")

            # 1. Track 1 gets handshake resume_time (4.0)
            self.assertEqual(self._wait_for_property(ipc, "user-data/id", "hs_t1"), "hs_t1")
            self.assertEqual(self._wait_for_property(ipc, "force-media-title", "Handshake Track 1"), "Handshake Track 1")
            start_t1 = ipc.get_property("start")
            self.assertIsNotNone(start_t1)
            self.assertAlmostEqual(float(start_t1), 4.0, places=1)

            # 2. Track 2 (no resume_time) must reset start to 0 (handshake resume_time was consumed)
            opts_t2 = {"id": "hs_t2", "title": "Track 2 Plain", "use_ytdl_mpv": False}
            opts_t3 = {"id": "hs_t3", "title": "Track 3 Primed", "use_ytdl_mpv": False}
            ipc.send({"command": ["script-message", "set_url_options", url2, json.dumps(opts_t2), "0"]})
            ipc.send({"command": ["script-message", "set_url_options", url3, json.dumps(opts_t3), "0"]})

            ipc.send({"command": ["loadfile", url2, "replace"]})
            self.assertEqual(self._wait_for_property(ipc, "user-data/id", "hs_t2"), "hs_t2")
            self.assertEqual(self._wait_for_property(ipc, "force-media-title", "Track 2 Plain"), "Track 2 Plain")
            start_t2 = ipc.get_property("start")
            self.assertAlmostEqual(float(start_t2 or 0), 0.0, places=1)

            # 3. Setting user-data/primed-resume-time before load applies start and clears it to ""
            ipc.send({"command": ["set_property", "user-data/primed-resume-time", "3.5"]})
            ipc.send({"command": ["loadfile", url3, "replace"]})
            self.assertEqual(self._wait_for_property(ipc, "user-data/id", "hs_t3"), "hs_t3")
            self.assertEqual(self._wait_for_property(ipc, "force-media-title", "Track 3 Primed"), "Track 3 Primed")
            start_t3 = ipc.get_property("start")
            self.assertIsNotNone(start_t3)
            self.assertAlmostEqual(float(start_t3), 3.5, places=1)
            self.assertEqual(ipc.get_property("user-data/primed-resume-time") or "", "")

            # 4. Loading Track 2 again must NOT inherit Track 3's primed-resume-time
            ipc.send({"command": ["loadfile", url2, "replace"]})
            self.assertEqual(self._wait_for_property(ipc, "user-data/id", "hs_t2"), "hs_t2")
            start_t2_again = ipc.get_property("start")
            self.assertAlmostEqual(float(start_t2_again or 0), 0.0, places=1)

            ipc.send({"command": ["quit"]}, expect_response=False)
            proc.wait(timeout=5.0)
        finally:
            ipc.close(sweep_stale=False)
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=2.0)
            if proc.stdout:
                proc.stdout.close()

    def test_on_completion_short_file_guard_and_manual_quit_suppression(self):
        """on_completion.lua skips flag/exit-99 for <5s files and when manual_quit_initiated is sent."""
        # Part 1: Short WAV (<5s) reaching EOF must NOT write flag or exit 99
        flag_dir_short = os.path.join(self.test_dir, "flags_short")
        os.makedirs(flag_dir_short, exist_ok=True)
        short_wav = os.path.join(self.test_dir, "short_1_5s.wav")
        _write_silent_wav(short_wav, duration_secs=1.5)

        handshake_short = os.path.join(self.test_dir, "handshake_short.json")
        with open(handshake_short, "w", encoding="utf-8") as fh:
            json.dump(
                {
                    "folder_id": "ShortFolder",
                    "project_root": REPO_ROOT,
                    "flag_dir": flag_dir_short,
                    "lua_options": {"id": "short_1", "title": "Short Clip"},
                },
                fh,
            )

        sock_short = os.path.join(self.mpv_env["XDG_RUNTIME_DIR"], "mpv_short_comp.sock")
        cmd_short = [
            MPV_BIN,
            "--no-config",
            "--vo=null",
            "--ao=null",
            "--ao-null-untimed=no",
            "--audio-buffer=0.05",
            "--idle=yes",
            "--speed=5",
            f"--input-ipc-server={sock_short}",
            f"--script={os.path.join(self.scripts_dir, 'adaptive_headers.lua')}",
            f"--script={os.path.join(self.scripts_dir, 'on_completion.lua')}",
            f"--script-opts-append=mpv_organizer-handshake={handshake_short}",
            f"--script-opts-append=on_completion-flag_dir={flag_dir_short}",
            "--",
            short_wav,
        ]
        proc_short = subprocess.Popen(cmd_short, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=self.mpv_env)
        ipc_short = ipc_utils.IPCSocketManager()
        try:
            self.assertTrue(ipc_short.connect(sock_short, timeout=5.0))
            self.assertEqual(self._wait_for_property(ipc_short, "idle-active", True, timeout=5.0), True)
            time.sleep(0.7)
            self.assertIsNone(proc_short.poll(), "Short <5s clip must not trigger exit 99")
            short_flag = os.path.join(flag_dir_short, f"mpv_natural_completion_{proc_short.pid}.flag")
            self.assertFalse(os.path.exists(short_flag), "Short <5s clip must not write completion flag")
            ipc_short.send({"command": ["quit"]}, expect_response=False)
            proc_short.wait(timeout=5.0)
            self.assertNotEqual(proc_short.returncode, 99)
        finally:
            ipc_short.close(sweep_stale=False)
            if proc_short.poll() is None:
                proc_short.kill()
                proc_short.wait(timeout=2.0)
            if proc_short.stdout:
                proc_short.stdout.close()

        # Part 2: manual_quit_initiated before EOF on >=5s WAV suppresses flag and exit 99
        flag_dir_manual = os.path.join(self.test_dir, "flags_manual")
        os.makedirs(flag_dir_manual, exist_ok=True)
        long_wav = os.path.join(self.test_dir, "manual_7s.wav")
        _write_silent_wav(long_wav, duration_secs=7.0)

        handshake_manual = os.path.join(self.test_dir, "handshake_manual.json")
        with open(handshake_manual, "w", encoding="utf-8") as fh:
            json.dump(
                {
                    "folder_id": "ManualFolder",
                    "project_root": REPO_ROOT,
                    "flag_dir": flag_dir_manual,
                    "lua_options": {"id": "manual_1", "title": "Manual Quit Clip", "resume_time": 5.5},
                },
                fh,
            )

        sock_manual = os.path.join(self.mpv_env["XDG_RUNTIME_DIR"], "mpv_manual_comp.sock")
        cmd_manual = [
            MPV_BIN,
            "--no-config",
            "--vo=null",
            "--ao=null",
            "--ao-null-untimed=no",
            "--audio-buffer=0.05",
            "--idle=yes",
            "--pause=yes",
            "--speed=5",
            f"--input-ipc-server={sock_manual}",
            f"--script={os.path.join(self.scripts_dir, 'adaptive_headers.lua')}",
            f"--script={os.path.join(self.scripts_dir, 'on_completion.lua')}",
            f"--script-opts-append=mpv_organizer-handshake={handshake_manual}",
            f"--script-opts-append=on_completion-flag_dir={flag_dir_manual}",
            "--",
            long_wav,
        ]
        proc_manual = subprocess.Popen(cmd_manual, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=self.mpv_env)
        ipc_manual = ipc_utils.IPCSocketManager()
        try:
            self.assertTrue(ipc_manual.connect(sock_manual, timeout=5.0))
            self.assertEqual(self._wait_for_property(ipc_manual, "user-data/id", "manual_1"), "manual_1")
            ipc_manual.send({"command": ["script-message", "manual_quit_initiated"]})
            ipc_manual.send({"command": ["set_property", "pause", False]})
            self.assertEqual(self._wait_for_property(ipc_manual, "idle-active", True, timeout=5.0), True)
            time.sleep(0.7)
            self.assertIsNone(proc_manual.poll(), "manual_quit_initiated must suppress exit 99")
            manual_flag = os.path.join(flag_dir_manual, f"mpv_natural_completion_{proc_manual.pid}.flag")
            self.assertFalse(os.path.exists(manual_flag), "manual_quit_initiated must suppress completion flag")
            ipc_manual.send({"command": ["quit"]}, expect_response=False)
            proc_manual.wait(timeout=5.0)
            self.assertNotEqual(proc_manual.returncode, 99)
        finally:
            ipc_manual.close(sweep_stale=False)
            if proc_manual.poll() is None:
                proc_manual.kill()
                proc_manual.wait(timeout=2.0)
            if proc_manual.stdout:
                proc_manual.stdout.close()


if __name__ == "__main__":
    unittest.main()
