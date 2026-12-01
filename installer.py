#!/usr/bin/env python3
import sys
import os

# Prevent __pycache__ generation
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'
sys.dont_write_bytecode = True

# --- GUI Detection (probe before Windows pythonw.exe relaunch so headless installs keep stdin/stdout) ---
GUI_AVAILABLE = True
try:
    import tkinter as tk
    from installer_src.installer_ui import HostManagerApp
except ImportError:
    GUI_AVAILABLE = False

from installer_cli import CommandLineApp


def _should_relaunch_pythonw(gui_available=None, platform_name=None, executable=None, argv=None):
    """Returns the pythonw.exe path to re-launch under on Windows GUI mode, or None."""
    if gui_available is None:
        gui_available = GUI_AVAILABLE
    if platform_name is None:
        platform_name = sys.platform
    if executable is None:
        executable = sys.executable
    if argv is None:
        argv = sys.argv
    if not gui_available or platform_name != "win32" or "--cli" in argv:
        return None
    if not executable.lower().endswith("python.exe"):
        return None
    pythonw = os.path.join(os.path.dirname(executable), "pythonw.exe")
    return pythonw if os.path.isfile(pythonw) else None


def main():
    # Priority 1: Force CLI if requested via argument or if GUI/Tkinter is unavailable
    force_cli = "--cli" in sys.argv or not GUI_AVAILABLE

    if force_cli:
        app = CommandLineApp()
        app.run()
    else:
        # Launch the Tkinter GUI; fall back to CLI if no display is available
        try:
            root = tk.Tk()
        except tk.TclError as e:
            print(f"GUI unavailable ({e}); falling back to CLI mode.", file=sys.stderr)
            app = CommandLineApp()
            app.run()
            return
        app = HostManagerApp(root)
        root.mainloop()


if __name__ == "__main__":
    pythonw_exe = _should_relaunch_pythonw()
    if pythonw_exe:
        import subprocess
        # Re-launch with pythonw.exe to hide the console when Tkinter GUI is available
        subprocess.Popen([pythonw_exe, "-B", __file__] + sys.argv[1:])
        sys.exit(0)
    main()
