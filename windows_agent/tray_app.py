"""Windows system-tray UI for the NOVA AI Desktop Companion (Auto-Pairing Flow)."""

from __future__ import annotations

import threading
import tkinter as tk
from tkinter import messagebox, scrolledtext
from typing import Any

from .config import AgentConfig, LOG_DIR
from .relay_client import NovaRelayClient
from .windows_startup import is_startup_enabled, set_startup_enabled


def _make_tray_icon(status: str) -> Any:
    from PIL import Image, ImageDraw  # type: ignore

    size = 64
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    color_map = {
        "Connected": (16, 185, 129, 255),
        "Execution busy": (56, 189, 248, 255),
        "Connecting": (251, 191, 36, 255),
        "Authentication required": (167, 139, 250, 255),
        "Execution failed": (244, 63, 94, 255),
        "Disconnected": (148, 163, 184, 255),
    }
    ring = color_map.get(status, (148, 163, 184, 255))
    draw.ellipse((4, 4, 60, 60), fill=(11, 11, 20, 255), outline=ring, width=5)
    draw.ellipse((20, 20, 44, 44), fill=ring)
    return img


def _show_approve_pairing_dialog(client: NovaRelayClient, pending: dict[str, Any]) -> None:
    """Display the auto-detected pairing request from NOVA AI web app for one-click PC approval."""

    def _worker() -> None:
        root = tk.Tk()
        root.title("NOVA AI — Approve Windows Pairing")
        root.geometry("430x250")
        root.attributes("-topmost", True)
        root.configure(bg="#0b0b14")

        code = str(pending.get("pairingCode") or "")
        owner = str(pending.get("ownerEmail") or "NOVA AI Owner")
        sid = str(pending.get("sessionId") or "")

        tk.Label(
            root,
            text="Pairing Request Detected",
            fg="#ffffff",
            bg="#0b0b14",
            font=("Segoe UI", 13, "bold"),
        ).pack(pady=(18, 4))

        tk.Label(
            root,
            text=f"Account: {owner}\nDevice: {client.config.device_name}\nVerify this code matches NOVA AI:",
            fg="#cbd5e1",
            bg="#0b0b14",
            font=("Segoe UI", 9),
        ).pack(pady=4)

        tk.Label(
            root,
            text=code,
            fg="#38bdf8",
            bg="#07070f",
            font=("Consolas", 18, "bold"),
            padx=18,
            pady=6,
        ).pack(pady=8)

        status_var = tk.StringVar(value="")
        tk.Label(root, textvariable=status_var, fg="#f87171", bg="#0b0b14", font=("Segoe UI", 9)).pack()

        btn_frame = tk.Frame(root, bg="#0b0b14")
        btn_frame.pack(pady=10)

        def on_approve() -> None:
            approve_btn.config(state="disabled", text="Connecting...")
            ok, msg = client.approve_pending_pairing(pending)
            if ok:
                root.destroy()
            else:
                status_var.set(msg)
                approve_btn.config(state="normal", text="Approve & Connect")

        def on_deny() -> None:
            client.dismiss_pending_pairing(sid)
            root.destroy()

        approve_btn = tk.Button(
            btn_frame,
            text="Approve & Connect",
            command=on_approve,
            bg="#10b981",
            fg="#000000",
            font=("Segoe UI", 9, "bold"),
            padx=14,
            pady=5,
            relief="flat",
        )
        approve_btn.pack(side="left", padx=6)

        tk.Button(
            btn_frame,
            text="Deny",
            command=on_deny,
            bg="#1e293b",
            fg="#ffffff",
            font=("Segoe UI", 9),
            padx=14,
            pady=5,
            relief="flat",
        ).pack(side="left", padx=6)

        root.mainloop()

    threading.Thread(target=_worker, daemon=True).start()


def _check_for_pairing_now(client: NovaRelayClient) -> None:
    def _worker() -> None:
        pending = client.fetch_pending_pairing()
        if pending:
            _show_approve_pairing_dialog(client, pending)
        else:
            messagebox.showinfo(
                "NOVA AI Pairing",
                "No pending pairing request found.\n\nClick CONNECT WINDOWS in the NOVA AI web app first, and this PC will detect it automatically.",
            )

    threading.Thread(target=_worker, daemon=True).start()


def _show_logs_dialog() -> None:
    def _worker() -> None:
        root = tk.Tk()
        root.title("NOVA AI Companion — Logs")
        root.geometry("680x420")
        root.configure(bg="#0b0b14")
        box = scrolledtext.ScrolledText(root, bg="#07070f", fg="#cbd5e1", font=("Consolas", 9))
        box.pack(fill="both", expand=True, padx=10, pady=10)
        log_file = LOG_DIR / "nova_windows.log"
        if log_file.exists():
            lines = log_file.read_text(encoding="utf-8", errors="replace").splitlines()[-200:]
            box.insert("end", "\n".join(lines))
        else:
            box.insert("end", "No log entries yet.")
        box.configure(state="disabled")
        root.mainloop()

    threading.Thread(target=_worker, daemon=True).start()


def run_tray_app(config: AgentConfig | None = None) -> None:
    import pystray  # type: ignore

    cfg = config or AgentConfig()
    client = NovaRelayClient(cfg)
    icon_holder: dict[str, Any] = {}

    def on_status(status: str, _err: str | None) -> None:
        icon = icon_holder.get("icon")
        if icon:
            icon.icon = _make_tray_icon(status)
            icon.title = f"NOVA AI Companion — {status}"
            try:
                icon.update_menu()
            except Exception:
                pass

    client.on_status = on_status
    client.on_pending_pairing = lambda pending: _show_approve_pairing_dialog(client, pending)

    def toggle_perm(key: str) -> None:
        cur = bool(client.engine.permissions.get(key))
        client.engine.update_permissions({key: not cur})
        on_status(client.status, client.last_error)

    def toggle_startup() -> None:
        ok, msg = set_startup_enabled(not is_startup_enabled())
        if not ok:
            threading.Thread(
                target=lambda: messagebox.showwarning("NOVA AI Startup", msg),
                daemon=True,
            ).start()
        on_status(client.status, client.last_error)

    def build_menu() -> Any:
        return pystray.Menu(
            pystray.MenuItem(lambda _: f"Status: {client.status}", None, enabled=False),
            pystray.MenuItem(
                lambda _: f"Account: {client.owner_email or 'Not paired'}",
                None,
                enabled=False,
            ),
            pystray.MenuItem(
                lambda _: f"Device: {client.config.device_name} ({client.device_id or 'Unpaired'})",
                None,
                enabled=False,
            ),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Check for Pairing Request", lambda _i, _m: _check_for_pairing_now(client)),
            pystray.MenuItem("Reconnect", lambda _i, _m: client.reconnect()),
            pystray.MenuItem("Stop Connection", lambda _i, _m: client.stop()),
            pystray.MenuItem("Emergency Stop Automation", lambda _i, _m: client.engine.trigger_emergency_stop()),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem(
                "Permissions",
                pystray.Menu(
                    pystray.MenuItem(
                        "Allow Mouse & Keyboard",
                        lambda _i, _m: toggle_perm("allowMouseKeyboard"),
                        checked=lambda _: bool(client.engine.permissions.get("allowMouseKeyboard")),
                    ),
                    pystray.MenuItem(
                        "Allow Browser Automation",
                        lambda _i, _m: toggle_perm("allowBrowserAutomation"),
                        checked=lambda _: bool(client.engine.permissions.get("allowBrowserAutomation")),
                    ),
                    pystray.MenuItem(
                        "Allow Screen Capture Upload",
                        lambda _i, _m: toggle_perm("allowScreenCapture"),
                        checked=lambda _: bool(client.engine.permissions.get("allowScreenCapture")),
                    ),
                ),
            ),
            pystray.MenuItem(
                "Start Automatically with Windows",
                lambda _i, _m: toggle_startup(),
                checked=lambda _: is_startup_enabled(),
            ),
            pystray.MenuItem("View Logs", lambda _i, _m: _show_logs_dialog()),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Disconnect & Unpair PC", lambda _i, _m: client.unpair()),
            pystray.MenuItem(
                "Exit",
                lambda icon, _m: (client.stop(), icon.stop()),
            ),
        )

    icon = pystray.Icon(
        "NovaAICompanion",
        _make_tray_icon(client.status),
        "NOVA AI Companion — Starting",
        menu=build_menu(),
    )
    icon_holder["icon"] = icon

    # Automatically starts polling for pending web pairing request (if unpaired) or connects WSS (if paired)
    client.start()
    icon.run()
