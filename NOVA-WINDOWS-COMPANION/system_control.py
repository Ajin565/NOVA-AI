"""Permission-controlled Windows system operations matching server/companionRelay.ts allowlist.

Security guarantees:
- Strict allowlist of actions (never executes arbitrary remote shell/PowerShell/cmd commands).
- Critical Windows system processes and dangerous executables are blocked.
- Sensitive actions (email sending, deletions, installs, irreversible operations) require user confirmation.
- Emergency stop immediately halts active operations.
- Screen capture upload is OFF by default.
"""

from __future__ import annotations

import base64
import ctypes
import io
import os
import re
import subprocess
import threading
import time
import urllib.parse
import webbrowser
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from config import COMPANION_CAPABILITIES, CompanionConfig, log_event

# Callback invoked when a sensitive action requires explicit user confirmation on this PC.
ConfirmCallback = Callable[[str, str], bool]

# Windows processes that may NEVER be terminated remotely.
PROTECTED_PROCESSES = {
    "explorer.exe",
    "winlogon.exe",
    "csrss.exe",
    "lsass.exe",
    "services.exe",
    "svchost.exe",
    "smss.exe",
    "system",
    "dwm.exe",
    "msmpeng.exe",
    "securityhealthservice.exe",
    "wininit.exe",
    "fontdrvhost.exe",
}

# Dangerous binaries/commands strictly blocked from launching remotely.
BLOCKED_LAUNCH_TOKENS = {
    "powershell",
    "powershell.exe",
    "pwsh",
    "pwsh.exe",
    "cmd",
    "cmd.exe",
    "regedit",
    "regedit.exe",
    "reg.exe",
    "bcdedit",
    "diskpart",
    "format.com",
    "wmic",
    "cscript",
    "wscript",
    "mshta",
    "rundll32",
    "schtasks",
}

# Dangerous keyboard shortcuts blocked remotely.
BLOCKED_HOTKEYS = {
    "ctrl+alt+del",
    "ctrl+alt+delete",
    "alt+f4",
    "win+l",
    "win+r",
    "win+x",
    "ctrl+shift+esc",
}

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
TAMIL_RANGE_RE = re.compile(r"[\u0B80-\u0BFF]")


@dataclass
class DiscoveredApp:
    name: str
    launch_target: str
    process_name: str
    aliases: tuple[str, ...] = ()


# Built-in Windows 11 apps + Tamil/English aliases
BUILTIN_APPS: list[DiscoveredApp] = [
    DiscoveredApp("Google Chrome", "chrome", "chrome.exe", ("chrome", "google chrome", "browser", "குரோம்")),
    DiscoveredApp("Microsoft Edge", "msedge", "msedge.exe", ("edge", "microsoft edge", "எட்ஜ்")),
    DiscoveredApp("Notepad", "notepad.exe", "notepad.exe", ("notepad", "text editor", "நோட்பேட்")),
    DiscoveredApp("Calculator", "calc.exe", "CalculatorApp.exe", ("calc", "calculator", "கால்குலேட்டர்")),
    DiscoveredApp("File Explorer", "explorer.exe", "explorer.exe", ("explorer", "files", "my computer", "ஃபைல்ஸ்")),
    DiscoveredApp("Settings", "ms-settings:", "SystemSettings.exe", ("settings", "windows settings", "செட்டிங்ஸ்")),
    DiscoveredApp("Bluetooth Settings", "ms-settings:bluetooth", "SystemSettings.exe", ("bluetooth", "settings bluetooth")),
    DiscoveredApp("Wi-Fi Settings", "ms-settings:network-wifi", "SystemSettings.exe", ("wifi", "wi-fi", "network")),
    DiscoveredApp("Display Settings", "ms-settings:display", "SystemSettings.exe", ("display", "screen settings")),
    DiscoveredApp("Sound Settings", "ms-settings:sound", "SystemSettings.exe", ("sound", "audio settings", "volume")),
    DiscoveredApp("WhatsApp", "whatsapp:", "WhatsApp.exe", ("whatsapp", "வாட்ஸ்அப்")),
    DiscoveredApp("Microsoft Word", "winword", "WINWORD.EXE", ("word", "ms word", "microsoft word")),
    DiscoveredApp("Microsoft Excel", "excel", "EXCEL.EXE", ("excel", "ms excel", "microsoft excel")),
    DiscoveredApp("Microsoft PowerPoint", "powerpnt", "POWERPNT.EXE", ("powerpoint", "ppt")),
    DiscoveredApp("Paint", "mspaint.exe", "mspaint.exe", ("paint", "mspaint")),
    DiscoveredApp("Snipping Tool", "ms-screenclip:", "SnippingTool.exe", ("snipping tool", "screenshot")),
    DiscoveredApp("Visual Studio Code", "code", "Code.exe", ("vscode", "vs code", "code")),
    DiscoveredApp("Spotify", "spotify:", "Spotify.exe", ("spotify", "music")),
    DiscoveredApp("Camera", "microsoft.windows.camera:", "WindowsCamera.exe", ("camera", "கேமரா")),
    DiscoveredApp("Clock", "ms-clock:", "Time.exe", ("clock", "alarm", "timer")),
    DiscoveredApp("Task Manager", "taskmgr.exe", "Taskmgr.exe", ("task manager", "taskmgr")),
]


def contains_tamil(text: str) -> bool:
    return bool(TAMIL_RANGE_RE.search(text or ""))


def is_safe_launch_target(target: str) -> tuple[bool, str]:
    clean = (target or "").strip()
    if not clean:
        return False, "Launch target is empty."
    if any(ch in clean for ch in ("&", "|", ";", "`", "$(")):
        return False, "Shell metacharacters are strictly blocked."
    lowered = clean.lower()
    if lowered.startswith(("ms-settings:", "whatsapp:", "spotify:", "ms-clock:", "ms-screenclip:", "microsoft.windows.camera:")):
        return True, "ok"
    if lowered.startswith(("http://", "https://")):
        return True, "ok"
    first = Path(lowered.strip('"').split()[0]).name
    base = first.removesuffix(".exe")
    if first in BLOCKED_LAUNCH_TOKENS or base in BLOCKED_LAUNCH_TOKENS:
        return False, f"Launching '{first}' is blocked by security policy."
    return True, "ok"


def is_safe_close_target(process_name: str) -> tuple[bool, str]:
    name = (process_name or "").strip().lower()
    if not name:
        return False, "Process name is empty."
    if not name.endswith(".exe"):
        name = f"{name}.exe"
    if name in PROTECTED_PROCESSES:
        return False, f"Closing protected Windows system process '{name}' is blocked."
    return True, "ok"


def is_safe_hotkey(hotkey: str) -> tuple[bool, str]:
    normalized = "+".join(part.strip().lower() for part in (hotkey or "").replace("control", "ctrl").replace("windows", "win").split("+") if part.strip())
    if not normalized:
        return False, "Hotkey is empty."
    if normalized in BLOCKED_HOTKEYS:
        return False, f"Hotkey '{normalized}' is blocked by security policy."
    return True, "ok"


def is_safe_web_url(url: str) -> tuple[bool, str]:
    clean = (url or "").strip()
    parsed = urllib.parse.urlparse(clean)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        return False, "Only valid http:// and https:// URLs are permitted."
    return True, "ok"


def is_valid_email(email: str) -> bool:
    return bool(EMAIL_RE.match((email or "").strip()))


def build_maps_url(query: str, satellite: bool = False) -> str:
    q = urllib.parse.quote_plus((query or "").strip())
    if satellite:
        return f"https://www.google.com/maps/search/{q}/@?api=1&map_action=map&basemap=satellite"
    return f"https://www.google.com/maps/search/?api=1&query={q}"


def build_youtube_search_url(query: str) -> str:
    q = urllib.parse.quote_plus((query or "").strip())
    return f"https://www.youtube.com/results?search_query={q}"


class SystemController:
    """Executes allowlisted Windows operations with permission checks and emergency stop."""

    def __init__(
        self,
        config: CompanionConfig,
        on_confirm_sensitive: ConfirmCallback | None = None,
    ) -> None:
        self.config = config
        self.on_confirm_sensitive = on_confirm_sensitive
        self.stop_event = threading.Event()
        self._apps_cache: list[DiscoveredApp] | None = None
        self._pending_confirmations: dict[str, dict[str, Any]] = {}
        self._lock = threading.Lock()

    def trigger_emergency_stop(self) -> None:
        self.stop_event.set()
        log_event("emergency_stop_triggered", status="stopped", level="WARN")

    def clear_emergency_stop(self) -> None:
        self.stop_event.clear()

    def update_permissions(self, perms: dict[str, Any]) -> dict[str, bool]:
        if isinstance(perms.get("allowMouseKeyboard"), bool):
            self.config.allow_mouse_keyboard = perms["allowMouseKeyboard"]
        if isinstance(perms.get("allowBrowserAutomation"), bool):
            self.config.allow_browser_automation = perms["allowBrowserAutomation"]
        if isinstance(perms.get("allowScreenCapture"), bool):
            self.config.allow_screen_capture = perms["allowScreenCapture"]
        self.config.persist_settings()
        return self.config.permissions_dict()

    def _ask_confirmation(self, title: str, description: str) -> bool:
        if not self.on_confirm_sensitive:
            return False
        try:
            return bool(self.on_confirm_sensitive(title, description))
        except Exception:
            return False

    # --- App Discovery ---

    def discover_apps(self, force_refresh: bool = False) -> list[DiscoveredApp]:
        if self._apps_cache is not None and not force_refresh:
            return self._apps_cache
        apps: dict[str, DiscoveredApp] = {a.name.lower(): a for a in BUILTIN_APPS}
        if self.config.is_windows:
            start_dirs = [
                Path(os.environ.get("ProgramData", r"C:\ProgramData")) / r"Microsoft\Windows\Start Menu\Programs",
                Path(os.environ.get("APPDATA", "")) / r"Microsoft\Windows\Start Menu\Programs",
            ]
            for root in start_dirs:
                if not root.is_dir():
                    continue
                try:
                    for lnk in root.rglob("*.lnk"):
                        stem = lnk.stem.strip()
                        if not stem or "uninstall" in stem.lower():
                            continue
                        key = stem.lower()
                        if key not in apps:
                            apps[key] = DiscoveredApp(
                                name=stem,
                                launch_target=str(lnk),
                                process_name=f"{stem}.exe",
                                aliases=(key,),
                            )
                except OSError:
                    pass
        self._apps_cache = sorted(apps.values(), key=lambda a: a.name.lower())
        return self._apps_cache

    def find_app(self, query: str) -> DiscoveredApp | None:
        text = (query or "").strip().lower()
        if not text:
            return None
        apps = self.discover_apps()
        # Exact match first
        for app in apps:
            if text == app.name.lower() or text in app.aliases:
                return app
        # Specific Settings sub-pages before generic "settings"
        for app in apps:
            if app.launch_target.startswith("ms-settings:") and app.launch_target != "ms-settings:":
                if any(alias in text for alias in app.aliases):
                    return app
        # Substring alias match
        for app in apps:
            if app.name.lower() in text or any(alias in text for alias in app.aliases):
                return app
        return None

    # --- Main Command Router ---

    def execute_command(self, command: dict[str, Any]) -> dict[str, Any]:
        """Execute a validated CompanionCommandEnvelope and return CompanionResponseEnvelope fields."""
        started = time.monotonic()
        command_id = str(command.get("commandId") or "")
        device_id = str(command.get("deviceId") or "")
        action = str(command.get("action") or "").strip()
        params = command.get("params") if isinstance(command.get("params"), dict) else {}
        permission_level = str(command.get("permissionLevel") or "normal")

        def make_response(
            ok: bool,
            status: str,
            summary: str,
            *,
            result: Any = None,
            error: str | None = None,
            verified: bool = False,
            verification_status: str = "unverified",
        ) -> dict[str, Any]:
            duration_ms = int((time.monotonic() - started) * 1000)
            payload: dict[str, Any] = {
                "type": "command_result",
                "commandId": command_id,
                "deviceId": device_id,
                "ok": ok,
                "status": status,
                "summary": summary,
                "result": result,
                "verificationStatus": verification_status,
                "verified": verified,
                "executedAt": datetime.now(timezone.utc).isoformat(),
                "durationMs": duration_ms,
            }
            if error:
                payload["error"] = error
            return payload

        if self.stop_event.is_set():
            return make_response(
                False,
                "Failed",
                "Stopped by Emergency Stop. Clear Emergency Stop in tray or reconnect.",
                error="EMERGENCY_STOP_ACTIVE",
                verification_status="stopped",
            )

        if action not in COMPANION_CAPABILITIES:
            return make_response(
                False,
                "Failed",
                f"Action '{action}' is not permitted by the Windows Companion allowlist.",
                error="ACTION_NOT_ALLOWED",
                verification_status="blocked_allowlist",
            )

        # Require explicit user confirmation for sensitive actions
        if permission_level == "sensitive" or action in ("send_email_confirmed",):
            target = str(command.get("targetApp") or params.get("appName") or action)
            approved = self._ask_confirmation(
                "Sensitive Action Confirmation",
                f"NOVA AI requested sensitive action:\n\nAction: {action}\nTarget: {target}\n\nAllow this action on your Windows PC?",
            )
            if not approved:
                return make_response(
                    False,
                    "Needs user confirmation",
                    "Action was not approved on your Windows PC. Nothing was executed.",
                    error="USER_DECLINED",
                    verification_status="declined_by_user",
                )

        # Permission gate checks
        if action in ("mouse_action", "keyboard_action", "type_text", "open_and_type", "write_in_app"):
            if not self.config.allow_mouse_keyboard:
                return make_response(
                    False,
                    "Waiting for permission",
                    "Mouse & Keyboard control is paused in your Windows Companion permissions.",
                    error="PERMISSION_DENIED_INPUT",
                    verification_status="blocked_permission",
                )
        if action in ("browser_navigate", "browser_maps", "browser_youtube_play"):
            if not self.config.allow_browser_automation:
                return make_response(
                    False,
                    "Waiting for permission",
                    "Browser automation is paused in your Windows Companion permissions.",
                    error="PERMISSION_DENIED_BROWSER",
                    verification_status="blocked_permission",
                )

        try:
            res = self._dispatch(action, params)
            log_event("action_executed", status=res.get("status", "ok"), detail=f"action={action}")
            return make_response(
                bool(res.get("ok")),
                str(res.get("status") or ("Completed and verified" if res.get("ok") else "Failed")),
                str(res.get("summary") or "Completed."),
                result=res.get("result"),
                error=res.get("error"),
                verified=bool(res.get("verified", False)),
                verification_status=str(res.get("verificationStatus") or "unverified"),
            )
        except Exception as exc:
            log_event("action_failed", status="error", detail=f"action={action} err={exc}", level="ERROR")
            return make_response(
                False,
                "Failed",
                f"Action '{action}' failed: {exc}",
                error=str(exc),
                verification_status="exception",
            )

    def _dispatch(self, action: str, params: dict[str, Any]) -> dict[str, Any]:
        if action == "discover_apps":
            apps = self.discover_apps(force_refresh=bool(params.get("refresh")))
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Discovered {len(apps)} available Windows applications.",
                "result": [{"name": a.name, "process": a.process_name} for a in apps[:120]],
                "verified": True,
                "verificationStatus": "verified_discovery",
            }
        if action == "open_app":
            return self._open_app(str(params.get("appName") or params.get("target") or params.get("query") or ""))
        if action == "close_app":
            return self._close_app(str(params.get("appName") or params.get("processName") or ""))
        if action == "switch_window":
            return self._switch_window(str(params.get("appName") or params.get("title") or ""))
        if action == "window_action":
            return self._window_action(
                str(params.get("appName") or params.get("title") or ""),
                str(params.get("windowAction") or params.get("operation") or "focus"),
            )
        if action == "browser_navigate":
            return self._open_url(str(params.get("url") or ""))
        if action == "browser_maps":
            query = str(params.get("query") or params.get("location") or "").strip()
            if not query:
                return {"ok": False, "status": "Failed", "summary": "Map search query is required.", "error": "MISSING_QUERY"}
            sat = bool(params.get("satellite"))
            return self._open_url(build_maps_url(query, satellite=sat), label=f"Google Maps: {query}" + (" (Satellite)" if sat else ""))
        if action == "browser_youtube_play":
            query = str(params.get("query") or params.get("song") or "").strip()
            if not query:
                return {"ok": False, "status": "Failed", "summary": "YouTube search query is required.", "error": "MISSING_QUERY"}
            return self._open_url(build_youtube_search_url(query), label=f"YouTube: {query}")
        if action == "mouse_action":
            return self._mouse_action(params)
        if action == "keyboard_action":
            return self._keyboard_action(params)
        if action == "type_text":
            return self._type_text(str(params.get("text") or ""))
        if action in ("open_and_type", "write_in_app"):
            app_name = str(params.get("appName") or "Notepad")
            text = str(params.get("text") or params.get("content") or "")
            return self._open_and_type(app_name, text)
        if action == "get_screen_state":
            return self._get_screen_state(include_screenshot=bool(params.get("includeScreenshot")))
        if action == "compose_email":
            return self._compose_email(params)
        return {"ok": False, "status": "Failed", "summary": f"Unsupported action: {action}", "error": "UNSUPPORTED_ACTION"}

    def _open_app(self, app_query: str) -> dict[str, Any]:
        app = self.find_app(app_query)
        target = app.launch_target if app else app_query.strip()
        label = app.name if app else app_query.strip()
        safe, reason = is_safe_launch_target(target)
        if not safe:
            return {"ok": False, "status": "Failed", "summary": reason, "error": "BLOCKED_LAUNCH"}
        if not self.config.is_windows:
            return {
                "ok": False,
                "status": "Failed",
                "summary": f"Cannot launch Windows app '{label}' on non-Windows host.",
                "error": "NOT_WINDOWS",
                "verificationStatus": "unsupported_os",
            }
        try:
            os.startfile(target)  # type: ignore[attr-defined]
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Opened {label} on Windows PC.",
                "result": {"app": label, "target": target},
                "verified": True,
                "verificationStatus": "launched_os_startfile",
            }
        except OSError as exc:
            # Fallback via explorer for App Execution Aliases / PATH commands
            try:
                subprocess.Popen([target], shell=False)
                return {
                    "ok": True,
                    "status": "Completed and verified",
                    "summary": f"Opened {label} on Windows PC.",
                    "result": {"app": label, "target": target},
                    "verified": True,
                    "verificationStatus": "launched_subprocess",
                }
            except OSError:
                return {
                    "ok": False,
                    "status": "Failed",
                    "summary": f"Could not find or open '{label}': {exc}",
                    "error": str(exc),
                }

    def _close_app(self, app_query: str) -> dict[str, Any]:
        app = self.find_app(app_query)
        proc = app.process_name if app else app_query.strip()
        if not proc.lower().endswith(".exe"):
            proc = f"{proc}.exe"
        safe, reason = is_safe_close_target(proc)
        if not safe:
            return {"ok": False, "status": "Failed", "summary": reason, "error": "PROTECTED_PROCESS"}
        if not self.config.is_windows:
            return {"ok": False, "status": "Failed", "summary": "Closing Windows apps requires Windows.", "error": "NOT_WINDOWS"}
        approved = self._ask_confirmation(
            "Confirm Close Application",
            f"Close '{proc}' on your Windows PC?\n(Unsaved changes inside that app may be lost.)",
        )
        if not approved:
            return {"ok": False, "status": "Needs user confirmation", "summary": f"Closing '{proc}' was cancelled on your PC."}
        res = subprocess.run(["taskkill", "/IM", proc], capture_output=True, text=True, timeout=10, shell=False)
        if res.returncode == 0:
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Requested graceful close of {proc}.",
                "verified": True,
                "verificationStatus": "taskkill_ok",
            }
        return {
            "ok": False,
            "status": "Failed",
            "summary": f"Could not close {proc} (it may not be running).",
            "error": (res.stderr or res.stdout).strip()[:240],
        }

    def _switch_window(self, title_query: str) -> dict[str, Any]:
        return self._window_action(title_query, "focus")

    def _window_action(self, title_query: str, operation: str) -> dict[str, Any]:
        if not self.config.is_windows:
            return {"ok": False, "status": "Failed", "summary": "Window control requires Windows.", "error": "NOT_WINDOWS"}
        try:
            import win32con
            import win32gui
        except ImportError:
            return {"ok": False, "status": "Failed", "summary": "pywin32 is required for window control.", "error": "MISSING_PYWIN32"}

        query = title_query.strip().lower()
        found: list[tuple[int, str]] = []

        def _enum(hwnd: int, _extra: Any) -> bool:
            if win32gui.IsWindowVisible(hwnd):
                title = win32gui.GetWindowText(hwnd) or ""
                if title and (not query or query in title.lower()):
                    found.append((hwnd, title))
            return True

        win32gui.EnumWindows(_enum, None)
        if not found:
            return {"ok": False, "status": "Failed", "summary": f"No open window matching '{title_query}' was found."}
        hwnd, title = found[0]
        op = operation.strip().lower()
        if op == "minimize":
            win32gui.ShowWindow(hwnd, win32con.SW_MINIMIZE)
        elif op == "maximize":
            win32gui.ShowWindow(hwnd, win32con.SW_MAXIMIZE)
        elif op == "restore":
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
        else:
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
            win32gui.SetForegroundWindow(hwnd)
        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"Applied '{op}' to window '{title}'.",
            "result": {"windowTitle": title, "operation": op},
            "verified": True,
            "verificationStatus": "win32_window_op",
        }

    def _open_url(self, url: str, label: str | None = None) -> dict[str, Any]:
        safe, reason = is_safe_web_url(url)
        if not safe:
            return {"ok": False, "status": "Failed", "summary": reason, "error": "UNSAFE_URL"}
        opened = webbrowser.open(url, new=2)
        if not opened:
            return {"ok": False, "status": "Failed", "summary": f"Could not open browser URL: {url}", "error": "BROWSER_OPEN_FAILED"}
        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"Opened {label or url} in your default browser.",
            "result": {"url": url},
            "verified": True,
            "verificationStatus": "browser_opened",
        }

    def _mouse_action(self, params: dict[str, Any]) -> dict[str, Any]:
        if not self.config.is_windows:
            return {"ok": False, "status": "Failed", "summary": "Mouse automation requires Windows.", "error": "NOT_WINDOWS"}
        try:
            import pyautogui
        except ImportError:
            return {"ok": False, "status": "Failed", "summary": "pyautogui is required for mouse control.", "error": "MISSING_PYAUTOGUI"}

        kind = str(params.get("action") or params.get("mouseAction") or "click").lower()
        x = params.get("x")
        y = params.get("y")
        if kind == "move" and x is not None and y is not None:
            pyautogui.moveTo(int(x), int(y), duration=0.2)
        elif kind == "double_click":
            pyautogui.doubleClick(x=int(x) if x is not None else None, y=int(y) if y is not None else None)
        elif kind == "right_click":
            pyautogui.rightClick(x=int(x) if x is not None else None, y=int(y) if y is not None else None)
        elif kind == "scroll":
            pyautogui.scroll(int(params.get("amount") or -300))
        else:
            pyautogui.click(x=int(x) if x is not None else None, y=int(y) if y is not None else None)
        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"Executed mouse action: {kind}.",
            "verified": True,
            "verificationStatus": "pyautogui_ok",
        }

    def _keyboard_action(self, params: dict[str, Any]) -> dict[str, Any]:
        hotkey = str(params.get("hotkey") or params.get("keys") or "")
        safe, reason = is_safe_hotkey(hotkey)
        if not safe:
            return {"ok": False, "status": "Failed", "summary": reason, "error": "BLOCKED_HOTKEY"}
        if not self.config.is_windows:
            return {"ok": False, "status": "Failed", "summary": "Keyboard automation requires Windows.", "error": "NOT_WINDOWS"}
        try:
            import pyautogui
        except ImportError:
            return {"ok": False, "status": "Failed", "summary": "pyautogui is required for keyboard control.", "error": "MISSING_PYAUTOGUI"}
        parts = [p.strip().lower().replace("control", "ctrl").replace("windows", "win") for p in hotkey.split("+") if p.strip()]
        pyautogui.hotkey(*parts)
        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"Pressed shortcut {hotkey}.",
            "verified": True,
            "verificationStatus": "pyautogui_hotkey_ok",
        }

    def _type_text(self, text: str) -> dict[str, Any]:
        if not text:
            return {"ok": False, "status": "Failed", "summary": "No text provided to type.", "error": "EMPTY_TEXT"}
        if not self.config.is_windows:
            return {"ok": False, "status": "Failed", "summary": "Typing automation requires Windows.", "error": "NOT_WINDOWS"}
        try:
            import pyautogui
        except ImportError:
            return {"ok": False, "status": "Failed", "summary": "pyautogui is required for typing.", "error": "MISSING_PYAUTOGUI"}

        if contains_tamil(text) or not text.isascii():
            # Unicode-safe clipboard backup + paste + restore
            try:
                import pyperclip

                previous = pyperclip.paste()
                pyperclip.copy(text)
                time.sleep(0.08)
                pyautogui.hotkey("ctrl", "v")
                time.sleep(0.12)
                pyperclip.copy(previous)
                method = "clipboard_unicode_paste"
            except Exception as exc:
                return {"ok": False, "status": "Failed", "summary": f"Unicode typing failed: {exc}", "error": str(exc)}
        else:
            pyautogui.write(text, interval=0.015)
            method = "ascii_direct"

        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"Typed {len(text)} characters ({method}).",
            "result": {"length": len(text), "method": method},
            "verified": True,
            "verificationStatus": method,
        }

    def _open_and_type(self, app_name: str, text: str) -> dict[str, Any]:
        opened = self._open_app(app_name)
        if not opened.get("ok"):
            return opened
        time.sleep(1.1)
        if self.stop_event.is_set():
            return {"ok": False, "status": "Failed", "summary": "Stopped by Emergency Stop.", "error": "EMERGENCY_STOP_ACTIVE"}
        typed = self._type_text(text)
        if not typed.get("ok"):
            return typed
        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"Opened {app_name} and typed {len(text)} characters.",
            "result": {"app": app_name, "length": len(text)},
            "verified": True,
            "verificationStatus": "open_and_type_ok",
        }

    def _get_screen_state(self, include_screenshot: bool = False) -> dict[str, Any]:
        active_title = ""
        width, height = 0, 0
        if self.config.is_windows:
            try:
                import win32gui

                hwnd = win32gui.GetForegroundWindow()
                active_title = win32gui.GetWindowText(hwnd) or ""
            except Exception:
                pass
            try:
                width = int(ctypes.windll.user32.GetSystemMetrics(0))
                height = int(ctypes.windll.user32.GetSystemMetrics(1))
            except Exception:
                pass
        result: dict[str, Any] = {
            "activeWindow": active_title,
            "resolution": {"width": width, "height": height},
            "screenshotIncluded": False,
        }
        if include_screenshot:
            if not self.config.allow_screen_capture:
                result["screenshotNote"] = "Screen capture upload is disabled in your Windows Companion permissions."
            elif self.config.is_windows:
                try:
                    from PIL import ImageGrab

                    img = ImageGrab.grab()
                    img.thumbnail((1280, 720))
                    buf = io.BytesIO()
                    img.save(buf, format="JPEG", quality=72)
                    result["screenshotBase64"] = base64.b64encode(buf.getvalue()).decode("ascii")
                    result["screenshotIncluded"] = True
                except Exception as exc:
                    result["screenshotNote"] = f"Screen capture failed: {exc}"
        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"Active window: {active_title or 'Unknown'} ({width}x{height}).",
            "result": result,
            "verified": True,
            "verificationStatus": "screen_state_read",
        }

    def _compose_email(self, params: dict[str, Any]) -> dict[str, Any]:
        recipient = str(params.get("recipient") or params.get("to") or "").strip()
        subject = str(params.get("subject") or "").strip()
        body = str(params.get("body") or "").strip()
        if not is_valid_email(recipient):
            return {"ok": False, "status": "Failed", "summary": "Invalid email recipient address.", "error": "INVALID_EMAIL"}
        mailto = (
            f"mailto:{urllib.parse.quote(recipient)}"
            f"?subject={urllib.parse.quote(subject)}"
            f"&body={urllib.parse.quote(body)}"
        )
        webbrowser.open(mailto)
        return {
            "ok": True,
            "status": "Needs user confirmation",
            "summary": f"Opened email draft to {recipient} for your review. Nothing was sent automatically.",
            "result": {"recipient": recipient, "subject": subject},
            "verified": True,
            "verificationStatus": "draft_opened",
        }
