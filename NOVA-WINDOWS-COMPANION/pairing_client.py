"""Companion-authoritative pairing client for NOVA AI Windows Companion.

Workflow (Windows Companion is the ONLY source of the pairing code):
  1. Generate a cryptographically secure local 6-digit pairing code using Python `secrets`.
  2. Register it with the backend via POST /api/companion/pair/request.
  3. Display that pairing code in the Windows system tray menu for the user to copy.
  4. Poll POST /api/companion/pair/claim using the secret pollToken until the user enters
     the code in NOVA AI and clicks "Connect PC".
  5. Persist issued device credentials securely using Windows DPAPI (or chmod 600 on POSIX).
  6. Refresh the 15-minute WS access token via POST /api/companion/token/refresh.
"""

from __future__ import annotations

import json
import secrets
import threading
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from config import (
    COMPANION_CAPABILITIES,
    CompanionConfig,
    clear_device_auth,
    load_device_auth,
    log_event,
    normalize_relay_url,
    save_device_auth,
)

def generate_local_pairing_code() -> str:
    """Generate a unique cryptographically secure 6-digit numeric pairing code on the Windows PC."""
    return "".join(str(secrets.randbelow(10)) for _ in range(6))


def http_json_post(url: str, payload: dict[str, Any], timeout: float = 12.0) -> tuple[int, dict[str, Any]]:
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Cache-Control": "no-store",
            "User-Agent": "NOVA-AI-Windows-Companion/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        try:
            body = json.loads(exc.read().decode("utf-8", errors="replace"))
        except Exception:
            body = {"ok": False, "error": f"HTTP {exc.code}"}
        return exc.code, body
    except Exception as exc:
        return 0, {"ok": False, "error": str(exc)}


def _is_token_expiring_soon(expires_at_iso: str, margin_seconds: int = 90) -> bool:
    if not expires_at_iso:
        return True
    try:
        dt = datetime.fromisoformat(expires_at_iso.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        remaining = (dt - datetime.now(timezone.utc)).total_seconds()
        return remaining <= margin_seconds
    except ValueError:
        return True


def format_seconds_remaining(expires_at_iso: str) -> int:
    if not expires_at_iso:
        return 0
    try:
        dt = datetime.fromisoformat(expires_at_iso.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return max(0, int((dt - datetime.now(timezone.utc)).total_seconds()))
    except ValueError:
        return 0


class PairingClient:
    """Owns local pairing code generation, backend registration, approval claiming, DPAPI storage, and token refresh."""

    def __init__(self, config: CompanionConfig, auth_path: Path | None = None) -> None:
        self.config = config
        self._auth_path = auth_path
        self._lock = threading.Lock()
        self._auth: dict[str, str] | None = load_device_auth(auth_path)

        self.pairing_code: str | None = None
        self.pairing_expires_at: str | None = None
        self._request_id: str | None = None
        self._poll_token: str | None = None

        if self._auth and self._auth.get("relayUrl"):
            self.config.relay_url = normalize_relay_url(self._auth["relayUrl"])

    @property
    def is_paired(self) -> bool:
        with self._lock:
            return bool(self._auth and self._auth.get("deviceId") and self._auth.get("refreshToken"))

    @property
    def device_id(self) -> str | None:
        with self._lock:
            return self._auth.get("deviceId") if self._auth else None

    @property
    def owner_email(self) -> str | None:
        with self._lock:
            return self._auth.get("ownerEmail") if self._auth else None

    def has_active_pairing_code(self) -> bool:
        with self._lock:
            if not self.pairing_code or not self._request_id or not self._poll_token:
                return False
            return format_seconds_remaining(self.pairing_expires_at or "") > 10

    def get_pairing_snapshot(self) -> dict[str, str | int | None]:
        with self._lock:
            return {
                "pairingCode": self.pairing_code,
                "expiresAt": self.pairing_expires_at,
                "secondsLeft": format_seconds_remaining(self.pairing_expires_at or "") if self.pairing_expires_at else 0,
            }

    def clear_pairing_code(self) -> None:
        with self._lock:
            self.pairing_code = None
            self.pairing_expires_at = None
            self._request_id = None
            self._poll_token = None

    def clear_auth(self) -> None:
        with self._lock:
            self._auth = None
            self.pairing_code = None
            self.pairing_expires_at = None
            self._request_id = None
            self._poll_token = None
            clear_device_auth(self._auth_path)
        log_event("device_unpaired", status="Disconnected")

    def ensure_pairing_code(self, force_new: bool = False) -> tuple[bool, str]:
        """Generate a local pairing code on this Windows PC and register it with the backend."""
        if not force_new and self.has_active_pairing_code():
            return True, str(self.pairing_code)

        url = f"{self.config.relay_url}/api/companion/pair/request"
        last_error = "Could not register pairing code with NOVA AI backend."
        for _ in range(3):
            local_code = generate_local_pairing_code()
            status_code, data = http_json_post(
                url,
                {
                    "pairingCode": local_code,
                    "deviceName": self.config.device_name,
                    "osVersion": self.config.os_version,
                    "appVersion": self.config.app_version,
                    "capabilities": COMPANION_CAPABILITIES,
                },
                timeout=12.0,
            )
            if status_code == 200 and data.get("ok") and data.get("requestId") and data.get("pollToken"):
                with self._lock:
                    self.pairing_code = local_code
                    self.pairing_expires_at = str(data.get("expiresAt") or "")
                    self._request_id = str(data["requestId"])
                    self._poll_token = str(data["pollToken"])
                log_event("pairing_code_registered", status="waiting_approval")
                return True, local_code
            if status_code == 409:
                # Rare collision; regenerate locally and retry
                continue
            last_error = str(data.get("error") or f"Could not reach NOVA AI backend (HTTP {status_code}).")
            break

        # Never fabricate a fake/offline code — surface real backend error truthfully
        with self._lock:
            self.pairing_code = None
            self.pairing_expires_at = None
            self._request_id = None
            self._poll_token = None
        log_event("pairing_code_register_failed", status="error", detail=last_error, level="WARN")
        return False, last_error

    def poll_pairing_approval(self) -> tuple[str, str]:
        """Poll POST /api/companion/pair/claim once.

        Returns (state, detail) where state is 'approved' | 'pending' | 'expired' | 'unauthorized' | 'error'.
        """
        with self._lock:
            req_id = self._request_id
            poll_token = self._poll_token
            relay_url = self.config.relay_url

        if not req_id or not poll_token:
            return "expired", "No active pairing request."

        url = f"{relay_url}/api/companion/pair/claim"
        code, data = http_json_post(url, {"requestId": req_id, "pollToken": poll_token}, timeout=10.0)
        if code == 0:
            return "error", str(data.get("error") or "Network error reaching NOVA AI backend.")

        state = str(data.get("state") or "")
        if state == "approved" and data.get("deviceId") and data.get("refreshToken") and data.get("accessToken"):
            auth_record = {
                "deviceId": str(data["deviceId"]),
                "ownerEmail": str(data.get("ownerEmail") or ""),
                "refreshToken": str(data["refreshToken"]),
                "accessToken": str(data["accessToken"]),
                "accessTokenExpiresAt": str(data.get("accessTokenExpiresAt") or ""),
                "relayUrl": relay_url,
                "pairedAt": datetime.now(timezone.utc).isoformat(),
            }
            with self._lock:
                self._auth = auth_record
                self.pairing_code = None
                self.pairing_expires_at = None
                self._request_id = None
                self._poll_token = None
            save_device_auth(auth_record, self._auth_path)
            log_event("device_paired", status="approved", detail=auth_record["deviceId"])
            return "approved", auth_record["deviceId"]

        if state in ("expired", "unauthorized") or code in (401, 410):
            self.clear_pairing_code()
            return state or "expired", str(data.get("error") or "Pairing code expired. Generate a new code.")

        return "pending", ""

    def refresh_access_token(self) -> tuple[bool, str, bool]:
        """Refresh the 15-minute WS access token using POST /api/companion/token/refresh.

        Returns (ok, token_or_error, should_unpair).
        """
        with self._lock:
            if not self._auth:
                return False, "Device is not paired.", True
            device_id = self._auth.get("deviceId", "")
            refresh_token = self._auth.get("refreshToken", "")
            relay_url = normalize_relay_url(self._auth.get("relayUrl") or self.config.relay_url)

        url = f"{relay_url}/api/companion/token/refresh"
        status_code, data = http_json_post(
            url,
            {"deviceId": device_id, "refreshToken": refresh_token},
            timeout=10.0,
        )
        if status_code == 401:
            err = str(data.get("error") or "Device was unpaired. Enter the new tray pairing code in NOVA AI.")
            self.clear_auth()
            log_event("token_refresh_revoked", status="unpaired", detail=err, level="WARN")
            return False, err, True
        if status_code != 200 or not data.get("ok") or not data.get("accessToken"):
            err = str(data.get("error") or f"Could not refresh access token (HTTP {status_code}).")
            return False, err, False

        new_token = str(data["accessToken"])
        new_expiry = str(data.get("accessTokenExpiresAt") or "")
        with self._lock:
            if self._auth:
                self._auth["accessToken"] = new_token
                self._auth["accessTokenExpiresAt"] = new_expiry
                save_device_auth(self._auth, self._auth_path)
        return True, new_token, False

    def get_access_token(self, force_refresh: bool = False) -> tuple[bool, str, bool]:
        """Return a valid short-lived access token, refreshing automatically when expiring."""
        with self._lock:
            if not self._auth:
                return False, "Device is not paired.", True
            token = self._auth.get("accessToken", "")
            expires_at = self._auth.get("accessTokenExpiresAt", "")

        if force_refresh or not token or _is_token_expiring_soon(expires_at):
            return self.refresh_access_token()
        return True, token, False
