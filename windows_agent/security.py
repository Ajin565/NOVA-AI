"""Security guardrails, allowlisted operations, and confirmation gates."""

from __future__ import annotations

import hmac
import re
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

ALLOWED_ACTIONS = frozenset(
    {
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
        "emergency_stop",
    }
)

BLOCKED_PROCESS_NAMES = frozenset(
    {
        "csrss.exe",
        "lsass.exe",
        "wininit.exe",
        "winlogon.exe",
        "smss.exe",
        "services.exe",
        "svchost.exe",
        "explorer.exe",
        "system",
        "registry",
        "msmpeng.exe",
        "nissrv.exe",
        "securityhealthservice.exe",
    }
)

BLOCKED_LAUNCH_PATTERNS = (
    re.compile(r"(powershell|pwsh|cmd\.exe)\s.*(-enc|-encodedcommand|iex|downloadstring|bypass)", re.I),
    re.compile(r"(regedit|bcdedit|diskpart|format\s+[a-z]:|sfc\s+/scannow|netsh\s+advfirewall)", re.I),
    re.compile(r"(set-mppreference|disable|uninstall).*(defender|antivirus|firewall)", re.I),
)

ALLOWED_HOTKEYS = frozenset(
    {
        "ctrl+c",
        "ctrl+v",
        "ctrl+x",
        "ctrl+a",
        "ctrl+z",
        "ctrl+y",
        "ctrl+s",
        "ctrl+f",
        "ctrl+n",
        "ctrl+t",
        "ctrl+w",
        "ctrl+l",
        "ctrl+p",
        "ctrl+shift+t",
        "ctrl+tab",
        "alt+tab",
        "enter",
        "tab",
        "esc",
        "escape",
        "backspace",
        "space",
        "up",
        "down",
        "left",
        "right",
        "home",
        "end",
        "pageup",
        "pagedown",
        "win",
    }
)

SENSITIVE_CONFIRM_ACTIONS = frozenset({"send_email", "delete_file", "install_software", "purchase", "close_unsaved"})

EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$")


def verify_bearer_token(header_value: str | None, expected_token: str) -> bool:
    if not header_value or not expected_token:
        return False
    if not header_value.startswith("Bearer "):
        return False
    provided = header_value[7:].strip()
    return hmac.compare_digest(provided.encode("utf-8"), expected_token.encode("utf-8"))


def validate_action_name(action: str) -> bool:
    return action in ALLOWED_ACTIONS


def is_safe_launch_target(target: str) -> tuple[bool, str]:
    clean = target.strip()
    if not clean:
        return False, "Empty launch target."
    for pattern in BLOCKED_LAUNCH_PATTERNS:
        if pattern.search(clean):
            return False, "Blocked unsafe system or security-bypass command."
    lower_name = Path(clean).name.lower()
    if lower_name in {"regedit.exe", "bcdedit.exe", "diskpart.exe", "format.com"}:
        return False, f"Launching {lower_name} is restricted for Windows security."
    return True, "ok"


def is_safe_close_target(process_name: str) -> tuple[bool, str]:
    lower = process_name.strip().lower()
    if not lower:
        return False, "Application name is required."
    if lower in BLOCKED_PROCESS_NAMES or f"{lower}.exe" in BLOCKED_PROCESS_NAMES:
        return False, f"Cannot terminate critical Windows system/security process '{process_name}'."
    return True, "ok"


def is_safe_hotkey(combo: str) -> tuple[bool, str]:
    norm = "+".join(part.strip().lower() for part in combo.split("+") if part.strip())
    if not norm:
        return False, "Empty hotkey."
    if norm in {"ctrl+alt+del", "ctrl+alt+delete", "alt+f4", "win+l", "win+r"}:
        return False, f"Hotkey '{norm}' requires explicit user action for safety."
    if norm not in ALLOWED_HOTKEYS:
        return False, f"Hotkey '{norm}' is not in the allowlist."
    return True, norm


def is_valid_email_address(address: str) -> bool:
    return bool(EMAIL_RE.match(address.strip()))


def is_safe_public_url(url: str) -> bool:
    try:
        parsed = urlparse(url.strip())
    except ValueError:
        return False
    return parsed.scheme in {"http", "https"} and bool(parsed.netloc)


def check_confirmation_required(action: str, params: dict[str, Any]) -> dict[str, str] | None:
    if action == "send_email_confirmed":
        return None  # Already gated by pending confirmation ID in email_service
    if action == "compose_email" and params.get("autoSend"):
        return {
            "category": "send_email",
            "reason": "Sending an email always requires your explicit final approval.",
        }
    target_text = str(params.get("target") or params.get("text") or "").lower()
    if action == "mouse_action" and any(
        word in target_text for word in ("delete", "purchase", "buy now", "pay ", "send email", "uninstall")
    ):
        return {
            "category": "sensitive_click",
            "reason": f"Sensitive action detected on '{params.get('target')}'. Confirm before clicking.",
        }
    if action in SENSITIVE_CONFIRM_ACTIONS:
        return {
            "category": action,
            "reason": f"Action '{action}' requires explicit user approval.",
        }
    return None
