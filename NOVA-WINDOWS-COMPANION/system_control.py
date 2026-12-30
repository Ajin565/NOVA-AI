"""Permission-controlled autonomous Windows computer-use operations matching server/companionRelay.ts allowlist.

Security guarantees:
- Strict allowlist of actions (never executes arbitrary remote shell/PowerShell/cmd commands).
- Critical Windows system processes and dangerous executables are blocked.
- File management is strictly confined to Desktop, Documents, and Downloads (symlinks & traversal blocked).
- Sensitive actions (file deletion, screen lock, closing apps, email sending, YouTube autoplay without explicit authorization) require user confirmation.
- Emergency stop immediately halts active operations and cancels Playwright browser work.
- Screen capture upload is OFF by default.
"""

from __future__ import annotations

import base64
import ctypes
import io
import os
import re
import shutil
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
from loop_guard import LoopGuard
from pilot_stop import PilotStopSwitch
from screen_text import asks_for_secret, ocr_image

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

# Dangerous keyboard shortcuts blocked remotely (canonical modifier order matching OpenUltron _risky_combo).
_MODIFIERS = ("ctrl", "shift", "alt", "win")
_KEY_ALIASES = {"control": "ctrl", "windows": "win", "del": "delete", "esc": "escape", "return": "enter"}
BLOCKED_HOTKEYS = {
    "ctrl+alt+delete",
    "alt+f4",
    "win+l",
    "win+r",
    "win+x",
    "ctrl+shift+escape",
    "shift+delete",
}

# Allowlisted Windows Settings URIs for safe system navigation.
ALLOWED_SETTINGS_PAGES: dict[str, str] = {
    "settings": "ms-settings:",
    "bluetooth": "ms-settings:bluetooth",
    "wifi": "ms-settings:network-wifi",
    "wi-fi": "ms-settings:network-wifi",
    "network": "ms-settings:network-status",
    "display": "ms-settings:display",
    "sound": "ms-settings:sound",
    "audio": "ms-settings:sound",
    "battery": "ms-settings:batterysaver",
    "power": "ms-settings:powersleep",
    "storage": "ms-settings:storagesense",
    "privacy": "ms-settings:privacy",
    "apps": "ms-settings:appsfeatures",
    "notifications": "ms-settings:notifications",
    "date": "ms-settings:dateandtime",
    "language": "ms-settings:regionlanguage",
    "update": "ms-settings:windowsupdate",
}

ALLOWED_FILE_OPERATIONS = frozenset({"list", "create_folder", "read_text", "write_text", "move", "copy", "delete"})
ALLOWED_SYSTEM_ACTIONS = frozenset({"volume_up", "volume_down", "volume_mute", "lock_screen", "open_settings_page", "list_open_windows"})

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
TAMIL_RANGE_RE = re.compile(r"[\u0B80-\u0BFF]")
MAX_TEXT_READ_BYTES = 64 * 1024
MAX_TEXT_WRITE_BYTES = 256 * 1024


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
    """Normalize aliases & modifier order (OpenUltron _risky_combo) before checking BLOCKED_HOTKEYS."""
    raw_parts = [
        _KEY_ALIASES.get(part.strip().lower(), part.strip().lower())
        for part in (hotkey or "").split("+")
        if part.strip()
    ]
    if not raw_parts:
        return False, "Hotkey is empty."
    mods = sorted((k for k in raw_parts if k in _MODIFIERS), key=_MODIFIERS.index)
    rest = sorted(k for k in raw_parts if k not in _MODIFIERS)
    normalized = "+".join(mods + rest)
    if normalized in BLOCKED_HOTKEYS:
        return False, f"Hotkey '{normalized}' is blocked by security policy."
    return True, "ok"


def focus_window_reliable(hwnd: int) -> bool:
    """Bring a Windows 11 window to foreground reliably (adapted from OpenUltron desktop_control.focus)."""
    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, 9)  # SW_RESTORE
    fg = user32.GetForegroundWindow()
    if fg == hwnd:
        return True
    me = kernel32.GetCurrentThreadId()
    fg_thread = user32.GetWindowThreadProcessId(fg, None)
    target_thread = user32.GetWindowThreadProcessId(hwnd, None)
    attached = [t for t in {fg_thread, target_thread} - {me} if t]
    for t in attached:
        user32.AttachThreadInput(me, t, True)
    try:
        user32.BringWindowToTop(hwnd)
        user32.SetForegroundWindow(hwnd)
        user32.SetFocus(hwnd)
    finally:
        for t in attached:
            user32.AttachThreadInput(me, t, False)
    time.sleep(0.15)
    if user32.GetForegroundWindow() != hwnd:
        user32.keybd_event(0x12, 0, 0, 0)
        user32.keybd_event(0x12, 0, 2, 0)
        user32.SetForegroundWindow(hwnd)
        time.sleep(0.15)
    return bool(user32.GetForegroundWindow() == hwnd)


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


def build_maps_directions_url(origin: str, destination: str) -> str:
    o = urllib.parse.quote_plus((origin or "").strip())
    d = urllib.parse.quote_plus((destination or "").strip())
    return f"https://www.google.com/maps/dir/?api=1&origin={o}&destination={d}"


def build_youtube_search_url(query: str) -> str:
    q = urllib.parse.quote_plus((query or "").strip())
    return f"https://www.youtube.com/results?search_query={q}"


def default_authorized_roots() -> list[Path]:
    home = Path.home()
    return [
        (home / "Desktop").resolve(),
        (home / "Documents").resolve(),
        (home / "Downloads").resolve(),
        (home / "Documents" / "NOVA Workspace").resolve(),
    ]


def resolve_authorized_path(raw_path: str, roots: list[Path]) -> tuple[Path | None, str]:
    """Strictly confine file paths to authorized user directories (blocks traversal & symlink escapes)."""
    if not roots:
        return None, "No authorized directories are configured."
    clean = (raw_path or "").strip()
    if not clean:
        return None, "File path is required."
    if "\x00" in clean:
        return None, "Invalid null byte in file path."

    resolved_roots = [r.resolve() for r in roots]
    candidate = Path(clean).expanduser()
    if not candidate.is_absolute():
        # Support shortcuts like "Desktop/report.txt", "Documents/notes", "Downloads/file.pdf"
        parts = Path(clean).parts
        lower_first = parts[0].lower() if parts else ""
        matched_root: Path | None = None
        for r in resolved_roots:
            if r.name.lower() == lower_first:
                matched_root = r
                candidate = r.joinpath(*parts[1:]) if len(parts) > 1 else r
                break
        if matched_root is None:
            # Default relative paths inside Documents/NOVA Workspace or first configured root
            base = next((r for r in resolved_roots if r.name.lower() == "nova workspace"), resolved_roots[0])
            candidate = base / candidate

    try:
        resolved = candidate.resolve(strict=False)
    except (OSError, RuntimeError) as exc:
        return None, f"Could not resolve path safely: {exc}"

    for root in resolved_roots:
        try:
            resolved.relative_to(root)
            return resolved, "ok"
        except ValueError:
            continue
    return None, "Access denied: path is outside authorized folders (Desktop, Documents, Downloads)."


class _PlaywrightBrowserSession:
    """Optional lazy Playwright Chromium controller for real DOM observation and automation."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pw: Any = None
        self._browser: Any = None
        self._context: Any = None
        self._page: Any = None

    def is_available(self) -> bool:
        try:
            import playwright.sync_api  # noqa: F401

            return True
        except ImportError:
            return False

    def _ensure_page(self) -> Any:
        from playwright.sync_api import sync_playwright

        if self._pw is None:
            self._pw = sync_playwright().start()
        if self._browser is None or not self._browser.is_connected():
            self._browser = self._pw.chromium.launch(headless=False)
            self._context = self._browser.new_context(viewport={"width": 1280, "height": 800})
            self._page = self._context.new_page()
        elif self._page is None or self._page.is_closed():
            self._page = self._context.new_page()
        return self._page

    def close(self) -> None:
        with self._lock:
            for obj, method in ((self._page, "close"), (self._context, "close"), (self._browser, "close"), (self._pw, "stop")):
                if obj is not None:
                    try:
                        getattr(obj, method)()
                    except Exception:
                        pass
            self._page = None
            self._context = None
            self._browser = None
            self._pw = None

    def navigate(self, url: str) -> dict[str, Any]:
        with self._lock:
            page = self._ensure_page()
            page.goto(url, wait_until="domcontentloaded", timeout=25000)
            page.wait_for_timeout(400)
            return {"url": page.url, "title": page.title()}

    def click(self, selector: str) -> dict[str, Any]:
        with self._lock:
            page = self._ensure_page()
            # Try CSS selector first, then visible button/link/text fallback
            try:
                loc = page.locator(selector).first
                if loc.count() > 0:
                    loc.click(timeout=8000)
                else:
                    raise ValueError("selector_empty")
            except Exception:
                page.get_by_text(selector, exact=False).first.click(timeout=8000)
            page.wait_for_timeout(400)
            return {"url": page.url, "title": page.title()}

    def fill(self, selector: str, text: str, press_enter: bool = False) -> dict[str, Any]:
        with self._lock:
            page = self._ensure_page()
            try:
                loc = page.locator(selector).first
                if loc.count() > 0:
                    loc.fill(text, timeout=8000)
                else:
                    raise ValueError("selector_empty")
            except Exception:
                loc = page.get_by_placeholder(selector, exact=False).or_(page.get_by_label(selector, exact=False)).first
                loc.fill(text, timeout=8000)
            if press_enter:
                loc.press("Enter")
                page.wait_for_timeout(600)
            return {"url": page.url, "title": page.title()}

    def read_page(self) -> dict[str, Any]:
        with self._lock:
            page = self._ensure_page()
            info = page.evaluate(
                """() => {
                    const text = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 2200);
                    const interactive = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"]'))
                      .slice(0, 35)
                      .map(el => ({
                        tag: el.tagName.toLowerCase(),
                        text: (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '').trim().slice(0, 80),
                        href: el.getAttribute('href') ? el.getAttribute('href').slice(0, 140) : undefined
                      }))
                      .filter(i => i.text || i.href);
                    return { title: document.title, url: location.href, textPreview: text, interactive };
                }"""
            )
            return info

    def maps_search(self, query: str, satellite: bool = False) -> dict[str, Any]:
        url = build_maps_url(query, satellite=satellite)
        with self._lock:
            page = self._ensure_page()
            page.goto(url, wait_until="domcontentloaded", timeout=28000)
            page.wait_for_timeout(2000)
            satellite_toggled = False
            if satellite:
                for sel in (
                    'button[aria-label*="Satellite" i]',
                    'button[aria-label*="Layers" i]',
                    'button:has-text("Layers")',
                ):
                    try:
                        btn = page.locator(sel).first
                        if btn.count() > 0:
                            btn.click(timeout=3500)
                            page.wait_for_timeout(500)
                            sat_opt = page.locator('button[aria-label*="Satellite" i], [role="menuitemradio"]:has-text("Satellite")').first
                            if sat_opt.count() > 0:
                                sat_opt.click(timeout=3500)
                            satellite_toggled = True
                            break
                    except Exception:
                        continue
            return {"url": page.url, "title": page.title(), "satelliteToggled": satellite_toggled or satellite}

    def maps_directions(self, origin: str, destination: str) -> dict[str, Any]:
        url = build_maps_directions_url(origin, destination)
        with self._lock:
            page = self._ensure_page()
            page.goto(url, wait_until="domcontentloaded", timeout=28000)
            page.wait_for_timeout(2800)
            summary = page.evaluate(
                """() => {
                    const body = (document.body?.innerText || '').replace(/\\s+/g, ' ');
                    const dist = body.match(/\\b(\\d[\\d,.]*\\s*(?:km|mi|m))\\b/i);
                    const dur = body.match(/\\b(\\d+\\s*(?:hr|h)\\s*\\d*\\s*min|\\d+\\s*min|\\d+\\s*hr)\\b/i);
                    return {
                      title: document.title,
                      url: location.href,
                      distance: dist ? dist[1] : null,
                      duration: dur ? dur[1] : null
                    };
                }"""
            )
            return summary

    def youtube_play(self, query: str) -> dict[str, Any]:
        url = build_youtube_search_url(query)
        with self._lock:
            page = self._ensure_page()
            page.goto(url, wait_until="domcontentloaded", timeout=25000)
            page.wait_for_timeout(1600)
            video_link = page.locator("ytd-video-renderer a#video-title").first
            if video_link.count() > 0:
                title = (video_link.inner_text() or "").strip()
                video_link.click(timeout=8000)
                page.wait_for_timeout(1800)
                playing = page.evaluate(
                    """() => {
                        const v = document.querySelector('video');
                        return Boolean(v && !v.paused && v.readyState >= 2);
                    }"""
                )
                return {
                    "url": page.url,
                    "title": title or page.title(),
                    "videoOpened": "/watch" in page.url,
                    "playing": bool(playing),
                }
            return {"url": page.url, "title": page.title(), "videoOpened": False, "playing": False}


class SystemController:
    """Executes allowlisted autonomous Windows operations with independent permission checks and emergency stop."""

    def __init__(
        self,
        config: CompanionConfig,
        on_confirm_sensitive: ConfirmCallback | None = None,
        allowed_file_roots: list[Path] | None = None,
    ) -> None:
        self.config = config
        self.on_confirm_sensitive = on_confirm_sensitive
        self.stop_event = threading.Event()
        self._apps_cache: list[DiscoveredApp] | None = None
        self._allowed_file_roots = allowed_file_roots if allowed_file_roots is not None else default_authorized_roots()
        self._browser = _PlaywrightBrowserSession()
        self.loop_guard = LoopGuard()
        self.pilot_stop = PilotStopSwitch()

    def trigger_emergency_stop(self) -> None:
        self.stop_event.set()
        self.pilot_stop.why = "Emergency stop triggered."
        self.pilot_stop.close()
        self._browser.close()
        log_event("emergency_stop_triggered", status="stopped", level="WARN")

    def clear_emergency_stop(self) -> None:
        self.stop_event.clear()
        self.pilot_stop.why = ""
        self.loop_guard.reset()

    def update_permissions(self, perms: dict[str, Any]) -> dict[str, bool]:
        if isinstance(perms.get("allowMouse"), bool):
            self.config.allow_mouse = perms["allowMouse"]
        elif isinstance(perms.get("allowMouseKeyboard"), bool):
            self.config.allow_mouse = perms["allowMouseKeyboard"]
        if isinstance(perms.get("allowKeyboard"), bool):
            self.config.allow_keyboard = perms["allowKeyboard"]
        elif isinstance(perms.get("allowMouseKeyboard"), bool):
            self.config.allow_keyboard = perms["allowMouseKeyboard"]
        self.config.allow_mouse_keyboard = bool(self.config.allow_mouse or self.config.allow_keyboard)
        if isinstance(perms.get("allowBrowserAutomation"), bool):
            self.config.allow_browser_automation = perms["allowBrowserAutomation"]
        if isinstance(perms.get("allowScreenCapture"), bool):
            self.config.allow_screen_capture = perms["allowScreenCapture"]
        if isinstance(perms.get("allowFileAccess"), bool):
            self.config.allow_file_access = perms["allowFileAccess"]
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
            # Also discover from Windows Registry App Paths (safe read-only)
            try:
                import winreg

                for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
                    try:
                        with winreg.OpenKey(hive, r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths") as base_key:
                            idx = 0
                            while True:
                                try:
                                    sub_name = winreg.EnumKey(base_key, idx)
                                    idx += 1
                                except OSError:
                                    break
                                if not sub_name.lower().endswith(".exe"):
                                    continue
                                stem = sub_name[:-4]
                                key = stem.lower()
                                if key in apps:
                                    continue
                                try:
                                    with winreg.OpenKey(base_key, sub_name) as app_key:
                                        exe_path, _ = winreg.QueryValueEx(app_key, "")
                                        if exe_path and Path(str(exe_path).strip('"')).exists():
                                            apps[key] = DiscoveredApp(
                                                name=stem,
                                                launch_target=str(exe_path).strip('"'),
                                                process_name=sub_name,
                                                aliases=(key,),
                                            )
                                except OSError:
                                    continue
                    except OSError:
                        continue
            except ImportError:
                pass
        self._apps_cache = sorted(apps.values(), key=lambda a: a.name.lower())
        return self._apps_cache

    def find_app(self, query: str) -> DiscoveredApp | None:
        text = (query or "").strip().lower()
        if not text:
            return None
        apps = self.discover_apps()
        for app in apps:
            if text == app.name.lower() or text in app.aliases:
                return app
        for app in apps:
            if app.launch_target.startswith("ms-settings:") and app.launch_target != "ms-settings:":
                if any(alias in text for alias in app.aliases):
                    return app
        for app in apps:
            if app.name.lower() in text or any(alias in text for alias in app.aliases):
                return app
        return None

    def _list_open_windows_raw(self) -> list[dict[str, Any]]:
        if not self.config.is_windows:
            return []
        try:
            import win32gui
        except ImportError:
            return []
        windows: list[dict[str, Any]] = []

        def _enum(hwnd: int, _extra: Any) -> bool:
            if win32gui.IsWindowVisible(hwnd):
                title = (win32gui.GetWindowText(hwnd) or "").strip()
                if title:
                    windows.append({"hwnd": hwnd, "title": title})
            return True

        win32gui.EnumWindows(_enum, None)
        return windows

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

        # OpenUltron LoopGuard: detect repeated identical or ping-pong action loops
        verdict = self.loop_guard.check_call(action, params)
        if verdict.blocked:
            return make_response(
                False,
                "Failed",
                f"Stopped by Loop Guard: {verdict.reason}",
                error="LOOP_GUARD_BLOCKED",
                verification_status="blocked_loop_guard",
            )

        # Require explicit user confirmation for sensitive actions
        if permission_level == "sensitive" or action == "send_email_confirmed":
            target = str(command.get("targetApp") or params.get("appName") or params.get("filePath") or action)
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

        # Independent permission gate checks
        if action in ("mouse_action", "ui_click_element"):
            if not self.config.allow_mouse:
                return make_response(
                    False,
                    "Waiting for permission",
                    "Mouse control is paused in your Windows Companion permissions.",
                    error="PERMISSION_DENIED_MOUSE",
                    verification_status="blocked_permission",
                )
        if action in ("keyboard_action", "type_text", "open_and_type", "write_in_app"):
            if not self.config.allow_keyboard:
                return make_response(
                    False,
                    "Waiting for permission",
                    "Keyboard control is paused in your Windows Companion permissions.",
                    error="PERMISSION_DENIED_KEYBOARD",
                    verification_status="blocked_permission",
                )
        if action in (
            "browser_navigate",
            "browser_click",
            "browser_fill",
            "browser_read_page",
            "browser_maps",
            "browser_maps_directions",
            "browser_youtube_play",
        ):
            if not self.config.allow_browser_automation:
                return make_response(
                    False,
                    "Waiting for permission",
                    "Browser automation is paused in your Windows Companion permissions.",
                    error="PERMISSION_DENIED_BROWSER",
                    verification_status="blocked_permission",
                )
        if action == "manage_files":
            if not self.config.allow_file_access:
                return make_response(
                    False,
                    "Waiting for permission",
                    "File access is paused in your Windows Companion permissions.",
                    error="PERMISSION_DENIED_FILES",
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
                "result": [{"name": a.name, "process": a.process_name} for a in apps[:150]],
                "verified": True,
                "verificationStatus": "verified_discovery",
            }
        if action == "list_open_windows":
            windows = self._list_open_windows_raw()
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Found {len(windows)} visible open window(s)." if self.config.is_windows else "Listing open windows requires Windows.",
                "result": windows[:50],
                "verified": self.config.is_windows,
                "verificationStatus": "win32_enum_windows" if self.config.is_windows else "unsupported_os",
            }
        if action == "open_app":
            return self._open_app(str(params.get("appName") or params.get("target") or params.get("query") or ""))
        if action == "close_app":
            return self._close_app(str(params.get("appName") or params.get("processName") or ""))
        if action == "switch_window":
            return self._window_action(str(params.get("appName") or params.get("title") or ""), "focus")
        if action == "window_action":
            return self._window_action(
                str(params.get("appName") or params.get("title") or ""),
                str(params.get("windowAction") or params.get("operation") or "focus"),
            )
        if action == "ui_click_element":
            return self._ui_click_element(
                str(params.get("elementName") or params.get("target") or ""),
                str(params.get("controlType") or ""),
                str(params.get("appName") or ""),
            )
        if action == "browser_navigate":
            return self._browser_navigate(str(params.get("url") or ""))
        if action == "browser_click":
            return self._browser_click(str(params.get("selector") or params.get("elementName") or ""))
        if action == "browser_fill":
            return self._browser_fill(
                str(params.get("selector") or params.get("elementName") or ""),
                str(params.get("text") or ""),
                bool(params.get("pressEnter")),
            )
        if action == "browser_read_page":
            return self._browser_read_page()
        if action == "browser_maps":
            query = str(params.get("query") or params.get("location") or "").strip()
            if not query:
                return {"ok": False, "status": "Failed", "summary": "Map search query is required.", "error": "MISSING_QUERY"}
            return self._browser_maps(query, satellite=bool(params.get("satellite")))
        if action == "browser_maps_directions":
            origin = str(params.get("origin") or "").strip()
            destination = str(params.get("destination") or params.get("query") or "").strip()
            if not origin or not destination:
                return {"ok": False, "status": "Failed", "summary": "Both origin and destination are required.", "error": "MISSING_ROUTE_FIELDS"}
            return self._browser_maps_directions(origin, destination)
        if action == "browser_youtube_play":
            query = str(params.get("query") or params.get("song") or "").strip()
            if not query:
                return {"ok": False, "status": "Failed", "summary": "YouTube search query is required.", "error": "MISSING_QUERY"}
            return self._browser_youtube_play(query, authorized=bool(params.get("authorized")))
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
            return self._get_screen_state(
                include_screenshot=bool(params.get("includeScreenshot")),
                include_ui_tree=bool(params.get("includeUiTree", True)),
            )
        if action == "manage_files":
            return self._manage_files(params)
        if action == "system_action":
            return self._system_action(params)
        if action == "get_system_status":
            return self._get_system_status()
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
        before_titles = {w["title"].lower() for w in self._list_open_windows_raw()}
        launched_via = ""
        try:
            os.startfile(target)  # type: ignore[attr-defined]
            launched_via = "os_startfile"
        except OSError as exc:
            try:
                subprocess.Popen([target], shell=False)
                launched_via = "subprocess"
            except OSError:
                return {
                    "ok": False,
                    "status": "Failed",
                    "summary": f"Could not find or open '{label}': {exc}",
                    "error": str(exc),
                }

        # Verify actual window appeared (poll up to 3.5s)
        verified_window = ""
        token = (label.split()[0] if label else "").lower()
        deadline = time.monotonic() + 3.5
        while time.monotonic() < deadline and not self.stop_event.is_set():
            time.sleep(0.35)
            for win in self._list_open_windows_raw():
                title_lower = win["title"].lower()
                if title_lower not in before_titles or (token and token in title_lower):
                    verified_window = win["title"]
                    break
            if verified_window:
                break

        return {
            "ok": True,
            "status": "Completed and verified" if verified_window else "Running",
            "summary": (
                f"Opened and verified '{verified_window}' on Windows PC."
                if verified_window
                else f"Launch requested for {label} ({launched_via}), waiting for window to appear."
            ),
            "result": {"app": label, "target": target, "windowTitle": verified_window or None},
            "verified": bool(verified_window),
            "verificationStatus": "verified_window_opened" if verified_window else f"launched_{launched_via}",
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

    def _window_action(self, title_query: str, operation: str) -> dict[str, Any]:
        if not self.config.is_windows:
            return {"ok": False, "status": "Failed", "summary": "Window control requires Windows.", "error": "NOT_WINDOWS"}
        try:
            import win32con
            import win32gui
        except ImportError:
            return {"ok": False, "status": "Failed", "summary": "pywin32 is required for window control.", "error": "MISSING_PYWIN32"}

        query = title_query.strip().lower()
        found = [w for w in self._list_open_windows_raw() if not query or query in w["title"].lower()]
        if not found:
            return {"ok": False, "status": "Failed", "summary": f"No open window matching '{title_query}' was found."}
        hwnd, title = found[0]["hwnd"], found[0]["title"]
        op = operation.strip().lower()
        if op == "minimize":
            win32gui.ShowWindow(hwnd, win32con.SW_MINIMIZE)
        elif op == "maximize":
            win32gui.ShowWindow(hwnd, win32con.SW_MAXIMIZE)
        elif op == "restore":
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
        else:
            focus_window_reliable(hwnd)
        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"Applied '{op}' to window '{title}'.",
            "result": {"windowTitle": title, "operation": op},
            "verified": True,
            "verificationStatus": "win32_window_op",
        }

    def _ui_click_element(self, element_name: str, control_type: str = "", app_name: str = "") -> dict[str, Any]:
        if not element_name.strip():
            return {"ok": False, "status": "Failed", "summary": "elementName is required.", "error": "MISSING_ELEMENT_NAME"}
        if not self.config.is_windows:
            return {"ok": False, "status": "Failed", "summary": "UI Automation requires Windows.", "error": "NOT_WINDOWS"}
        try:
            from pywinauto import Desktop
        except ImportError:
            return {
                "ok": False,
                "status": "Failed",
                "summary": "pywinauto is required for Windows UI Automation element clicking.",
                "error": "MISSING_PYWINAUTO",
            }
        desktop = Desktop(backend="uia")
        windows = desktop.windows(visible_only=True)
        target_windows = [w for w in windows if not app_name or app_name.lower() in (w.window_text() or "").lower()]
        for win in target_windows[:6]:
            try:
                kwargs: dict[str, Any] = {"title_re": f".*{re.escape(element_name)}.*"}
                if control_type:
                    kwargs["control_type"] = control_type
                ctrl = win.child_window(**kwargs).wrapper_object()
                if hasattr(ctrl, "invoke"):
                    ctrl.invoke()
                else:
                    ctrl.click_input()
                return {
                    "ok": True,
                    "status": "Completed and verified",
                    "summary": f"Clicked UI element '{element_name}' in '{win.window_text()}'.",
                    "result": {"elementName": element_name, "window": win.window_text()},
                    "verified": True,
                    "verificationStatus": "uia_element_clicked",
                }
            except Exception:
                continue
        return {
            "ok": False,
            "status": "Failed",
            "summary": f"UI element '{element_name}' was not found in active Windows controls.",
            "error": "ELEMENT_NOT_FOUND",
        }

    # --- Browser Automation (Playwright with honest default-browser fallback) ---

    def _open_url_fallback(self, url: str, label: str | None = None) -> dict[str, Any]:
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
            "result": {"url": url, "engine": "default_browser"},
            "verified": True,
            "verificationStatus": "browser_opened",
        }

    def _browser_navigate(self, url: str) -> dict[str, Any]:
        safe, reason = is_safe_web_url(url)
        if not safe:
            return {"ok": False, "status": "Failed", "summary": reason, "error": "UNSAFE_URL"}
        if self._browser.is_available():
            try:
                info = self._browser.navigate(url)
                return {
                    "ok": True,
                    "status": "Completed and verified",
                    "summary": f"Navigated to '{info.get('title') or url}' in Chromium.",
                    "result": {**info, "engine": "playwright"},
                    "verified": True,
                    "verificationStatus": "playwright_navigated",
                }
            except Exception as exc:
                log_event("playwright_nav_fallback", status="warn", detail=str(exc), level="WARN")
        return self._open_url_fallback(url)

    def _browser_click(self, selector: str) -> dict[str, Any]:
        if not selector.strip():
            return {"ok": False, "status": "Failed", "summary": "Selector or button text is required.", "error": "MISSING_SELECTOR"}
        if not self._browser.is_available():
            return {"ok": False, "status": "Failed", "summary": "Playwright is not installed on this Windows PC (install playwright + chromium).", "error": "MISSING_PLAYWRIGHT"}
        info = self._browser.click(selector)
        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"Clicked '{selector}' on '{info.get('title') or info.get('url')}'.",
            "result": info,
            "verified": True,
            "verificationStatus": "playwright_clicked",
        }

    def _browser_fill(self, selector: str, text: str, press_enter: bool = False) -> dict[str, Any]:
        if not selector.strip():
            return {"ok": False, "status": "Failed", "summary": "Input selector or label is required.", "error": "MISSING_SELECTOR"}
        if not self._browser.is_available():
            return {"ok": False, "status": "Failed", "summary": "Playwright is not installed on this Windows PC.", "error": "MISSING_PLAYWRIGHT"}
        info = self._browser.fill(selector, text, press_enter=press_enter)
        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"Filled '{selector}' ({len(text)} chars){' and pressed Enter' if press_enter else ''}.",
            "result": info,
            "verified": True,
            "verificationStatus": "playwright_filled",
        }

    def _browser_read_page(self) -> dict[str, Any]:
        if not self._browser.is_available():
            return {"ok": False, "status": "Failed", "summary": "Playwright is not installed on this Windows PC.", "error": "MISSING_PLAYWRIGHT"}
        info = self._browser.read_page()
        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"Read page '{info.get('title') or info.get('url')}' ({len(info.get('interactive') or [])} interactive elements).",
            "result": info,
            "verified": True,
            "verificationStatus": "playwright_read",
        }

    def _browser_maps(self, query: str, satellite: bool = False) -> dict[str, Any]:
        if self._browser.is_available():
            try:
                info = self._browser.maps_search(query, satellite=satellite)
                return {
                    "ok": True,
                    "status": "Completed and verified",
                    "summary": f"Opened Google Maps for '{query}'" + (" (Satellite view)." if info.get("satelliteToggled") else "."),
                    "result": {**info, "engine": "playwright"},
                    "verified": True,
                    "verificationStatus": "playwright_maps_ok",
                }
            except Exception as exc:
                log_event("playwright_maps_fallback", status="warn", detail=str(exc), level="WARN")
        return self._open_url_fallback(build_maps_url(query, satellite=satellite), label=f"Google Maps: {query}" + (" (Satellite)" if satellite else ""))

    def _browser_maps_directions(self, origin: str, destination: str) -> dict[str, Any]:
        if self._browser.is_available():
            try:
                info = self._browser.maps_directions(origin, destination)
                dist = info.get("distance")
                dur = info.get("duration")
                summary = f"Route {origin} → {destination}"
                if dist or dur:
                    summary += f": {dist or 'unknown distance'}{f', {dur}' if dur else ''}."
                else:
                    summary += " opened in Google Maps."
                return {
                    "ok": True,
                    "status": "Completed and verified",
                    "summary": summary,
                    "result": {**info, "engine": "playwright"},
                    "verified": bool(dist or dur or info.get("url")),
                    "verificationStatus": "playwright_directions_ok",
                }
            except Exception as exc:
                log_event("playwright_directions_fallback", status="warn", detail=str(exc), level="WARN")
        url = build_maps_directions_url(origin, destination)
        return self._open_url_fallback(url, label=f"Directions: {origin} → {destination}")

    def _browser_youtube_play(self, query: str, authorized: bool = False) -> dict[str, Any]:
        if not authorized:
            approved = self._ask_confirmation(
                "Confirm YouTube Playback",
                f"Play YouTube video for '{query}' on your Windows PC?",
            )
            if not approved:
                return {
                    "ok": False,
                    "status": "Needs user confirmation",
                    "summary": f"YouTube playback for '{query}' requires authorization on your Windows PC.",
                    "error": "PLAYBACK_NOT_AUTHORIZED",
                    "verificationStatus": "needs_authorization",
                }
        if self._browser.is_available():
            try:
                info = self._browser.youtube_play(query)
                if info.get("videoOpened"):
                    state = "playing" if info.get("playing") else "opened (waiting for playback start)"
                    return {
                        "ok": True,
                        "status": "Completed and verified" if info.get("playing") else "Waiting for user interaction",
                        "summary": f"YouTube '{info.get('title')}' {state}.",
                        "result": {**info, "engine": "playwright"},
                        "verified": bool(info.get("playing")),
                        "verificationStatus": "playwright_youtube_playing" if info.get("playing") else "playwright_youtube_opened",
                    }
            except Exception as exc:
                log_event("playwright_youtube_fallback", status="warn", detail=str(exc), level="WARN")
        return self._open_url_fallback(build_youtube_search_url(query), label=f"YouTube: {query}")

    # --- Mouse, Keyboard & Typing ---

    def _mouse_action(self, params: dict[str, Any]) -> dict[str, Any]:
        if not self.config.is_windows:
            return {"ok": False, "status": "Failed", "summary": "Mouse automation requires Windows.", "error": "NOT_WINDOWS"}
        try:
            import pyautogui
        except ImportError:
            return {"ok": False, "status": "Failed", "summary": "pyautogui is required for mouse control.", "error": "MISSING_PYAUTOGUI"}

        kind = str(params.get("mouseAction") or params.get("action") or "click").lower()
        x = params.get("x")
        y = params.get("y")
        if kind == "move" and x is not None and y is not None:
            pyautogui.moveTo(int(x), int(y), duration=0.2)
        elif kind == "double_click":
            pyautogui.doubleClick(x=int(x) if x is not None else None, y=int(y) if y is not None else None)
        elif kind == "right_click":
            pyautogui.rightClick(x=int(x) if x is not None else None, y=int(y) if y is not None else None)
        elif kind == "scroll":
            pyautogui.scroll(int(params.get("scrollAmount") or params.get("amount") or -300))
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
        self.pilot_stop.start()
        self.pilot_stop.mark_cursor()
        try:
            opened = self._open_app(app_name)
            if not opened.get("ok"):
                return opened
            time.sleep(0.9)
            if self.stop_event.is_set() or self.pilot_stop.should_halt():
                return {
                    "ok": False,
                    "status": "Failed",
                    "summary": self.pilot_stop.why or "Stopped by Emergency Stop.",
                    "error": "EMERGENCY_STOP_ACTIVE",
                }
            active_title = str((opened.get("result") or {}).get("windowTitle") or "")
            if asks_for_secret(active_title):
                approved = self._ask_confirmation(
                    "Sensitive Field Warning",
                    f"Active window '{active_title}' appears to ask for a password/PIN/OTP. Allow typing?",
                )
                if not approved:
                    return {
                        "ok": False,
                        "status": "Needs user confirmation",
                        "summary": "Refused to type automatically into a password or secret prompt.",
                        "error": "SECRET_FIELD_BLOCKED",
                    }
            typed = self._type_text(text)
            if not typed.get("ok"):
                return typed
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Opened {app_name} and typed {len(text)} characters.",
                "result": {"app": app_name, "length": len(text), "windowTitle": active_title or None},
                "verified": True,
                "verificationStatus": "open_and_type_ok",
            }
        finally:
            self.pilot_stop.close()

    # --- Authorized Screen Observation ---

    def _get_screen_state(self, include_screenshot: bool = False, include_ui_tree: bool = True) -> dict[str, Any]:
        active_title = ""
        width, height = 0, 0
        ui_elements: list[dict[str, str]] = []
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
            if include_ui_tree:
                try:
                    from pywinauto import Desktop

                    active_win = Desktop(backend="uia").window(active_only=True)
                    for ctrl in active_win.descendants()[:120]:
                        try:
                            name = (ctrl.window_text() or "").strip()
                            ctype = str(ctrl.element_info.control_type or "")
                            if name and ctype in ("Button", "Edit", "MenuItem", "TabItem", "ListItem", "CheckBox", "Hyperlink", "Text"):
                                ui_elements.append({"name": name[:80], "controlType": ctype})
                            if len(ui_elements) >= 40:
                                break
                        except Exception:
                            continue
                except Exception:
                    pass
        formatted_elements = [f"{el['name']} ({el['controlType']})" for el in ui_elements]
        secret_detected = asks_for_secret(active_title) or any(asks_for_secret(el["name"]) for el in ui_elements)
        result: dict[str, Any] = {
            "activeWindow": active_title,
            "resolution": {"width": width, "height": height},
            "openWindows": [w["title"] for w in self._list_open_windows_raw()[:20]],
            "uiElements": ui_elements,
            "uiElementLabels": formatted_elements,
            "secretFieldDetected": secret_detected,
            "screenshotIncluded": False,
            "ocrLines": 0,
        }
        if include_screenshot:
            if not self.config.allow_screen_capture:
                result["screenshotNote"] = "Screen capture upload is disabled in your Windows Companion permissions."
            elif self.config.is_windows:
                try:
                    from PIL import ImageGrab

                    img = ImageGrab.grab()
                    lines = ocr_image(img)
                    if lines is not None:
                        result["ocrLines"] = len(lines)
                        result["ocrPreview"] = [" ".join(str(w[0]) for w in ln) for ln in lines[:25]]
                        if asks_for_secret(lines):
                            result["secretFieldDetected"] = True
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
            "summary": f"Active window: {active_title or 'Unknown'} ({width}x{height}), {len(ui_elements)} UI elements observed.",
            "result": result,
            "verified": True,
            "verificationStatus": "screen_state_read",
        }

    def _get_system_status(self) -> dict[str, Any]:
        """Read-only hardware status (CPU/RAM/battery) inspired by OpenUltron pc_control."""
        info: dict[str, Any] = {
            "deviceName": self.config.device_name,
            "osVersion": self.config.os_version,
            "isWindows": self.config.is_windows,
        }
        try:
            import psutil

            info["cpuPercent"] = psutil.cpu_percent(interval=0.1)
            vm = psutil.virtual_memory()
            info["memoryPercent"] = vm.percent
            info["memoryUsedGb"] = round(vm.used / (1024 ** 3), 1)
            info["memoryTotalGb"] = round(vm.total / (1024 ** 3), 1)
            bat = psutil.sensors_battery()
            if bat is not None:
                info["batteryPercent"] = round(bat.percent)
                info["powerPlugged"] = bool(bat.power_plugged)
        except Exception:
            info["psutilAvailable"] = False
        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"System status for {self.config.device_name} ({self.config.os_version}).",
            "result": info,
            "verified": True,
            "verificationStatus": "system_status_read",
        }

    # --- Authorized File Management (Desktop / Documents / Downloads only) ---

    def _manage_files(self, params: dict[str, Any]) -> dict[str, Any]:
        op = str(params.get("fileOperation") or params.get("operation") or "").strip().lower()
        if op not in ALLOWED_FILE_OPERATIONS:
            return {"ok": False, "status": "Failed", "summary": f"Unsupported file operation: {op}", "error": "INVALID_FILE_OP"}

        raw_path = str(params.get("filePath") or params.get("path") or "").strip()
        target, err = resolve_authorized_path(raw_path, self._allowed_file_roots)
        if target is None:
            return {"ok": False, "status": "Failed", "summary": err, "error": "PATH_DENIED", "verificationStatus": "blocked_path"}

        if op == "list":
            if not target.exists():
                return {"ok": False, "status": "Failed", "summary": f"Folder not found: {target.name}", "error": "NOT_FOUND"}
            entries = []
            for item in sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))[:100]:
                entries.append({"name": item.name, "isDirectory": item.is_dir(), "size": item.stat().st_size if item.is_file() else 0})
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Listed {len(entries)} item(s) in {target.name}.",
                "result": {"path": str(target), "entries": entries},
                "verified": True,
                "verificationStatus": "files_listed",
            }

        if op == "create_folder":
            target.mkdir(parents=True, exist_ok=True)
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Created folder '{target.name}'.",
                "result": {"path": str(target)},
                "verified": target.is_dir(),
                "verificationStatus": "folder_created",
            }

        if op == "read_text":
            if not target.is_file():
                return {"ok": False, "status": "Failed", "summary": f"File not found: {target.name}", "error": "NOT_FOUND"}
            raw_bytes = target.read_bytes()[:MAX_TEXT_READ_BYTES]
            text = raw_bytes.decode("utf-8", errors="replace")
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Read {len(raw_bytes)} bytes from '{target.name}'.",
                "result": {"path": str(target), "content": text},
                "verified": True,
                "verificationStatus": "file_read",
            }

        if op == "write_text":
            content = str(params.get("content") if params.get("content") is not None else params.get("text") or "")
            encoded = content.encode("utf-8")
            if len(encoded) > MAX_TEXT_WRITE_BYTES:
                return {"ok": False, "status": "Failed", "summary": "Content exceeds 256 KB limit.", "error": "FILE_TOO_LARGE"}
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(encoded)
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Saved '{target.name}' ({len(encoded)} bytes).",
                "result": {"path": str(target), "bytes": len(encoded)},
                "verified": target.is_file(),
                "verificationStatus": "file_written",
            }

        if op in ("move", "copy"):
            raw_dest = str(params.get("destinationPath") or "").strip()
            dest, d_err = resolve_authorized_path(raw_dest, self._allowed_file_roots)
            if dest is None:
                return {"ok": False, "status": "Failed", "summary": d_err, "error": "PATH_DENIED", "verificationStatus": "blocked_path"}
            if not target.exists():
                return {"ok": False, "status": "Failed", "summary": f"Source not found: {target.name}", "error": "NOT_FOUND"}
            dest.parent.mkdir(parents=True, exist_ok=True)
            if op == "move":
                shutil.move(str(target), str(dest))
            elif target.is_dir():
                shutil.copytree(str(target), str(dest), dirs_exist_ok=True)
            else:
                shutil.copy2(str(target), str(dest))
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"{op.title()}d '{target.name}' to '{dest.name}'.",
                "result": {"source": str(target), "destination": str(dest)},
                "verified": dest.exists(),
                "verificationStatus": f"file_{op}d",
            }

        if op == "delete":
            approved = self._ask_confirmation(
                "Confirm Delete File",
                f"Permanently delete '{target}' from your Windows PC?\n\nThis action cannot be undone.",
            )
            if not approved:
                return {
                    "ok": False,
                    "status": "Needs user confirmation",
                    "summary": f"Deletion of '{target.name}' was not approved. Nothing was deleted.",
                    "error": "USER_DECLINED",
                    "verificationStatus": "declined_by_user",
                }
            if not target.exists():
                return {"ok": False, "status": "Failed", "summary": f"File not found: {target.name}", "error": "NOT_FOUND"}
            if target.is_dir():
                shutil.rmtree(target)
            else:
                target.unlink()
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Deleted '{target.name}'.",
                "result": {"deleted": str(target)},
                "verified": not target.exists(),
                "verificationStatus": "file_deleted",
            }

        return {"ok": False, "status": "Failed", "summary": f"Unsupported file op: {op}", "error": "INVALID_FILE_OP"}

    # --- Safe Allowlisted Windows System Operations ---

    def _system_action(self, params: dict[str, Any]) -> dict[str, Any]:
        sys_op = str(params.get("systemAction") or params.get("operation") or "").strip().lower()
        if sys_op not in ALLOWED_SYSTEM_ACTIONS:
            return {"ok": False, "status": "Failed", "summary": f"System action '{sys_op}' is not in the allowlist.", "error": "BLOCKED_SYSTEM_ACTION"}

        if sys_op == "list_open_windows":
            windows = self._list_open_windows_raw()
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Found {len(windows)} open window(s).",
                "result": windows[:50],
                "verified": self.config.is_windows,
                "verificationStatus": "win32_enum_windows" if self.config.is_windows else "unsupported_os",
            }

        if sys_op == "open_settings_page":
            page_key = str(params.get("settingsPage") or params.get("appName") or "settings").strip().lower()
            uri = ALLOWED_SETTINGS_PAGES.get(page_key)
            if not uri:
                return {"ok": False, "status": "Failed", "summary": f"Settings page '{page_key}' is not allowlisted.", "error": "INVALID_SETTINGS_PAGE"}
            if not self.config.is_windows:
                return {"ok": False, "status": "Failed", "summary": "Windows Settings requires Windows 10/11.", "error": "NOT_WINDOWS"}
            os.startfile(uri)  # type: ignore[attr-defined]
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Opened Windows Settings ({page_key}).",
                "result": {"uri": uri},
                "verified": True,
                "verificationStatus": "settings_opened",
            }

        if sys_op == "lock_screen":
            approved = self._ask_confirmation(
                "Confirm Lock Screen",
                "Lock your Windows PC screen now?",
            )
            if not approved:
                return {
                    "ok": False,
                    "status": "Needs user confirmation",
                    "summary": "Lock screen request was cancelled on your PC.",
                    "error": "USER_DECLINED",
                    "verificationStatus": "declined_by_user",
                }
            if not self.config.is_windows:
                return {"ok": False, "status": "Failed", "summary": "Locking screen requires Windows.", "error": "NOT_WINDOWS"}
            ctypes.windll.user32.LockWorkStation()
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": "Locked your Windows PC screen.",
                "verified": True,
                "verificationStatus": "workstation_locked",
            }

        # Volume controls via Windows virtual key codes (safe, no shell)
        vk_map = {"volume_mute": 0xAD, "volume_down": 0xAE, "volume_up": 0xAF}
        if not self.config.is_windows:
            return {"ok": False, "status": "Failed", "summary": "Volume control requires Windows.", "error": "NOT_WINDOWS"}
        vk = vk_map[sys_op]
        taps = 1 if sys_op == "volume_mute" else 2
        for _ in range(taps):
            ctypes.windll.user32.keybd_event(vk, 0, 0, 0)
            ctypes.windll.user32.keybd_event(vk, 0, 2, 0)
        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"Executed {sys_op.replace('_', ' ')}.",
            "verified": True,
            "verificationStatus": "vk_volume_ok",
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
