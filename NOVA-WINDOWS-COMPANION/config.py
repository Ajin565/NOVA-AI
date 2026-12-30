"""Configuration, secure credential storage, logging, and Windows startup helpers."""

from __future__ import annotations

import base64
import ctypes
import ctypes.wintypes
import json
import os
import platform
import socket
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

APP_NAME = "NOVA AI Companion"
APP_VERSION = "1.0.0"
DEFAULT_RELAY_URL = "https://ais-pre-vrb4e2see6rcd3v77qdzae-390378942324.asia-east1.run.app"
STARTUP_RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"

# Exact allowlisted capabilities matching server/companionRelay.ts COMPANION_ACTIONS
COMPANION_CAPABILITIES: list[str] = [
    "discover_apps",
    "list_open_windows",
    "open_app",
    "close_app",
    "switch_window",
    "window_action",
    "mouse_action",
    "keyboard_action",
    "type_text",
    "open_and_type",
    "ui_click_element",
    "browser_navigate",
    "browser_click",
    "browser_fill",
    "browser_read_page",
    "browser_maps",
    "browser_maps_directions",
    "browser_youtube_play",
    "get_screen_state",
    "write_in_app",
    "manage_files",
    "system_action",
    "get_system_status",
    "compose_email",
    "send_email_confirmed",
    "confirm_action",
]

_log_lock = threading.Lock()


def is_windows_os() -> bool:
    return sys.platform.startswith("win")


def get_base_dir() -> Path:
    """Return directory containing executable (PyInstaller) or source files."""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def get_data_dir() -> Path:
    """Return persistent per-user config/credential/log directory."""
    if is_windows_os():
        base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
        path = Path(base) / "NovaAICompanion"
    else:
        base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
        path = Path(base) / "nova-ai-companion"
    path.mkdir(parents=True, exist_ok=True)
    return path


def get_auth_file_path() -> Path:
    return get_data_dir() / "device_auth.json"


def get_log_file_path() -> Path:
    return get_data_dir() / "companion.log"


def get_settings_file_path() -> Path:
    return get_data_dir() / "settings.json"


def load_dotenv_file(env_path: Path | None = None) -> None:
    """Lightweight .env reader (never overwrites already-set environment variables)."""
    candidates = [env_path] if env_path else [get_base_dir() / ".env", get_data_dir() / ".env"]
    for path in candidates:
        if not path or not path.is_file():
            continue
        try:
            for raw_line in path.read_text(encoding="utf-8").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                key = key.strip()
                value = value.strip().strip('"').strip("'")
                if key and key not in os.environ:
                    os.environ[key] = value
        except OSError:
            pass


def normalize_relay_url(url: str) -> str:
    clean = (url or "").strip().rstrip("/")
    if not clean.startswith(("https://", "http://")):
        return DEFAULT_RELAY_URL
    return clean


def http_to_ws_url(relay_url: str, path: str = "/api/companion/ws") -> str:
    """Convert relay HTTP(S) base URL to the exact companion WebSocket endpoint."""
    base = normalize_relay_url(relay_url)
    if base.startswith("https://"):
        ws_base = "wss://" + base[len("https://") :]
    else:
        ws_base = "ws://" + base[len("http://") :]
    return f"{ws_base}{path}"


def detect_os_label() -> str:
    sys_name = platform.system() or "Unknown"
    release = platform.release() or ""
    version = platform.version() or ""
    if sys_name == "Windows":
        try:
            build = int(version.split(".")[-1])
            if build >= 22000:
                return f"Windows 11 (Build {build})"
        except ValueError:
            pass
        return f"Windows {release}".strip()
    return f"{sys_name} {release}".strip()


def log_event(event: str, *, status: str = "info", detail: str = "", level: str = "INFO") -> None:
    """Write structured JSON-line event to rotating local log file."""
    record = {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "scope": "nova-windows-companion",
        "level": level,
        "event": event,
        "status": status,
    }
    if detail:
        record["detail"] = detail[:500]
    line = json.dumps(record, ensure_ascii=False)
    log_path = get_log_file_path()
    with _log_lock:
        try:
            if log_path.exists() and log_path.stat().st_size > 2 * 1024 * 1024:
                backup = log_path.with_suffix(".log.old")
                if backup.exists():
                    backup.unlink()
                log_path.replace(backup)
            with log_path.open("a", encoding="utf-8") as handle:
                handle.write(line + "\n")
        except OSError:
            pass


# --- Windows DPAPI encryption (per-user OS-level secret protection) ---

class _DATA_BLOB(ctypes.Structure):
    _fields_ = [
        ("cbData", ctypes.wintypes.DWORD),
        ("pbData", ctypes.POINTER(ctypes.c_char)),
    ]


def _dpapi_protect(raw: bytes) -> bytes | None:
    if not is_windows_os():
        return None
    try:
        crypt32 = ctypes.windll.crypt32
        kernel32 = ctypes.windll.kernel32
        buf = ctypes.create_string_buffer(raw, len(raw))
        blob_in = _DATA_BLOB(len(raw), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
        blob_out = _DATA_BLOB()
        if not crypt32.CryptProtectData(ctypes.byref(blob_in), "NOVA AI Companion", None, None, None, 0, ctypes.byref(blob_out)):
            return None
        try:
            return ctypes.string_at(blob_out.pbData, blob_out.cbData)
        finally:
            kernel32.LocalFree(blob_out.pbData)
    except Exception:
        return None


def _dpapi_unprotect(cipher: bytes) -> bytes | None:
    if not is_windows_os():
        return None
    try:
        crypt32 = ctypes.windll.crypt32
        kernel32 = ctypes.windll.kernel32
        buf = ctypes.create_string_buffer(cipher, len(cipher))
        blob_in = _DATA_BLOB(len(cipher), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
        blob_out = _DATA_BLOB()
        if not crypt32.CryptUnprotectData(ctypes.byref(blob_in), None, None, None, None, 0, ctypes.byref(blob_out)):
            return None
        try:
            return ctypes.string_at(blob_out.pbData, blob_out.cbData)
        finally:
            kernel32.LocalFree(blob_out.pbData)
    except Exception:
        return None


def save_device_auth(auth_data: dict[str, str], auth_path: Path | None = None) -> None:
    """Persist paired device credentials encrypted with Windows DPAPI (or chmod 600 on POSIX)."""
    target = auth_path or get_auth_file_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(auth_data, ensure_ascii=False).encode("utf-8")
    protected = _dpapi_protect(raw)
    if protected is not None:
        envelope = {
            "scheme": "win_dpapi",
            "payload": base64.b64encode(protected).decode("ascii"),
        }
    else:
        envelope = {
            "scheme": "local_file",
            "payload": base64.b64encode(raw).decode("ascii"),
        }
    tmp = target.with_suffix(".tmp")
    tmp.write_text(json.dumps(envelope, indent=2), encoding="utf-8")
    if not is_windows_os():
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
    tmp.replace(target)
    if not is_windows_os():
        try:
            os.chmod(target, 0o600)
        except OSError:
            pass


def load_device_auth(auth_path: Path | None = None) -> dict[str, str] | None:
    target = auth_path or get_auth_file_path()
    if not target.is_file():
        return None
    try:
        envelope = json.loads(target.read_text(encoding="utf-8"))
        scheme = envelope.get("scheme")
        blob = base64.b64decode(str(envelope.get("payload") or ""))
        if scheme == "win_dpapi":
            raw = _dpapi_unprotect(blob)
            if raw is None:
                return None
        elif scheme == "local_file":
            raw = blob
        else:
            return None
        parsed = json.loads(raw.decode("utf-8"))
        if isinstance(parsed, dict) and parsed.get("deviceId") and parsed.get("refreshToken"):
            return {str(k): str(v) for k, v in parsed.items()}
    except Exception:
        return None
    return None


def clear_device_auth(auth_path: Path | None = None) -> None:
    target = auth_path or get_auth_file_path()
    try:
        if target.exists():
            target.unlink()
    except OSError:
        pass


# --- Windows Startup Toggle (HKCU\...\Run, no admin required) ---

def _startup_command_value() -> str:
    if getattr(sys, "frozen", False):
        return f'"{Path(sys.executable).resolve()}"'
    main_py = Path(__file__).resolve().parent / "main.py"
    return f'"{sys.executable}" "{main_py}"'


def is_startup_enabled() -> bool:
    if not is_windows_os():
        return False
    try:
        import winreg

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, STARTUP_RUN_KEY, 0, winreg.KEY_READ) as key:
            winreg.QueryValueEx(key, APP_NAME)
            return True
    except OSError:
        return False


def set_startup_enabled(enabled: bool) -> tuple[bool, str]:
    if not is_windows_os():
        return False, "Windows startup registration is only available on Windows 10/11."
    try:
        import winreg

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, STARTUP_RUN_KEY, 0, winreg.KEY_SET_VALUE) as key:
            if enabled:
                winreg.SetValueEx(key, APP_NAME, 0, winreg.REG_SZ, _startup_command_value())
            else:
                try:
                    winreg.DeleteValue(key, APP_NAME)
                except FileNotFoundError:
                    pass
        return True, "Startup setting updated."
    except OSError as exc:
        return False, f"Failed to update Windows startup entry: {exc}"


# --- Persisted user preferences (permissions & relay URL) ---

def load_user_settings() -> dict[str, Any]:
    path = get_settings_file_path()
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_user_settings(settings: dict[str, Any]) -> None:
    path = get_settings_file_path()
    try:
        path.write_text(json.dumps(settings, indent=2), encoding="utf-8")
    except OSError:
        pass


@dataclass
class CompanionConfig:
    relay_url: str = field(default_factory=lambda: normalize_relay_url(os.environ.get("NOVA_RELAY_URL", DEFAULT_RELAY_URL)))
    app_url: str = field(default_factory=lambda: normalize_relay_url(os.environ.get("NOVA_APP_URL", os.environ.get("NOVA_RELAY_URL", DEFAULT_RELAY_URL))))
    device_name: str = field(default_factory=lambda: os.environ.get("NOVA_DEVICE_NAME") or socket.gethostname() or "Windows PC")
    os_version: str = field(default_factory=detect_os_label)
    app_version: str = APP_VERSION
    poll_interval_sec: float = 2.5
    heartbeat_interval_sec: float = 20.0
    reconnect_min_sec: float = 2.0
    reconnect_max_sec: float = 30.0
    allow_mouse: bool = True
    allow_keyboard: bool = True
    allow_mouse_keyboard: bool = True
    allow_browser_automation: bool = True
    allow_screen_capture: bool = False  # Strictly OFF by default for privacy
    allow_file_access: bool = True
    is_windows: bool = field(default_factory=is_windows_os)

    @classmethod
    def load(cls, relay_override: str | None = None) -> "CompanionConfig":
        load_dotenv_file()
        saved = load_user_settings()
        relay = normalize_relay_url(
            relay_override
            or os.environ.get("NOVA_RELAY_URL")
            or str(saved.get("relayUrl") or DEFAULT_RELAY_URL)
        )
        app_url = normalize_relay_url(
            os.environ.get("NOVA_APP_URL")
            or relay
        )
        perms = saved.get("permissions") if isinstance(saved.get("permissions"), dict) else {}
        legacy_mk = bool(perms.get("allowMouseKeyboard", True))
        allow_mouse = bool(perms.get("allowMouse", legacy_mk))
        allow_keyboard = bool(perms.get("allowKeyboard", legacy_mk))
        return cls(
            relay_url=relay,
            app_url=app_url,
            allow_mouse=allow_mouse,
            allow_keyboard=allow_keyboard,
            allow_mouse_keyboard=allow_mouse or allow_keyboard,
            allow_browser_automation=bool(perms.get("allowBrowserAutomation", True)),
            allow_screen_capture=bool(perms.get("allowScreenCapture", False)),
            allow_file_access=bool(perms.get("allowFileAccess", True)),
        )

    def permissions_dict(self) -> dict[str, bool]:
        self.allow_mouse_keyboard = bool(self.allow_mouse or self.allow_keyboard)
        return {
            "allowMouse": self.allow_mouse,
            "allowKeyboard": self.allow_keyboard,
            "allowMouseKeyboard": self.allow_mouse_keyboard,
            "allowBrowserAutomation": self.allow_browser_automation,
            "allowScreenCapture": self.allow_screen_capture,
            "allowFileAccess": self.allow_file_access,
        }

    def persist_settings(self) -> None:
        save_user_settings(
            {
                "relayUrl": self.relay_url,
                "permissions": self.permissions_dict(),
            }
        )
