"""Hardware stop switch adapted from OpenUltron Pilot Mode (Apache-2.0).

Stops autonomous runs immediately when the user:
1. Presses Esc twice within 1 second on Windows, OR
2. Physically moves the mouse more than MOVED_PX away from where automation left it.
"""

from __future__ import annotations

import ctypes
import sys
import threading
import time

MOVED_PX = 80


def _cursor_pos() -> tuple[int, int] | None:
    if not sys.platform.startswith("win"):
        return None
    try:
        pt = (ctypes.c_long * 2)()
        ctypes.windll.user32.GetCursorPos(pt)
        return int(pt[0]), int(pt[1])
    except Exception:
        return None


class PilotStopSwitch:
    """Monitors double-Esc and physical mouse movement during active Windows automation."""

    def __init__(self, moved_px: int = MOVED_PX) -> None:
        self.moved_px = max(20, moved_px)
        self.why = ""
        self.quiet_until = 0.0
        self.cursor: tuple[int, int] | None = None
        self._done = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if not sys.platform.startswith("win") or self._thread is not None:
            return
        self._done.clear()
        self.why = ""
        self._thread = threading.Thread(target=self._watch_esc, daemon=True, name="nova-pilot-esc")
        self._thread.start()

    def _watch_esc(self) -> None:
        user32 = ctypes.windll.user32
        presses: list[float] = []
        was_down = False
        user32.GetAsyncKeyState(0x1B)  # clear prior Esc press
        looked = time.time()
        while not self._done.is_set():
            state = user32.GetAsyncKeyState(0x1B)
            now = time.time()
            held = bool(state & 0x8000)
            away = now - looked
            new_press = (state & 0x8001) if not was_down else ((state & 1) and away > 0.1)
            if new_press and now > self.quiet_until:
                presses = [t for t in presses if now - t < 1.0] + [now]
                if len(presses) >= 2 or away > 0.25:
                    self.why = "You pressed Esc twice, so I stopped."
                    return
            was_down, looked = held, now
            time.sleep(0.025)

    def mark_cursor(self) -> None:
        self.cursor = _cursor_pos()

    def suppress_esc(self, seconds: float = 0.5) -> None:
        self.quiet_until = time.time() + seconds

    def should_halt(self) -> bool:
        if self.why:
            return True
        if self.cursor is not None:
            pos = _cursor_pos()
            if pos is not None:
                if abs(pos[0] - self.cursor[0]) + abs(pos[1] - self.cursor[1]) > self.moved_px:
                    self.why = "You moved the mouse, so I stopped."
                    return True
        return False

    def close(self) -> None:
        self._done.set()
        self._thread = None
