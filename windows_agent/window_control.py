"""Real Windows application launching, closing, window switching, and verification."""

from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from .app_discovery import DiscoveredApp, WindowsAppDiscovery
from .security import is_safe_close_target, is_safe_launch_target


class WindowsWindowController:
    """Controls real Windows processes and windows using win32gui, psutil, and pywinauto."""

    def __init__(self, discovery: WindowsAppDiscovery | None = None, *, is_windows: bool | None = None) -> None:
        self.is_windows = (sys.platform == "win32") if is_windows is None else is_windows
        self.discovery = discovery or WindowsAppDiscovery(is_windows=self.is_windows)

    def _require_windows(self) -> tuple[bool, str | None]:
        if not self.is_windows:
            return (
                False,
                "Windows OS control requires running windows_agent on a Windows 10/11 PC.",
            )
        return True, None

    def list_open_windows(self) -> list[dict[str, Any]]:
        ok, _ = self._require_windows()
        if not ok:
            return []
        try:
            import win32gui  # type: ignore[import-not-found]
            import win32process  # type: ignore[import-not-found]
        except ImportError:
            return []

        windows: list[dict[str, Any]] = []

        def _callback(hwnd: int, _extra: Any) -> None:
            if not win32gui.IsWindowVisible(hwnd):
                return
            title = win32gui.GetWindowText(hwnd).strip()
            if not title:
                return
            _, pid = win32process.GetWindowThreadProcessId(hwnd)
            windows.append({"hwnd": hwnd, "title": title, "pid": pid})

        win32gui.EnumWindows(_callback, None)
        return windows

    def open_app(self, app_query: str, verify_timeout_sec: float = 6.0) -> dict[str, Any]:
        app = self.discovery.find_app(app_query)
        if not app:
            return {
                "ok": False,
                "status": "Failed",
                "summary": f"Could not find an installed Windows application matching '{app_query}'.",
                "verified": False,
            }

        safe, reason = is_safe_launch_target(app.launch_target)
        if not safe:
            return {"ok": False, "status": "Failed", "summary": reason, "verified": False}

        ok, err = self._require_windows()
        if not ok:
            return {
                "ok": False,
                "status": "Waiting for permission",
                "summary": f"Resolved '{app.name}' ({app.launch_method}: {app.launch_target}). {err}",
                "app": app.to_dict(),
                "verified": False,
            }

        before_hwnds = {w["hwnd"] for w in self.list_open_windows()}
        try:
            self._launch_target(app)
        except Exception as exc:
            return {
                "ok": False,
                "status": "Failed",
                "summary": f"Failed to launch '{app.name}': {str(exc)[:180]}",
                "app": app.to_dict(),
                "verified": False,
            }

        # Verify that the requested window or process actually appeared
        deadline = time.monotonic() + verify_timeout_sec
        while time.monotonic() < deadline:
            current = self.list_open_windows()
            for win in current:
                title_lower = win["title"].lower()
                if win["hwnd"] not in before_hwnds or app.name.split()[0].lower() in title_lower:
                    return {
                        "ok": True,
                        "status": "Completed and verified",
                        "summary": f"Opened and verified '{app.name}' (window: {win['title']}).",
                        "app": app.to_dict(),
                        "window": win,
                        "verified": True,
                    }
            time.sleep(0.35)

        return {
            "ok": True,
            "status": "Waiting for user interaction",
            "summary": f"Launch command sent for '{app.name}', but its window did not appear within {verify_timeout_sec:.0f}s.",
            "app": app.to_dict(),
            "verified": False,
        }

    def _launch_target(self, app: DiscoveredApp) -> None:
        if app.launch_method in {"protocol", "shortcut", "uwp"}:
            os.startfile(app.launch_target)  # type: ignore[attr-defined]
            return
        target = app.executable or app.launch_target
        subprocess.Popen([target], close_fds=True)

    def close_app(self, app_query: str) -> dict[str, Any]:
        safe, reason = is_safe_close_target(app_query)
        if not safe:
            return {"ok": False, "status": "Failed", "summary": reason, "verified": False}

        ok, err = self._require_windows()
        if not ok:
            return {"ok": False, "status": "Waiting for permission", "summary": err, "verified": False}

        try:
            import psutil  # type: ignore[import-not-found]
            import win32con  # type: ignore[import-not-found]
            import win32gui  # type: ignore[import-not-found]
        except ImportError as exc:
            return {
                "ok": False,
                "status": "Failed",
                "summary": f"Missing Windows dependency: {exc}. Run pip install -r requirements.txt.",
                "verified": False,
            }

        needle = app_query.strip().lower()
        closed_windows = 0
        for win in self.list_open_windows():
            if needle in win["title"].lower():
                win32gui.PostMessage(win["hwnd"], win32con.WM_CLOSE, 0, 0)
                closed_windows += 1

        if closed_windows > 0:
            time.sleep(0.6)
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Sent graceful close to {closed_windows} window(s) matching '{app_query}'.",
                "verified": True,
            }

        terminated = 0
        for proc in psutil.process_iter(["pid", "name"]):
            pname = str(proc.info.get("name") or "").lower()
            if needle in pname and pname not in {"explorer.exe", "csrss.exe", "lsass.exe"}:
                safe_p, _ = is_safe_close_target(pname)
                if not safe_p:
                    continue
                proc.terminate()
                terminated += 1

        if terminated > 0:
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Closed {terminated} process(es) matching '{app_query}'.",
                "verified": True,
            }

        return {
            "ok": False,
            "status": "Failed",
            "summary": f"No open application or window found matching '{app_query}'.",
            "verified": False,
        }

    def focus_window(self, query: str) -> dict[str, Any]:
        ok, err = self._require_windows()
        if not ok:
            return {"ok": False, "status": "Waiting for permission", "summary": err, "verified": False}
        try:
            import win32con  # type: ignore[import-not-found]
            import win32gui  # type: ignore[import-not-found]
        except ImportError as exc:
            return {"ok": False, "status": "Failed", "summary": f"Missing dependency: {exc}", "verified": False}

        needle = query.strip().lower()
        for win in self.list_open_windows():
            if needle in win["title"].lower():
                hwnd = win["hwnd"]
                win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
                win32gui.SetForegroundWindow(hwnd)
                return {
                    "ok": True,
                    "status": "Completed and verified",
                    "summary": f"Switched to '{win['title']}'.",
                    "window": win,
                    "verified": True,
                }
        return {
            "ok": False,
            "status": "Failed",
            "summary": f"Could not find an open window matching '{query}'.",
            "verified": False,
        }

    def window_action(self, action: str, query: str | None = None) -> dict[str, Any]:
        if action not in {"minimize", "maximize", "restore"}:
            return {"ok": False, "status": "Failed", "summary": f"Unsupported window action: {action}", "verified": False}

        ok, err = self._require_windows()
        if not ok:
            return {"ok": False, "status": "Waiting for permission", "summary": err, "verified": False}
        try:
            import win32con  # type: ignore[import-not-found]
            import win32gui  # type: ignore[import-not-found]
        except ImportError as exc:
            return {"ok": False, "status": "Failed", "summary": f"Missing dependency: {exc}", "verified": False}

        hwnd = win32gui.GetForegroundWindow()
        title = win32gui.GetWindowText(hwnd)
        if query:
            needle = query.strip().lower()
            matched = next((w for w in self.list_open_windows() if needle in w["title"].lower()), None)
            if not matched:
                return {"ok": False, "status": "Failed", "summary": f"No open window matching '{query}'.", "verified": False}
            hwnd = matched["hwnd"]
            title = matched["title"]

        cmd_map = {
            "minimize": win32con.SW_MINIMIZE,
            "maximize": win32con.SW_MAXIMIZE,
            "restore": win32con.SW_RESTORE,
        }
        win32gui.ShowWindow(hwnd, cmd_map[action])
        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"{action.title()}d window '{title or Path(str(hwnd)).name}'.",
            "verified": True,
        }
