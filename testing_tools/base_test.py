import logging
import os
import shutil
import sys
import tempfile
import time
import unittest

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

# Add project root to path
PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

import file_io
from utils import logger

class BaseTestCase(unittest.TestCase):
    """Base class for all MPV Playlist Organizer tests."""

    def setUp(self):
        # Create a clean temp directory for logs and data
        self.test_dir = tempfile.mkdtemp()
        self.test_temp_dir = os.path.join(self.test_dir, "tmp")
        os.makedirs(self.test_temp_dir, exist_ok=True)

        # Isolate file_io paths so tests never touch live DATA_DIR or shared TEMP_DIR
        self._orig_file_io_data_dir = file_io.DATA_DIR
        self._orig_file_io_temp_dir = file_io.TEMP_DIR
        file_io.TEMP_DIR = self.test_temp_dir
        file_io.initialize_paths(self.test_dir)

        # Mock UI message sender
        self.sent_messages = []
        def mock_send(msg):
            self.sent_messages.append(msg)
        self.mock_send = mock_send

        # Initialize logger with temp dir
        logger.set_ui_sender(mock_send)
        logger.initialize(self.test_dir, PROJECT_ROOT)

        # Common paths
        self.main_log = os.path.join(self.test_dir, "native_host.log")
        self.ipc_log = os.path.join(self.test_dir, "ipc_events.log")
        self.browser_error_log = os.path.join(self.test_dir, "browser_errors.log")

    def tearDown(self):
        logger.set_ui_sender(None)
        logger.shutdown()
        file_io.TEMP_DIR = self._orig_file_io_temp_dir
        file_io.initialize_paths(self._orig_file_io_data_dir)

        if os.path.exists(self.test_dir):
            for attempt in range(3):
                try:
                    shutil.rmtree(self.test_dir)
                    break
                except OSError as e:
                    if attempt == 2:
                        logging.warning(f"Failed to remove temp test_dir {self.test_dir}: {e}")
                    else:
                        time.sleep(0.05)

        # Reset logging for next test
        root = logging.getLogger()
        root.handlers.clear()
        logger._is_initialized = False

    def wait_for_async(self, seconds=0.1):
        """Wait for background threads (like the logger) to catch up."""
        time.sleep(seconds)
