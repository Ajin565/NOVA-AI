"""Configuration and safe structured logging for the NOVA Windows Agent."""

from __future__ import annotations

import json
import logging
import os
import secrets
import sys
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

try:
    from dotenv import load_dotenv

    load_dotenv(Path(__file__).resolve().parent / ".env")
except ImportError:
    pass


LOG_DIR = Path(__file__).resolve().parent / "logs"
TOKEN_FILE = Path(__file__).resolve().parent / ".nova_pairing_token"


def _load_or_create_token() -> str:
    env_token = os.environ.get("NOVA_WINDOWS_TOKEN", "").strip()
    if env_token:
        return env_token
    if TOKEN_FILE.exists():
        saved = TOKEN_FILE.read_text(encoding="utf-8").strip()
        if len(saved) >= 24:
            return saved
    generated = secrets.token_urlsafe(32)
    try:
        TOKEN_FILE.write_text(generated, encoding="utf-8")
        try:
            os.chmod(TOKEN_FILE, 0o600)
        except OSError:
            pass
    except OSError:
        pass
    return generated


def _parse_allowed_origins() -> list[str]:
    raw = os.environ.get("NOVA_ALLOWED_ORIGINS", "").strip()
    defaults = [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "https://ais-dev-vrb4e2see6rcd3v77qdzae-390378942324.asia-east1.run.app",
        "https://ais-pre-vrb4e2see6rcd3v77qdzae-390378942324.asia-east1.run.app",
    ]
    if not raw:
        return defaults
    extras = [item.strip().rstrip("/") for item in raw.split(",") if item.strip()]
    return list(dict.fromkeys(defaults + extras))


@dataclass
class AgentConfig:
    host: str = field(default_factory=lambda: "127.0.0.1")
    port: int = field(default_factory=lambda: int(os.environ.get("NOVA_WINDOWS_PORT", "8765")))
    pairing_token: str = field(default_factory=_load_or_create_token)
    allowed_origins: list[str] = field(default_factory=_parse_allowed_origins)
    gemini_api_key: str = field(default_factory=lambda: os.environ.get("GEMINI_API_KEY", "").strip())
    gemini_model: str = field(
        default_factory=lambda: os.environ.get("NOVA_GEMINI_MODEL", "gemini-3.5-flash-lite").strip()
    )
    allow_screen_upload: bool = field(
        default_factory=lambda: os.environ.get("NOVA_ALLOW_SCREEN_UPLOAD", "false").lower() == "true"
    )
    smtp_host: str = field(default_factory=lambda: os.environ.get("SMTP_HOST", "smtp.gmail.com").strip())
    smtp_port: int = field(default_factory=lambda: int(os.environ.get("SMTP_PORT", "587")))
    smtp_user: str = field(default_factory=lambda: os.environ.get("SMTP_USER", "").strip())
    smtp_password: str = field(default_factory=lambda: os.environ.get("SMTP_PASSWORD", "").strip())
    email_from: str = field(default_factory=lambda: os.environ.get("EMAIL_FROM", "").strip())
    relay_url: str = field(
        default_factory=lambda: os.environ.get(
            "NOVA_RELAY_URL",
            "https://ais-pre-vrb4e2see6rcd3v77qdzae-390378942324.asia-east1.run.app",
        ).strip().rstrip("/")
    )
    device_name: str = field(
        default_factory=lambda: os.environ.get("NOVA_DEVICE_NAME", os.environ.get("COMPUTERNAME", "Windows PC")).strip()
    )
    app_version: str = "1.0.0"
    is_windows: bool = field(default_factory=lambda: sys.platform == "win32")


def get_logger(name: str = "nova-windows") -> logging.Logger:
    logger = logging.getLogger(name)
    if logger.handlers:
        return logger
    logger.setLevel(logging.INFO)
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(logging.Formatter("%(message)s"))
    logger.addHandler(handler)
    try:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        fh = logging.FileHandler(LOG_DIR / "nova_windows.log", encoding="utf-8")
        fh.setFormatter(logging.Formatter("%(message)s"))
        logger.addHandler(fh)
    except OSError:
        pass
    logger.propagate = False
    return logger


def log_event(
    event: str,
    *,
    action: str | None = None,
    status: str | None = None,
    duration_ms: int | None = None,
    error_code: str | None = None,
    detail: str | None = None,
) -> None:
    """Emit structured JSON log strictly excluding API keys, passwords, tokens, and private text."""
    payload: dict[str, Any] = {
        "ts": datetime.now(timezone.utc).isoformat(),
        "scope": "nova-windows",
        "event": event,
    }
    if action:
        payload["action"] = action
    if status:
        payload["status"] = status
    if duration_ms is not None:
        payload["durationMs"] = duration_ms
    if error_code:
        payload["errorCode"] = str(error_code)[:120]
    if detail:
        payload["detail"] = str(detail)[:200]
    get_logger().info(json.dumps(payload, ensure_ascii=False))
