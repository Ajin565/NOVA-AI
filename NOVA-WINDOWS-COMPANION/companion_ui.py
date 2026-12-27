"""Windows 11 System Tray UI and pairing/status/confirmation dialogs for NOVA AI Companion."""

from __future__ import annotations

import os
import subprocess
import threading
import webbrowser
from pathlib import Path
from typing import Any

from config import (
    APP_NAME,
    APP_VERSION,
    CompanionConfig,
    get_log_file_path,
    is_startup_enabled,
    is_windows_os,
    log_event,
    set_startup_enabled,
)
from pairing_client import PairingClient, format_seconds_remaining
from system_control import SystemController
from websocket_client import CompanionWebSocketClient


def _enable_windows_dpi_awareness() -> None:
    if not is_windows_os():
        return
    try:
        import ctypes

        ctypes.windll.shcore.SetProcessDpiAwareness(1)
    except Exception:
        try:
            import ctypes

            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


def _create_tray_icon_image(status: str) -> Any:
    from PIL import Image, ImageDraw

    palette = {
        "Connected": (16, 185, 129),            # Emerald
        "Connecting": (245, 158, 11),           # Amber
        "Waiting for pairing": (59, 130, 246),  # Blue
        "Authentication required": (245, 158, 11),
        "Execution failed": (239, 68, 68),      # Red
        "Disconnected": (100, 116, 139),        # Slate
    }
    accent = palette.get(status, (100, 116, 139))

    img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle((4, 4, 60, 60), radius=14, fill=(15, 23, 42, 255), outline=accent, width=4)
    # Minimal "N" emblem
    draw.polygon([(19, 46), (19, 18), (26, 18), (38, 36), (38, 18), (45, 18), (45, 46), (38, 46), (26, 28), (26, 46)], fill=(248, 250, 252, 255))
    # Live status dot bottom-right
    draw.ellipse((44, 44, 60, 60), fill=accent, outline=(15, 23, 42, 255), width=2)
    return img


def _open_log_file() -> None:
    log_path = get_log_file_path()
    log_path.touch(exist_ok=True)
    if is_windows_os():
        try:
            os.startfile(str(log_path))  # type: ignore[attr-defined]
            return
        except OSError:
            pass
    try:
        subprocess.Popen(["xdg-open", str(log_path)])
    except Exception:
        webbrowser.open(log_path.as_uri())


class TrayApplication:
    """Manages the Windows system tray icon and thread-safe Tkinter dialogs."""

    def __init__(
        self,
        config: CompanionConfig,
        pairing: PairingClient,
        system: SystemController,
        ws_client: CompanionWebSocketClient,
    ) -> None:
        self.config = config
        self.pairing = pairing
        self.system = system
        self.ws = ws_client
        self.icon: Any = None
        self._dialog_lock = threading.Lock()
        self._showing_pairing_for: str | None = None

        # Hook callbacks into live client + sensitive action gate
        self.ws.on_status = self._on_status_changed
        self.ws.on_pending_pairing = self._on_pending_pairing_detected
        self.system.on_confirm_sensitive = self._confirm_sensitive_action

    def _on_status_changed(self, status: str, _error: str | None) -> None:
        if self.icon is None:
            return
        try:
            self.icon.icon = _create_tray_icon_image(status)
            self.icon.title = f"{APP_NAME} — {status} ({self.config.device_name})"
            self.icon.update_menu()
        except Exception:
            pass

    def _on_pending_pairing_detected(self, pending: dict[str, Any]) -> None:
        session_id = str(pending.get("sessionId") or "")
        if not session_id or self._showing_pairing_for == session_id:
            return
        threading.Thread(target=self._show_approve_pairing_dialog, args=(pending,), daemon=True).start()

    # --- Tkinter Dialogs (each runs cleanly on its own thread on Windows) ---

    def _show_approve_pairing_dialog(self, pending: dict[str, Any]) -> None:
        session_id = str(pending.get("sessionId") or "")
        if not self._dialog_lock.acquire(blocking=False):
            return
        self._showing_pairing_for = session_id
        try:
            import tkinter as tk
            from tkinter import messagebox

            _enable_windows_dpi_awareness()
            root = tk.Tk()
            root.title("NOVA AI — Approve Pairing Request")
            root.configure(bg="#0f172a")
            root.resizable(False, False)
            root.attributes("-topmost", True)
            root.geometry("440x365")

            frame = tk.Frame(root, bg="#0f172a", padx=24, pady=20)
            frame.pack(fill="both", expand=True)

            tk.Label(frame, text="Pairing Request Detected", fg="#f8fafc", bg="#0f172a", font=("Segoe UI", 14, "bold")).pack(anchor="w")
            tk.Label(
                frame,
                text="Confirm that this code matches the code shown in NOVA AI.",
                fg="#94a3b8",
                bg="#0f172a",
                font=("Segoe UI", 9),
                wraplength=390,
                justify="left",
            ).pack(anchor="w", pady=(4, 14))

            code_box = tk.Frame(frame, bg="#1e293b", bd=1, relief="solid", padx=14, pady=12)
            code_box.pack(fill="x", pady=(0, 12))
            tk.Label(
                code_box,
                text=str(pending.get("pairingCode") or ""),
                fg="#38bdf8",
                bg="#1e293b",
                font=("Consolas", 22, "bold"),
            ).pack()

            owner_email = str(pending.get("ownerEmail") or "Verified Owner")
            tk.Label(frame, text=f"Account: {owner_email}", fg="#cbd5e1", bg="#0f172a", font=("Segoe UI", 9)).pack(anchor="w", pady=2)
            tk.Label(frame, text=f"Windows PC: {self.config.device_name}", fg="#cbd5e1", bg="#0f172a", font=("Segoe UI", 9)).pack(anchor="w", pady=2)
            ttl_label = tk.Label(frame, text="", fg="#fbbf24", bg="#0f172a", font=("Segoe UI", 9))
            ttl_label.pack(anchor="w", pady=(2, 16))

            expires_at = str(pending.get("expiresAt") or "")

            def _update_countdown() -> None:
                if not root.winfo_exists():
                    return
                secs = format_seconds_remaining(expires_at)
                if expires_at and secs == 0:
                    ttl_label.config(text="Code expired — click Connect Windows in NOVA AI.", fg="#f87171")
                elif expires_at:
                    ttl_label.config(text=f"Expires in {secs // 60}:{secs % 60:02d}")
                    root.after(1000, _update_countdown)

            _update_countdown()

            btn_row = tk.Frame(frame, bg="#0f172a")
            btn_row.pack(fill="x", side="bottom")

            def _approve() -> None:
                approve_btn.config(state="disabled", text="Connecting...")
                root.update_idletasks()
                ok, info = self.ws.approve_pairing_and_connect(pending)
                if ok:
                    messagebox.showinfo("Connected", "Pairing approved! Establishing authenticated WebSocket connection.", parent=root)
                    root.destroy()
                else:
                    messagebox.showerror("Pairing Failed", str(info), parent=root)
                    approve_btn.config(state="normal", text="Approve & Connect")

            def _deny() -> None:
                self.pairing.dismiss_session(session_id)
                root.destroy()

            approve_btn = tk.Button(
                btn_row,
                text="Approve & Connect",
                command=_approve,
                bg="#10b981",
                fg="#052e16",
                font=("Segoe UI", 10, "bold"),
                relief="flat",
                padx=16,
                pady=8,
                cursor="hand2",
            )
            approve_btn.pack(side="left", expand=True, fill="x", padx=(0, 6))

            tk.Button(
                btn_row,
                text="Deny",
                command=_deny,
                bg="#334155",
                fg="#f8fafc",
                font=("Segoe UI", 10),
                relief="flat",
                padx=16,
                pady=8,
                cursor="hand2",
            ).pack(side="right", expand=True, fill="x", padx=(6, 0))

            root.protocol("WM_DELETE_WINDOW", _deny)
            root.mainloop()
        except Exception as exc:
            log_event("pairing_dialog_error", status="error", detail=str(exc), level="ERROR")
        finally:
            self._showing_pairing_for = None
            self._dialog_lock.release()

    def _confirm_sensitive_action(self, title: str, description: str) -> bool:
        result = {"approved": False}
        done = threading.Event()

        def _prompt() -> None:
            try:
                import tkinter as tk
                from tkinter import messagebox

                _enable_windows_dpi_awareness()
                root = tk.Tk()
                root.withdraw()
                root.attributes("-topmost", True)
                result["approved"] = bool(messagebox.askyesno(title, description, parent=root))
                root.destroy()
            except Exception:
                result["approved"] = False
            finally:
                done.set()

        threading.Thread(target=_prompt, daemon=True).start()
        done.wait(timeout=60.0)
        return result["approved"]

    def _show_status_and_device_dialog(self, focus_tab: str = "status") -> None:
        def _run() -> None:
            try:
                import tkinter as tk
                from tkinter import filedialog, messagebox, simpledialog

                _enable_windows_dpi_awareness()
                root = tk.Tk()
                root.title(f"{APP_NAME} — {'Device Information' if focus_tab == 'device' else 'Connection Status'}")
                root.configure(bg="#0f172a")
                root.geometry("480x450")
                root.resizable(False, False)

                container = tk.Frame(root, bg="#0f172a", padx=20, pady=18)
                container.pack(fill="both", expand=True)

                tk.Label(container, text=APP_NAME, fg="#f8fafc", bg="#0f172a", font=("Segoe UI", 14, "bold")).pack(anchor="w")
                status_lbl = tk.Label(container, text="", fg="#38bdf8", bg="#0f172a", font=("Segoe UI", 11, "bold"))
                status_lbl.pack(anchor="w", pady=(2, 8))

                info_box = tk.Frame(container, bg="#1e293b", padx=14, pady=12)
                info_box.pack(fill="x", pady=(0, 12))

                info_text = tk.Label(
                    info_box,
                    text="",
                    fg="#e2e8f0",
                    bg="#1e293b",
                    font=("Segoe UI", 9),
                    justify="left",
                    anchor="w",
                )
                info_text.pack(fill="x")

                err_lbl = tk.Label(container, text="", fg="#f87171", bg="#0f172a", font=("Segoe UI", 9), wraplength=430, justify="left")
                err_lbl.pack(anchor="w", pady=(0, 8))

                # Permission checkboxes
                mk_var = tk.BooleanVar(value=self.config.allow_mouse_keyboard)
                br_var = tk.BooleanVar(value=self.config.allow_browser_automation)
                sc_var = tk.BooleanVar(value=self.config.allow_screen_capture)

                def _save_perms() -> None:
                    self.system.update_permissions(
                        {
                            "allowMouseKeyboard": mk_var.get(),
                            "allowBrowserAutomation": br_var.get(),
                            "allowScreenCapture": sc_var.get(),
                        }
                    )

                perm_frame = tk.LabelFrame(container, text="Permissions", fg="#94a3b8", bg="#0f172a", font=("Segoe UI", 9, "bold"), padx=10, pady=6)
                perm_frame.pack(fill="x", pady=(0, 12))
                for text, var in (
                    ("Allow Mouse & Keyboard Control", mk_var),
                    ("Allow Browser Automation", br_var),
                    ("Allow Screen Capture Upload (Privacy)", sc_var),
                ):
                    tk.Checkbutton(
                        perm_frame,
                        text=text,
                        variable=var,
                        command=_save_perms,
                        bg="#0f172a",
                        fg="#cbd5e1",
                        selectcolor="#1e293b",
                        activebackground="#0f172a",
                        activeforeground="#f8fafc",
                        font=("Segoe UI", 9),
                    ).pack(anchor="w")

                def _refresh_view() -> None:
                    if not root.winfo_exists():
                        return
                    color = "#10b981" if self.ws.is_connected else ("#f59e0b" if self.ws.status in ("Connecting", "Waiting for pairing") else "#94a3b8")
                    status_lbl.config(text=f"Status: {self.ws.status}", fg=color)
                    info_text.config(
                        text=(
                            f"Device Name:   {self.config.device_name}\n"
                            f"OS Version:    {self.config.os_version}\n"
                            f"App Version:   {APP_VERSION}\n"
                            f"Device ID:     {self.pairing.device_id or 'Not paired yet'}\n"
                            f"Owner Account: {self.pairing.owner_email or 'None'}\n"
                            f"Backend URL:   {self.config.relay_url}"
                        )
                    )
                    err_lbl.config(text=self.ws.last_error or "")
                    root.after(1200, _refresh_view)

                _refresh_view()

                row1 = tk.Frame(container, bg="#0f172a")
                row1.pack(fill="x", pady=(4, 6))

                def _check_pairing() -> None:
                    pending = self.ws.check_pairing_now()
                    if pending:
                        self._on_pending_pairing_detected(pending)
                    else:
                        messagebox.showinfo(
                            "No Pending Pairing",
                            "No pending pairing request was found on the backend.\n\nOpen NOVA AI and click CONNECT WINDOWS first.",
                            parent=root,
                        )

                def _pair_qr_file() -> None:
                    chosen = filedialog.askopenfilename(
                        title="Select NOVA AI Pairing QR Screenshot",
                        filetypes=[("Images", "*.png *.jpg *.jpeg *.bmp *.webp"), ("All files", "*.*")],
                        parent=root,
                    )
                    if not chosen:
                        return
                    ok, msg = self.pairing.pair_from_qr_image(chosen)
                    if ok:
                        messagebox.showinfo("Paired", f"Paired successfully! Connecting device {msg}...", parent=root)
                        self.ws.start()
                    else:
                        messagebox.showerror("QR Pairing Failed", msg, parent=root)

                def _pair_qr_json() -> None:
                    raw = simpledialog.askstring("Paste QR Payload", "Paste the QR JSON payload from NOVA AI:", parent=root)
                    if not raw:
                        return
                    ok, msg = self.pairing.pair_from_qr_payload(raw)
                    if ok:
                        messagebox.showinfo("Paired", f"Paired successfully! Connecting device {msg}...", parent=root)
                        self.ws.start()
                    else:
                        messagebox.showerror("QR Pairing Failed", msg, parent=root)

                tk.Button(row1, text="Check Pairing", command=_check_pairing, bg="#0284c7", fg="white", relief="flat", pady=6).pack(side="left", expand=True, fill="x", padx=(0, 4))
                tk.Button(row1, text="QR Image", command=_pair_qr_file, bg="#334155", fg="white", relief="flat", pady=6).pack(side="left", expand=True, fill="x", padx=4)
                tk.Button(row1, text="Paste QR JSON", command=_pair_qr_json, bg="#334155", fg="white", relief="flat", pady=6).pack(side="left", expand=True, fill="x", padx=(4, 0))

                row2 = tk.Frame(container, bg="#0f172a")
                row2.pack(fill="x", pady=(0, 4))
                tk.Button(row2, text="Reconnect", command=self.ws.reconnect, bg="#10b981", fg="#052e16", relief="flat", pady=6).pack(side="left", expand=True, fill="x", padx=(0, 4))
                tk.Button(row2, text="Disconnect", command=self.ws.disconnect, bg="#475569", fg="white", relief="flat", pady=6).pack(side="left", expand=True, fill="x", padx=4)
                tk.Button(
                    row2,
                    text="Unpair PC",
                    command=lambda: (
                        self.ws.unpair_and_disconnect()
                        if messagebox.askyesno("Unpair PC", "Remove saved pairing credentials from this Windows PC?", parent=root)
                        else None
                    ),
                    bg="#b91c1c",
                    fg="white",
                    relief="flat",
                    pady=6,
                ).pack(side="left", expand=True, fill="x", padx=(4, 0))

                root.mainloop()
            except Exception as exc:
                log_event("status_dialog_error", status="error", detail=str(exc), level="ERROR")

        threading.Thread(target=_run, daemon=True).start()

    # --- Tray Menu Callbacks ---

    def _on_start_companion(self, _icon: Any, _item: Any) -> None:
        self.ws.start()

    def _on_open_status(self, _icon: Any, _item: Any) -> None:
        self._show_status_and_device_dialog("status")

    def _on_open_device_info(self, _icon: Any, _item: Any) -> None:
        self._show_status_and_device_dialog("device")

    def _on_open_nova_ai(self, _icon: Any, _item: Any) -> None:
        webbrowser.open(self.config.app_url)

    def _on_emergency_stop(self, _icon: Any, _item: Any) -> None:
        self.system.trigger_emergency_stop()
        log_event("emergency_stop_tray", status="stopped", level="WARN")

    def _on_disconnect(self, _icon: Any, _item: Any) -> None:
        self.ws.disconnect()

    def _on_toggle_startup(self, _icon: Any, _item: Any) -> None:
        current = is_startup_enabled()
        set_startup_enabled(not current)

    def _on_view_logs(self, _icon: Any, _item: Any) -> None:
        _open_log_file()

    def _on_exit(self, icon: Any, _item: Any) -> None:
        self.ws.shutdown()
        try:
            icon.stop()
        except Exception:
            pass

    def run(self) -> None:
        import pystray

        def _status_label(_item: Any) -> str:
            return f"Status: {self.ws.status}"

        menu = pystray.Menu(
            pystray.MenuItem(_status_label, None, enabled=False),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Start Companion", self._on_start_companion),
            pystray.MenuItem("Connection Status", self._on_open_status),
            pystray.MenuItem("Device Information", self._on_open_device_info),
            pystray.MenuItem("Open Nova AI", self._on_open_nova_ai),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Emergency Stop", self._on_emergency_stop),
            pystray.MenuItem("Disconnect", self._on_disconnect),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem(
                "Start Automatically with Windows",
                self._on_toggle_startup,
                checked=lambda _item: is_startup_enabled(),
                enabled=is_windows_os(),
            ),
            pystray.MenuItem("View Logs", self._on_view_logs),
            pystray.MenuItem("Exit", self._on_exit),
        )

        self.icon = pystray.Icon(
            "nova_ai_companion",
            _create_tray_icon_image(self.ws.status),
            f"{APP_NAME} — {self.config.device_name}",
            menu,
        )

        # Start auto-detection & connection automatically when the tray app opens
        self.ws.start()
        self.icon.run()


def run_tray_app(
    config: CompanionConfig,
    pairing: PairingClient,
    system: SystemController,
    ws_client: CompanionWebSocketClient,
) -> None:
    app = TrayApplication(config, pairing, system, ws_client)
    app.run()
