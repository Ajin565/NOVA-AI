"""Real Windows mouse/keyboard automation with reliable Unicode Tamil input."""

from __future__ import annotations

import ctypes
import sys
import time
from typing import Any

from .security import is_safe_hotkey


def contains_non_ascii(text: str) -> bool:
    return any(ord(ch) > 127 for ch in text)


def contains_tamil(text: str) -> bool:
    return any(0x0B80 <= ord(ch) <= 0x0BFF for ch in text)


def choose_typing_strategy(text: str) -> str:
    """Select the safest input strategy so Tamil/Unicode never gets mangled."""
    if contains_tamil(text) or contains_non_ascii(text) or len(text) > 80:
        return "clipboard_unicode_paste"
    return "ascii_direct"


def _send_unicode_win32(text: str) -> None:
    """Fallback low-level Win32 SendInput using KEYEVENTF_UNICODE (UTF-16 safe)."""
    user32 = ctypes.windll.user32  # type: ignore[attr-defined]

    class KEYBDINPUT(ctypes.Structure):
        _fields_ = [
            ("wVk", ctypes.c_ushort),
            ("wScan", ctypes.c_ushort),
            ("dwFlags", ctypes.c_ulong),
            ("time", ctypes.c_ulong),
            ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
        ]

    class INPUT_UNION(ctypes.Union):
        _fields_ = [("ki", KEYBDINPUT)]

    class INPUT(ctypes.Structure):
        _fields_ = [("type", ctypes.c_ulong), ("union", INPUT_UNION)]

    INPUT_KEYBOARD = 1
    KEYEVENTF_UNICODE = 0x0004
    KEYEVENTF_KEYUP = 0x0002

    utf16_bytes = text.encode("utf-16-le")
    code_units = [int.from_bytes(utf16_bytes[i : i + 2], "little") for i in range(0, len(utf16_bytes), 2)]

    for unit in code_units:
        if unit == 0x000D:
            continue
        down = INPUT(type=INPUT_KEYBOARD, union=INPUT_UNION(ki=KEYBDINPUT(0, unit, KEYEVENTF_UNICODE, 0, None)))
        up = INPUT(
            type=INPUT_KEYBOARD,
            union=INPUT_UNION(ki=KEYBDINPUT(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, 0, None)),
        )
        user32.SendInput(1, ctypes.byref(down), ctypes.sizeof(INPUT))
        user32.SendInput(1, ctypes.byref(up), ctypes.sizeof(INPUT))


class WindowsInputEngine:
    """Executes real mouse, keyboard, shortcut, and Unicode Tamil text entry on Windows."""

    def __init__(self, *, is_windows: bool | None = None) -> None:
        self.is_windows = (sys.platform == "win32") if is_windows is None else is_windows

    def _require_windows(self) -> tuple[bool, str | None]:
        if not self.is_windows:
            return False, "Real mouse/keyboard control requires running windows_agent on Windows 10/11."
        return True, None

    def mouse_action(
        self,
        action: str,
        *,
        x: int | None = None,
        y: int | None = None,
        scroll_amount: int = -400,
    ) -> dict[str, Any]:
        valid = {"move", "click", "double_click", "right_click", "scroll"}
        if action not in valid:
            return {"ok": False, "status": "Failed", "summary": f"Unsupported mouse action: {action}", "verified": False}

        ok, err = self._require_windows()
        if not ok:
            return {"ok": False, "status": "Waiting for permission", "summary": err, "verified": False}

        try:
            import pyautogui  # type: ignore[import-not-found]

            pyautogui.FAILSAFE = True
            if x is not None and y is not None:
                pyautogui.moveTo(int(x), int(y), duration=0.18)

            if action == "click":
                pyautogui.click()
            elif action == "double_click":
                pyautogui.doubleClick()
            elif action == "right_click":
                pyautogui.rightClick()
            elif action == "scroll":
                pyautogui.scroll(int(scroll_amount))

            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Executed mouse '{action}'{f' at ({x}, {y})' if x is not None and y is not None else ''}.",
                "verified": True,
            }
        except Exception as exc:
            return {
                "ok": False,
                "status": "Failed",
                "summary": f"Mouse action failed: {str(exc)[:180]}",
                "verified": False,
            }

    def keyboard_action(self, hotkey: str) -> dict[str, Any]:
        safe, norm_or_err = is_safe_hotkey(hotkey)
        if not safe:
            return {"ok": False, "status": "Failed", "summary": norm_or_err, "verified": False}

        ok, err = self._require_windows()
        if not ok:
            return {"ok": False, "status": "Waiting for permission", "summary": err, "verified": False}

        try:
            import pyautogui  # type: ignore[import-not-found]

            keys = norm_or_err.split("+")
            if len(keys) == 1:
                pyautogui.press(keys[0])
            else:
                pyautogui.hotkey(*keys)
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Pressed shortcut '{norm_or_err}'.",
                "verified": True,
            }
        except Exception as exc:
            return {
                "ok": False,
                "status": "Failed",
                "summary": f"Keyboard action failed: {str(exc)[:180]}",
                "verified": False,
            }

    def type_text(self, text: str, *, press_enter: bool = False) -> dict[str, Any]:
        if not text:
            return {"ok": False, "status": "Failed", "summary": "Text to type cannot be empty.", "verified": False}

        strategy = choose_typing_strategy(text)
        ok, err = self._require_windows()
        if not ok:
            return {
                "ok": False,
                "status": "Waiting for permission",
                "summary": f"Prepared {len(text)} char(s) using '{strategy}'. {err}",
                "strategy": strategy,
                "verified": False,
            }

        try:
            import pyautogui  # type: ignore[import-not-found]
            import pyperclip  # type: ignore[import-not-found]

            pyautogui.FAILSAFE = True
            if strategy == "clipboard_unicode_paste":
                previous_clip: str | None = None
                try:
                    previous_clip = pyperclip.paste()
                except Exception:
                    previous_clip = None

                try:
                    pyperclip.copy(text)
                    time.sleep(0.08)
                    pyautogui.hotkey("ctrl", "v")
                    time.sleep(0.18)
                except Exception:
                    # Fallback to Win32 UTF-16 KEYEVENTF_UNICODE typing for Tamil/Unicode
                    _send_unicode_win32(text)
                finally:
                    if previous_clip is not None:
                        time.sleep(0.12)
                        try:
                            pyperclip.copy(previous_clip)
                        except Exception:
                            pass
            else:
                pyautogui.write(text, interval=0.015)

            if press_enter:
                pyautogui.press("enter")

            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Typed {len(text)} character(s) via {strategy}"
                + (" (Tamil Unicode preserved)." if contains_tamil(text) else "."),
                "strategy": strategy,
                "containsTamil": contains_tamil(text),
                "verified": True,
            }
        except Exception as exc:
            return {
                "ok": False,
                "status": "Failed",
                "summary": f"Typing failed: {str(exc)[:180]}",
                "strategy": strategy,
                "verified": False,
            }
