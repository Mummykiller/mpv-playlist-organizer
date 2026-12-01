import tkinter as tk
from tkinter import ttk, scrolledtext, messagebox, filedialog
import threading
import queue
import logging
import platform
import os
import json
import file_io
import services
from .installer_logic import (
    HOST_NAME, SUPPORTED_BROWSERS, get_logic_for_platform, validate_browser_name, validate_extension_id
)

MODERN_FONT = "Segoe UI"
MONO_FONT = "Consolas" if platform.system() == "Windows" else "Monospace"

class Tooltip:
    """
    Creates a tooltip for a given widget.
    """
    def __init__(self, widget, text):
        self.widget = widget
        self.text = text
        self.tooltip_window = None
        self.widget.bind("<Enter>", self.show_tooltip)
        self.widget.bind("<Leave>", self.hide_tooltip)

    def show_tooltip(self, event=None):
        if str(self.widget['state']) == 'disabled':
            return

        try:
            bbox = self.widget.bbox("insert")
            x, y, _, _ = bbox if bbox else (0, 0, 0, 0)
        except Exception as e:
            logging.debug(f"[UI] Tooltip bbox fallback for widget: {e}")
            x, y, _, _ = (0, 0, 0, 0)
        x += self.widget.winfo_rootx() + 25
        y += self.widget.winfo_rooty() + 25

        self.tooltip_window = tw = tk.Toplevel(self.widget)
        tw.wm_overrideredirect(True)
        tw.wm_geometry(f"+{x}+{y}")

        label = tk.Label(tw, text=self.text, justify=tk.LEFT,
                         background="#ffffe0", relief=tk.SOLID, borderwidth=1,
                         font=("Segoe UI", 9, "normal"))
        label.pack(ipadx=4, ipady=2)

    def hide_tooltip(self, event=None):
        if self.tooltip_window:
            self.tooltip_window.destroy()
        self.tooltip_window = None

class HostManagerApp:
    def __init__(self, root):
        self.root = root
        self.root.title("MPV Playlist Organizer - Host Manager")
        self.log_queue = queue.Queue()

        self._setup_ui()

        self.root.resizable(False, False)

        window_width = 640
        window_height = 600
        screen_width = self.root.winfo_screenwidth()
        screen_height = self.root.winfo_screenheight()
        center_x = int(screen_width / 2 - window_width / 2)
        center_y = int(screen_height / 2 - window_height / 2)
        self.root.geometry(f'{window_width}x{window_height}+{center_x}+{center_y}')

        self.logic = self._get_logic_strategy()
        self.root.after(100, self._process_log_queue)
        self.root.after(200, self._check_dependencies_async)

    def _get_logic_strategy(self):
        return get_logic_for_platform(
            log_func=self.log,
            ask_file_func=self._ask_file_path_sync,
            ask_dir_func=self._ask_directory_sync
        )

    def _wait_for_dialog_result(self, q):
        while True:
            try:
                return q.get(timeout=0.2)
            except queue.Empty:
                try:
                    if not self.root.winfo_exists():
                        return ""
                except tk.TclError:
                    return ""

    def _ask_file_path_sync(self, title, filetypes):
        q = queue.Queue()
        def _ask():
            path = filedialog.askopenfilename(title=title, filetypes=filetypes, parent=self.root)
            q.put(path)
        try:
            self.root.after(0, _ask)
        except tk.TclError:
            return ""
        return self._wait_for_dialog_result(q)

    def _ask_directory_sync(self, title):
        q = queue.Queue()
        def _ask():
            path = filedialog.askdirectory(title=title, parent=self.root)
            q.put(path)
        try:
            self.root.after(0, _ask)
        except tk.TclError:
            return ""
        return self._wait_for_dialog_result(q)

    def _setup_ui(self):
        bg_color = "#f8f9fa"
        self.root.configure(bg=bg_color)
        style = ttk.Style()
        style.theme_use('clam')
        style.configure(".", background=bg_color, font=("Segoe UI", 11, "normal"))
        style.configure("TFrame", background=bg_color)
        style.configure("TLabel", background=bg_color)
        style.configure("TCheckbutton", background=bg_color)
        style.configure("TButton", padding=8, relief="flat", background="#5865f2", foreground="white", borderwidth=0, font=("Segoe UI", 11, "bold"))
        style.map("TButton", background=[('active', '#4f5bda'), ('disabled', '#cccccc')])
        style.configure("Uninstall.TButton", background="#ed4245", font=("Segoe UI", 11, "bold"))
        style.map("Uninstall.TButton", background=[('active', '#da3739')])
        style.configure("Header.TLabel", font=("Segoe UI", 18, "bold"), foreground="#2c2f33")

        main_frame = ttk.Frame(self.root, padding="25")
        main_frame.pack(fill=tk.BOTH, expand=True)
        ttk.Label(main_frame, text="MPV Playlist Organizer", style="Header.TLabel").pack(pady=(0, 20))

        settings_frame = ttk.Frame(main_frame)
        settings_frame.pack(fill=tk.X, pady=(0, 10))
        settings_frame.columnconfigure(1, weight=1)

        ttk.Label(settings_frame, text="Extension ID:", font=("Segoe UI", 11, "bold")).grid(row=0, column=0, sticky=tk.W, pady=4)
        id_input_frame = ttk.Frame(settings_frame)
        id_input_frame.grid(row=0, column=1, sticky="ew", padx=(10, 0))
        id_input_frame.columnconfigure(0, weight=1)
        self.extension_id_var = tk.StringVar()
        self.extension_id_entry = ttk.Entry(id_input_frame, textvariable=self.extension_id_var, font=("Segoe UI", 11))
        self.extension_id_entry.grid(row=0, column=0, sticky="ew")
        self.detect_id_btn = ttk.Button(id_input_frame, text="Detect", command=self.run_detect_id, width=7)
        self.detect_id_btn.grid(row=0, column=1, sticky=tk.E, padx=(5, 0))
        Tooltip(self.detect_id_btn, "Automatically find the Extension ID for the selected browser")

        bypass_label = ttk.Label(settings_frame, text="Advanced URL Analysis:", font=("Segoe UI", 11, "bold"))
        bypass_label.grid(row=1, column=0, sticky=tk.W, pady=4)
        self.create_bypass_var = tk.BooleanVar(value=False)
        self.bypass_checkbutton = ttk.Checkbutton(settings_frame, variable=self.create_bypass_var)
        self.bypass_checkbutton.grid(row=1, column=1, sticky=tk.W, padx=(10, 0))

        yt_bypass_label = ttk.Label(settings_frame, text="YouTube Account Integration:", font=("Segoe UI", 11, "bold"))
        yt_bypass_label.grid(row=2, column=0, sticky=tk.W, pady=4)
        self.yt_bypass_label = yt_bypass_label
        self.enable_youtube_bypass_var = tk.BooleanVar(value=False)
        self.yt_bypass_checkbutton = ttk.Checkbutton(settings_frame, variable=self.enable_youtube_bypass_var)
        self.yt_bypass_checkbutton.grid(row=2, column=1, sticky=tk.W, padx=(10, 0))

        browser_label = ttk.Label(settings_frame, text="Browser for Analysis:", font=("Segoe UI", 11, "bold"))
        browser_label.grid(row=3, column=0, sticky=tk.W, pady=4)
        self.browser_label = browser_label
        browser_input_frame = ttk.Frame(settings_frame)
        browser_input_frame.grid(row=3, column=1, sticky="ew", padx=(10, 0))
        browser_input_frame.columnconfigure(0, weight=1)
        self.browser_var = tk.StringVar()
        self.browser_combobox = ttk.Combobox(browser_input_frame, textvariable=self.browser_var, state="readonly", font=("Segoe UI", 11))
        self.browser_combobox['values'] = SUPPORTED_BROWSERS
        self.browser_combobox.grid(row=0, column=0, sticky="ew")
        self.diagnostics_btn = ttk.Button(browser_input_frame, text="Run Diagnostics", command=self.run_diagnostics)
        self.diagnostics_btn.grid(row=0, column=1, sticky=tk.E, padx=(5, 0))

        self.bypass_checkbutton.config(command=self._toggle_url_analysis_widgets)

        manifest_candidates = [
            os.path.join(file_io.DATA_DIR, f"{HOST_NAME}-chrome.json"),
            os.path.join(file_io.DATA_DIR, f"{HOST_NAME}.json"),
        ]
        manifest_file_path = next((p for p in manifest_candidates if os.path.exists(p)), manifest_candidates[0])
        if os.path.exists(manifest_file_path):
            try:
                with open(manifest_file_path, 'r', encoding='utf-8') as f:
                    manifest_data = json.load(f)
                allowed_origins = manifest_data.get("allowed_origins")
                if allowed_origins:
                    ext_id = allowed_origins[0].replace("chrome-extension://", "").replace("/", "")
                    self.extension_id_var.set(ext_id)
            except (OSError, json.JSONDecodeError, KeyError, IndexError) as e:
                logging.debug(f"[UI] Failed to read existing manifest: {e}")

        current_config = file_io.get_settings()
        self.create_bypass_var.set(current_config.get("enable_url_analysis", False))
        self.enable_youtube_bypass_var.set(current_config.get("enable_youtube_analysis", False))
        self.browser_var.set(current_config.get("browser_for_url_analysis", "brave"))
        self._toggle_url_analysis_widgets()

        button_frame = ttk.Frame(main_frame)
        button_frame.pack(fill=tk.X, pady=10)
        self.install_button = ttk.Button(button_frame, text="Install", command=self.run_install)
        self.install_button.pack(side=tk.LEFT, fill=tk.X, expand=True, padx=(0, 5))
        self.uninstall_button = ttk.Button(button_frame, text="Uninstall", style="Uninstall.TButton", command=self.run_uninstall)
        self.uninstall_button.pack(side=tk.RIGHT, fill=tk.X, expand=True, padx=(5, 0))

        cli_button_frame = ttk.Frame(main_frame)
        cli_button_frame.pack(fill=tk.X, pady=5)
        self.cli_button = ttk.Button(cli_button_frame, text="Install CLI Wrapper (mpv-cli)", command=self.run_install_cli)
        self.cli_button.pack(fill=tk.X, expand=True)

        path_button_frame = ttk.Frame(main_frame)
        path_button_frame.pack(fill=tk.X, pady=(0, 5))
        self.path_button = ttk.Button(path_button_frame, text="Add Folder to User PATH", command=self.run_add_to_path)
        self.path_button.pack(fill=tk.X, expand=True)

        status_frame = ttk.Frame(main_frame)
        status_frame.pack(fill=tk.X, pady=(5, 0))
        self.status_var = tk.StringVar(value="")
        self.status_label = ttk.Label(status_frame, textvariable=self.status_var, font=(MODERN_FONT, 9), foreground="#555555")
        self.status_label.pack(side=tk.LEFT, anchor=tk.W)
        self.progress_bar = ttk.Progressbar(status_frame, mode="indeterminate", length=160)

        ttk.Label(main_frame, text="Log Output:", font=(MODERN_FONT, 11, "bold")).pack(anchor=tk.W, pady=(10, 5))
        self.log_area = scrolledtext.ScrolledText(main_frame, wrap=tk.WORD, height=14, font=(MONO_FONT, 10), relief="flat", borderwidth=1)
        self.log_area.pack(fill=tk.BOTH, expand=True)
        self.log_area.configure(state='disabled')

    def _process_log_queue(self):
        while True:
            try:
                msg = self.log_queue.get_nowait()
            except queue.Empty:
                break
            self.log_area.configure(state='normal')
            self.log_area.insert(tk.END, msg + "\n")
            self.log_area.configure(state='disabled')
            self.log_area.see(tk.END)
        self.root.after(100, self._process_log_queue)

    def log(self, message):
        self.log_queue.put(message)

    def _set_action_buttons_state(self, state):
        self._operation_in_progress = state == tk.DISABLED
        for attr in ("install_button", "uninstall_button", "cli_button", "path_button", "diagnostics_btn", "detect_id_btn"):
            btn = getattr(self, attr, None)
            if btn is not None:
                btn.config(state=state)

    def _finish_operation_ui(self):
        try:
            root = getattr(self, "root", None)
            if root is not None and not root.winfo_exists():
                return
        except tk.TclError:
            return
        self._set_action_buttons_state(tk.NORMAL)

    def run_install(self):
        if getattr(self, "_operation_in_progress", False):
            return
        extension_id = self.extension_id_var.get().strip()
        if not extension_id:
            messagebox.showerror("Error", "Extension ID cannot be empty.")
            return
        try:
            valid_id = validate_extension_id(extension_id)
            if not valid_id:
                messagebox.showerror("Error", "Invalid Extension ID format. Must be 32 lowercase letters (a-p).")
                return
            if isinstance(valid_id, str):
                extension_id = valid_id
        except ValueError as e:
            messagebox.showerror("Error", str(e))
            return
        create_bypass = self.create_bypass_var.get()
        raw_browser = self.browser_var.get()
        try:
            browser_for_bypass = validate_browser_name(raw_browser, allow_empty=not create_bypass) or "brave"
        except ValueError as e:
            messagebox.showerror("Error", str(e))
            return
        enable_youtube_bypass = self.enable_youtube_bypass_var.get()
        self._set_action_buttons_state(tk.DISABLED)
        threading.Thread(
            target=self._install_thread,
            args=(extension_id, create_bypass, browser_for_bypass, enable_youtube_bypass),
            daemon=True,
        ).start()

    def run_uninstall(self):
        if getattr(self, "_operation_in_progress", False):
            return
        if not messagebox.askyesno("Confirm Uninstall", "Are you sure?"):
            return
        self._set_action_buttons_state(tk.DISABLED)
        threading.Thread(target=self._uninstall_thread, daemon=True).start()

    def run_install_cli(self):
        if getattr(self, "_operation_in_progress", False):
            return
        self._set_action_buttons_state(tk.DISABLED)
        threading.Thread(target=self._install_cli_thread, daemon=True).start()

    def _toggle_url_analysis_widgets(self):
        enabled = self.create_bypass_var.get()
        state = tk.NORMAL if enabled else tk.DISABLED
        # Keep browser selector and diagnostics enabled so users can detect Extension ID
        # or run diagnostics without turning on Advanced URL Analysis.
        self.browser_combobox.config(state="readonly")
        self.diagnostics_btn.config(state=tk.NORMAL)
        self.browser_label.config(state=tk.NORMAL)
        self.yt_bypass_checkbutton.config(state=state)
        self.yt_bypass_label.config(state=state)

    def run_add_to_path(self):
        if getattr(self, "_operation_in_progress", False):
            return
        self._set_action_buttons_state(tk.DISABLED)
        self.path_button.config(text="Checking User PATH...")
        self.status_var.set("Checking User PATH...")
        self.log("Checking User PATH...")
        threading.Thread(target=self._add_to_path_thread, daemon=True).start()

    def _check_dependencies_async(self):
        threading.Thread(target=self._check_dependencies_thread, daemon=True).start()

    def _check_dependencies_thread(self):
        status = services.check_mpv_and_ytdlp_status(file_io.get_mpv_executable, lambda msg: None)
        if not status['mpv']['found']:
            self.root.after(0, self._prompt_for_mpv)
        warnings = self.logic.check_dependencies()
        for w in warnings:
            self.log(f"WARNING: {w.splitlines()[0]}")

    def _prompt_for_mpv(self):
        top = tk.Toplevel(self.root)
        top.title("MPV Not Found")
        top.geometry("650x420")
        frame = ttk.Frame(top, padding=30)
        frame.pack(fill=tk.BOTH, expand=True)
        ttk.Label(frame, text="⚠️ MPV Media Player Missing", font=(MODERN_FONT, 14, "bold"), foreground="#ed4245").pack(anchor=tk.W, pady=(0, 10))

        def browse_path():
            path = filedialog.askopenfilename(title="Select mpv")
            if path:
                file_io.set_settings({"mpv_path": path})
                top.destroy()
                self._check_dependencies_async()

        ttk.Button(frame, text="📂 Select mpv executable manually...", command=browse_path).pack(fill=tk.X, pady=(0, 20))
        ttk.Button(frame, text="Ignore", command=top.destroy).pack(side=tk.BOTTOM, anchor=tk.E)

    def run_diagnostics(self):
        if getattr(self, "_operation_in_progress", False):
            return
        raw_browser = self.browser_var.get()
        try:
            browser = validate_browser_name(raw_browser, allow_empty=True)
        except ValueError as e:
            messagebox.showerror("Error", str(e))
            return
        self._set_action_buttons_state(tk.DISABLED)
        self.diagnostics_btn.config(text="Running Diagnostics...")
        self.browser_combobox.config(state="disabled")
        self.bypass_checkbutton.config(state=tk.DISABLED)
        self.status_var.set(f"Running diagnostics for {browser or 'selected browser'}...")
        self.progress_bar.pack(side=tk.RIGHT, padx=(10, 0))
        self.progress_bar.start(10)
        self.log(f"Running diagnostics for {browser or 'none'}...")

        def _test():
            report = ""
            has_err = False
            error_exc = None
            try:
                report, has_err = self.logic.run_diagnostics(browser)
            except Exception as e:
                error_exc = e
                self.log(f"Diagnostics error: {e}")
            finally:
                def _finish():
                    try:
                        if not self.root.winfo_exists():
                            return
                    except tk.TclError:
                        return
                    self.progress_bar.stop()
                    self.progress_bar.pack_forget()
                    self.status_var.set("")
                    self.diagnostics_btn.config(text="Run Diagnostics")
                    self.bypass_checkbutton.config(state=tk.NORMAL)
                    self._set_action_buttons_state(tk.NORMAL)
                    self._toggle_url_analysis_widgets()
                    if error_exc is not None:
                        messagebox.showerror("Diagnostics Error", str(error_exc))
                    else:
                        title = "Diagnostics Failed" if has_err else "Diagnostics Passed"
                        if has_err:
                            messagebox.showerror(title, report)
                        else:
                            messagebox.showinfo(title, report)
                self.root.after(0, _finish)

        threading.Thread(target=_test, daemon=True).start()

    def run_detect_id(self):
        if getattr(self, "_operation_in_progress", False):
            return
        raw_browser = self.browser_var.get()
        try:
            browser = validate_browser_name(raw_browser)
        except ValueError as e:
            messagebox.showerror("Error", str(e))
            return
        self._set_action_buttons_state(tk.DISABLED)

        def _detect():
            ext_id = None
            try:
                ext_id = self.logic.find_extension_id(browser)
            except Exception as e:
                self.log(f"Detection error: {e}")
            finally:
                def _finish():
                    self._finish_operation_ui()
                    if ext_id:
                        self.extension_id_var.set(ext_id)
                    else:
                        messagebox.showwarning("Not Found", "Could not find extension ID.")
                self.root.after(0, _finish)
        threading.Thread(target=_detect, daemon=True).start()

    def _install_thread(self, extension_id, create_bypass, browser_for_bypass, enable_youtube_bypass):
        try:
            self.logic.install(extension_id, create_bypass, browser_for_bypass, enable_youtube_bypass)
            self.log("Installation Finished!")
        except Exception as e:
            self.log(f"Error: {e}")
        finally:
            self.root.after(0, self._finish_operation_ui)

    def _uninstall_thread(self):
        try:
            self.logic.uninstall()
            self.log("Uninstallation Finished!")
        except Exception as e:
            self.log(f"Error: {e}")
        finally:
            self.root.after(0, self._finish_operation_ui)

    def _install_cli_thread(self):
        try:
            self.logic.install_cli()
            self.log("CLI Wrapper Installed!")
        except Exception as e:
            self.log(f"Error: {e}")
        finally:
            self.root.after(0, self._finish_operation_ui)

    def _show_manual_path_dialog(self, path_info):
        persist_cmd = path_info.get("persist_command", "")
        session_cmd = path_info.get("session_command", "")
        shell_rc = path_info.get("shell_rc", "~/.bashrc")
        commands_text = "\n".join(cmd for cmd in (persist_cmd, session_cmd) if cmd)
        if not commands_text:
            commands_text = path_info.get("command", "")

        dialog = tk.Toplevel(self.root)
        dialog.title("Manual PATH Setup")
        dialog.geometry("620x300")
        dialog.transient(self.root)
        dialog.grab_set()

        frame = ttk.Frame(dialog, padding=20)
        frame.pack(fill=tk.BOTH, expand=True)

        ttk.Label(
            frame,
            text=(
                "Automatic PATH modification is only supported on Windows.\n"
                f"Run the command(s) below in your terminal to add this folder to PATH ({shell_rc}):"
            ),
            wraplength=580,
            justify=tk.LEFT,
        ).pack(anchor=tk.W, pady=(0, 10))

        cmd_box = tk.Text(frame, height=4, wrap=tk.WORD, font=(MONO_FONT, 10), relief="solid", borderwidth=1)
        cmd_box.insert("1.0", commands_text)
        cmd_box.configure(state="disabled")
        cmd_box.pack(fill=tk.BOTH, expand=True, pady=(0, 10))

        feedback_var = tk.StringVar(value="")
        ttk.Label(frame, textvariable=feedback_var, foreground="#2e7d32", font=(MODERN_FONT, 9, "bold")).pack(anchor=tk.W, pady=(0, 8))

        btn_frame = ttk.Frame(frame)
        btn_frame.pack(fill=tk.X)

        def copy_command():
            self.root.clipboard_clear()
            self.root.clipboard_append(commands_text)
            self.root.update()
            feedback_var.set("Copied command(s) to clipboard!")

        ttk.Button(btn_frame, text="Copy Command", command=copy_command).pack(side=tk.LEFT)
        ttk.Button(btn_frame, text="Close", command=dialog.destroy).pack(side=tk.RIGHT)

    def _add_to_path_thread(self):
        result = None
        error_exc = None
        try:
            result = self.logic.add_to_path()
        except Exception as e:
            error_exc = e
            self.log(f"Error: {e}")
        finally:
            def _finish():
                try:
                    if not self.root.winfo_exists():
                        return
                except tk.TclError:
                    return
                self._set_action_buttons_state(tk.NORMAL)
                self.path_button.config(text="Add Folder to User PATH")
                self.status_var.set("")
                if error_exc is not None:
                    messagebox.showerror("Error", str(error_exc))
                    return
                if result == "Success":
                    self.log("Added to PATH!")
                    messagebox.showinfo("PATH Updated", "Directory successfully added to user PATH.")
                elif isinstance(result, dict) and result.get("status") == "manual":
                    self._show_manual_path_dialog(result)
                elif isinstance(result, str) and result.lower() == "manual":
                    self._show_manual_path_dialog({"status": "manual", "command": ""})
                else:
                    self.log(str(result))
                    messagebox.showinfo("User PATH", str(result))
            self.root.after(0, _finish)
