"""Windows 11 System Tray UI displaying the authoritative pairing code and device controls."""

from __future__ import annotations

import os
import subprocess
import threading
import webbrowser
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


def _copy_to_clipboard(text: str) -> bool:
    if not text:
        return False
    try:
        import pyperclip

        pyperclip.copy(text)
        return True
    except Exception:
        pass
    try:
        import tkinter as tk

        r = tk.Tk()
        r.withdraw()
        r.clipboard_clear()
        r.clipboard_append(text)
        r.update()
        r.destroy()
        return True
    except Exception:
        return False


def _create_tray_icon_image(status: str) -> Any:
    from PIL import Image, ImageDraw

    palette = {
        "Connected": (16, 185, 129),
        "Connecting": (245, 158, 11),
        "Waiting for pairing": (59, 130, 246),
        "Authentication required": (245, 158, 11),
        "Execution failed": (239, 68, 68),
        "Disconnected": (100, 116, 139),
    }
    accent = palette.get(status, (100, 116, 139))

    img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle((4, 4, 60, 60), radius=14, fill=(15, 23, 42, 255), outline=accent, width=4)
    draw.polygon(
        [(19, 46), (19, 18), (26, 18), (38, 36), (38, 18), (45, 18), (45, 46), (38, 46), (26, 28), (26, 46)],
        fill=(248, 250, 252, 255),
    )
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
    """Manages the Windows system tray icon with authoritative pairing code display."""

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

        self.ws.on_status = self._on_status_changed
        self.ws.on_pairing_code = self._on_pairing_code_changed
        self.system.on_confirm_sensitive = self._confirm_sensitive_action

    def _on_status_changed(self, status: str, _error: str | None) -> None:
        self._refresh_tray(status)

    def _on_pairing_code_changed(self, _code: str | None, _expires_at: str | None) -> None:
        self._refresh_tray(self.ws.status)

    def _refresh_tray(self, status: str) -> None:
        if self.icon is None:
            return
        try:
            self.icon.icon = _create_tray_icon_image(status)
            code_part = f" | Code: {self.pairing.pairing_code}" if self.pairing.pairing_code else ""
            self.icon.title = f"{APP_NAME} — {status}{code_part}"
            self.icon.update_menu()
        except Exception:
            pass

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
                from tkinter import messagebox

                _enable_windows_dpi_awareness()
                root = tk.Tk()
                root.title(f"{APP_NAME} — {'Device Information' if focus_tab == 'device' else 'Pairing & Status'}")
                root.configure(bg="#0f172a")
                root.geometry("480x560")
                root.resizable(False, False)

                container = tk.Frame(root, bg="#0f172a", padx=20, pady=18)
                container.pack(fill="both", expand=True)

                tk.Label(container, text=APP_NAME, fg="#f8fafc", bg="#0f172a", font=("Segoe UI", 14, "bold")).pack(anchor="w")
                status_lbl = tk.Label(container, text="", fg="#38bdf8", bg="#0f172a", font=("Segoe UI", 11, "bold"))
                status_lbl.pack(anchor="w", pady=(2, 10))

                # Authoritative Pairing Code box (visible when unpaired)
                pair_box = tk.LabelFrame(
                    container,
                    text="Windows Companion Pairing Code",
                    fg="#94a3b8",
                    bg="#0f172a",
                    font=("Segoe UI", 9, "bold"),
                    padx=12,
                    pady=10,
                )
                pair_code_lbl = tk.Label(
                    pair_box,
                    text="",
                    fg="#38bdf8",
                    bg="#0f172a",
                    font=("Consolas", 20, "bold"),
                )
                pair_code_lbl.pack()
                pair_hint_lbl = tk.Label(
                    pair_box,
                    text=f"Enter this code in NOVA AI and click Connect PC.\nBackend: {self.config.relay_url}",
                    fg="#94a3b8",
                    bg="#0f172a",
                    font=("Segoe UI", 8),
                    justify="center",
                    wraplength=420,
                )
                pair_hint_lbl.pack(pady=(2, 8))

                pair_btn_row = tk.Frame(pair_box, bg="#0f172a")
                pair_btn_row.pack(fill="x")

                def _copy_code() -> None:
                    code = self.pairing.pairing_code or ""
                    if code and _copy_to_clipboard(code):
                        copy_btn.config(text="Copied!")
                        root.after(1500, lambda: copy_btn.config(text="Copy Code") if root.winfo_exists() else None)

                def _regen_code() -> None:
                    ok, msg = self.ws.generate_new_pairing_code()
                    if not ok:
                        messagebox.showerror("Pairing Error", msg, parent=root)

                copy_btn = tk.Button(pair_btn_row, text="Copy Code", command=_copy_code, bg="#0284c7", fg="white", relief="flat", pady=5)
                copy_btn.pack(side="left", expand=True, fill="x", padx=(0, 4))
                tk.Button(pair_btn_row, text="New Code", command=_regen_code, bg="#334155", fg="white", relief="flat", pady=5).pack(side="left", expand=True, fill="x", padx=(4, 0))
                pair_box.pack(fill="x", pady=(0, 10))

                info_box = tk.Frame(container, bg="#1e293b", padx=14, pady=10)
                info_box.pack(fill="x", pady=(0, 8))
                info_text = tk.Label(info_box, text="", fg="#e2e8f0", bg="#1e293b", font=("Segoe UI", 9), justify="left", anchor="w")
                info_text.pack(fill="x")

                err_lbl = tk.Label(container, text="", fg="#f87171", bg="#0f172a", font=("Segoe UI", 9), wraplength=430, justify="left")
                err_lbl.pack(anchor="w", pady=(0, 8))

                mouse_var = tk.BooleanVar(value=self.config.allow_mouse)
                kbd_var = tk.BooleanVar(value=self.config.allow_keyboard)
                br_var = tk.BooleanVar(value=self.config.allow_browser_automation)
                sc_var = tk.BooleanVar(value=self.config.allow_screen_capture)
                file_var = tk.BooleanVar(value=self.config.allow_file_access)

                def _save_perms() -> None:
                    self.system.update_permissions(
                        {
                            "allowMouse": mouse_var.get(),
                            "allowKeyboard": kbd_var.get(),
                            "allowMouseKeyboard": mouse_var.get() or kbd_var.get(),
                            "allowBrowserAutomation": br_var.get(),
                            "allowScreenCapture": sc_var.get(),
                            "allowFileAccess": file_var.get(),
                        }
                    )

                perm_frame = tk.LabelFrame(container, text="Permissions", fg="#94a3b8", bg="#0f172a", font=("Segoe UI", 9, "bold"), padx=10, pady=6)
                perm_frame.pack(fill="x", pady=(0, 10))
                for text, var in (
                    ("Allow Mouse Control", mouse_var),
                    ("Allow Keyboard Control", kbd_var),
                    ("Allow Browser Automation (Playwright)", br_var),
                    ("Allow Screen Observation / Screenshots (Privacy)", sc_var),
                    ("Allow File Access (Desktop / Documents / Downloads)", file_var),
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

                    if self.ws.is_connected or self.pairing.is_paired:
                        pair_box.pack_forget()
                    else:
                        if not pair_box.winfo_ismapped():
                            pair_box.pack(fill="x", pady=(0, 10), before=info_box)
                        snap = self.pairing.get_pairing_snapshot()
                        code = snap.get("pairingCode")
                        secs = int(snap.get("secondsLeft") or 0)
                        pair_code_lbl.config(text=str(code) if code else "Generating...")
                        if code and secs > 0:
                            pair_hint_lbl.config(text=f"Enter this code in NOVA AI and click Connect PC (valid {secs // 60}:{secs % 60:02d}).")
                        else:
                            pair_hint_lbl.config(text="Requesting pairing code from backend...")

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
                    root.after(1000, _refresh_view)

                _refresh_view()

                row = tk.Frame(container, bg="#0f172a")
                row.pack(fill="x", pady=(4, 0))
                tk.Button(row, text="Reconnect", command=self.ws.reconnect, bg="#10b981", fg="#052e16", relief="flat", pady=6).pack(side="left", expand=True, fill="x", padx=(0, 4))
                tk.Button(row, text="Disconnect", command=self.ws.disconnect, bg="#475569", fg="white", relief="flat", pady=6).pack(side="left", expand=True, fill="x", padx=4)
                tk.Button(
                    row,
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

    def _on_copy_pairing_code(self, _icon: Any, _item: Any) -> None:
        if self.pairing.pairing_code:
            _copy_to_clipboard(self.pairing.pairing_code)
        else:
            self.ws.generate_new_pairing_code()

    def _on_new_pairing_code(self, _icon: Any, _item: Any) -> None:
        self.ws.generate_new_pairing_code()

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

        def _pairing_code_label(_item: Any) -> str:
            if self.pairing.is_paired:
                return f"Paired: {self.config.device_name}"
            return f"Pairing Code: {self.pairing.pairing_code or 'Generating...'}"

        menu = pystray.Menu(
            pystray.MenuItem(_status_label, None, enabled=False),
            pystray.MenuItem(_pairing_code_label, self._on_copy_pairing_code, enabled=lambda _i: bool(self.pairing.pairing_code)),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Start Companion", self._on_start_companion),
            pystray.MenuItem("Copy Pairing Code", self._on_copy_pairing_code, visible=lambda _i: not self.pairing.is_paired),
            pystray.MenuItem("Generate New Pairing Code", self._on_new_pairing_code, visible=lambda _i: not self.pairing.is_paired),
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
