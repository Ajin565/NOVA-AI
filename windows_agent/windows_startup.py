"""Safe per-user Windows Startup configuration (HKCU Run key — never disables security)."""

from __future__ import annotations

import sys
from pathlib import Path

RUN_KEY_PATH = r"Software\Microsoft\Windows\CurrentVersion\Run"
APP_VALUE_NAME = "NovaAICompanion"


def _get_launch_command() -> str:
    if getattr(sys, "frozen", False):
        return f'"{sys.executable}" --tray'
    script = Path(__file__).resolve().parent / "main.py"
    return f'"{sys.executable}" "{script}" --tray'


def is_startup_enabled() -> bool:
    if sys.platform != "win32":
        return False
    try:
        import winreg  # type: ignore

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY_PATH, 0, winreg.KEY_READ) as key:
            value, _ = winreg.QueryValueEx(key, APP_VALUE_NAME)
            return bool(value)
    except OSError:
        return False


def set_startup_enabled(enabled: bool) -> tuple[bool, str]:
    if sys.platform != "win32":
        return False, "Windows Startup configuration is only available on Windows 10/11."
    try:
        import winreg  # type: ignore

        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, RUN_KEY_PATH) as key:
            if enabled:
                winreg.SetValueEx(key, APP_VALUE_NAME, 0, winreg.REG_SZ, _get_launch_command())
                return True, "Enabled automatic start with Windows (current user)."
            try:
                winreg.DeleteValue(key, APP_VALUE_NAME)
            except FileNotFoundError:
                pass
            return True, "Disabled automatic start with Windows."
    except OSError as exc:
        return False, f"Could not update Windows Startup entry: {exc}"
