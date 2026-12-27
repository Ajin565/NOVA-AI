"""Structured command and response protocol between NOVA AI relay and Windows Companion."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from .security import ALLOWED_ACTIONS

SENSITIVE_PROTOCOL_ACTIONS = frozenset(
    {
        "send_email",
        "delete_file",
        "install_software",
        "purchase",
        "share_private_info",
        "irreversible_action",
    }
)


@dataclass
class CompanionCommand:
    command_id: str
    device_id: str
    action: str
    target_app: str = ""
    params: dict[str, Any] = field(default_factory=dict)
    permission_level: str = "normal"
    timeout_ms: int = 25000
    issued_at: str = ""

    @classmethod
    def from_payload(cls, raw: dict[str, Any], expected_device_id: str | None = None) -> tuple["CompanionCommand | None", str]:
        if not isinstance(raw, dict):
            return None, "Command payload must be a JSON object."

        command_id = str(raw.get("commandId") or "").strip()
        device_id = str(raw.get("deviceId") or "").strip()
        action = str(raw.get("action") or "").strip()
        target_app = str(raw.get("targetApp") or "").strip()[:160]
        params = raw.get("params") if isinstance(raw.get("params"), dict) else {}
        permission_level = str(raw.get("permissionLevel") or "normal").strip().lower()
        issued_at = str(raw.get("issuedAt") or datetime.now(timezone.utc).isoformat())

        try:
            timeout_ms = int(raw.get("timeoutMs", 25000))
        except (TypeError, ValueError):
            timeout_ms = 25000
        timeout_ms = max(3000, min(60000, timeout_ms))

        if not command_id or len(command_id) > 128:
            return None, "Missing or invalid commandId."
        if expected_device_id and device_id and device_id != expected_device_id:
            return None, "Command deviceId does not match authenticated device."
        if not action or action not in ALLOWED_ACTIONS:
            return None, f"Action '{action}' is not in the allowlist."
        if permission_level not in {"normal", "sensitive"}:
            permission_level = "sensitive" if action in SENSITIVE_PROTOCOL_ACTIONS else "normal"

        return (
            cls(
                command_id=command_id,
                device_id=device_id or (expected_device_id or ""),
                action=action,
                target_app=target_app,
                params=params,
                permission_level=permission_level,
                timeout_ms=timeout_ms,
                issued_at=issued_at,
            ),
            "ok",
        )


@dataclass
class CompanionResponse:
    command_id: str
    device_id: str
    status: str
    ok: bool
    summary: str
    result: Any = None
    error: str | None = None
    verification_status: str = "unverified"
    verified: bool = False
    executed_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    duration_ms: int = 0

    def to_message(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "type": "command_result",
            "commandId": self.command_id,
            "deviceId": self.device_id,
            "status": self.status,
            "ok": self.ok,
            "summary": self.summary,
            "result": self.result,
            "verificationStatus": self.verification_status,
            "verified": self.verified,
            "executedAt": self.executed_at,
            "durationMs": self.duration_ms,
        }
        if self.error:
            payload["error"] = self.error
        return payload
