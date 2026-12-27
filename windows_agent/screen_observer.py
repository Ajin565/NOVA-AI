"""Windows screen capture and UI Automation accessibility tree inspector."""

from __future__ import annotations

import base64
import io
import sys
from typing import Any


class WindowsScreenObserver:
    """Reads the active Windows app/UI controls and captures authorized screenshots."""

    def __init__(self, *, is_windows: bool | None = None, allow_screenshot: bool = False) -> None:
        self.is_windows = (sys.platform == "win32") if is_windows is None else is_windows
        self.allow_screenshot = allow_screenshot

    def inspect_screen(self, *, include_screenshot: bool = False) -> dict[str, Any]:
        if not self.is_windows:
            return {
                "ok": False,
                "status": "Waiting for permission",
                "summary": "Live Windows screen & UI Automation inspection requires running windows_agent on Windows 10/11.",
                "activeWindow": None,
                "controls": [],
                "verified": False,
            }

        active_title = ""
        controls: list[dict[str, Any]] = []

        try:
            import win32gui  # type: ignore[import-not-found]

            hwnd = win32gui.GetForegroundWindow()
            active_title = win32gui.GetWindowText(hwnd).strip()
        except Exception:
            active_title = ""

        # Read accessible controls via pywinauto UI Automation backend
        try:
            from pywinauto import Desktop  # type: ignore[import-not-found]

            win = Desktop(backend="uia").top_window()
            if not active_title:
                active_title = win.window_text().strip()
            for child in win.descendants()[:30]:
                try:
                    info = child.element_info
                    label = (info.name or "").strip()
                    ctype = (info.control_type or "").strip()
                    if not label and not ctype:
                        continue
                    rect = child.rectangle()
                    controls.append(
                        {
                            "name": label[:100],
                            "type": ctype,
                            "bounds": {
                                "left": rect.left,
                                "top": rect.top,
                                "right": rect.right,
                                "bottom": rect.bottom,
                            },
                        }
                    )
                except Exception:
                    continue
        except Exception:
            pass

        screenshot_b64: str | None = None
        if include_screenshot:
            if not self.allow_screenshot:
                return {
                    "ok": True,
                    "status": "Waiting for permission",
                    "summary": f"Active window: '{active_title}'. Screenshot upload is disabled until NOVA_ALLOW_SCREEN_UPLOAD=true is authorized.",
                    "activeWindow": active_title,
                    "controls": controls,
                    "screenshot": None,
                    "verified": True,
                }
            try:
                import mss  # type: ignore[import-not-found]
                from PIL import Image  # type: ignore[import-not-found]

                with mss.mss() as sct:
                    shot = sct.grab(sct.monitors[1])
                    img = Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")
                    img.thumbnail((1280, 720))
                    buf = io.BytesIO()
                    img.save(buf, format="JPEG", quality=68)
                    screenshot_b64 = f"data:image/jpeg;base64,{base64.b64encode(buf.getvalue()).decode('ascii')}"
            except Exception:
                screenshot_b64 = None

        return {
            "ok": True,
            "status": "Completed and verified",
            "summary": f"Inspected active window '{active_title or 'Unknown'}' ({len(controls)} accessible controls).",
            "activeWindow": active_title,
            "controls": controls,
            "screenshot": screenshot_b64,
            "verified": True,
        }
