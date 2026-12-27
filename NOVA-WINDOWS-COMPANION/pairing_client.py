"""Automatic web-initiated & QR pairing client matching the exact NOVA AI backend API.

Exact backend endpoints used (zero invented routes):
  - GET  /api/companion/pair/pending
  - POST /api/companion/pair/confirm
  - POST /api/companion/token/refresh
"""

from __future__ import annotations

import json
import threading
import time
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


def http_json_get(url: str, timeout: float = 8.0) -> tuple[int, dict[str, Any]]:
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/json",
            "Cache-Control": "no-store",
            "User-Agent": "NOVA-AI-Windows-Companion/1.0",
        },
        method="GET",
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


def validate_qr_payload(raw_payload: str) -> tuple[dict[str, Any] | None, str]:
    """Validate a NOVA AI pairing QR payload JSON strictly."""
    text = (raw_payload or "").strip()
    if not text:
        return None, "QR payload is empty."
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        return None, f"Invalid QR payload JSON: {exc}"
    if not isinstance(data, dict):
        return None, "QR payload must be a JSON object."
    if data.get("type") != "nova_pair":
        return None, "QR payload is not a NOVA AI pairing request."
    session_id = str(data.get("sessionId") or "").strip()
    pairing_code = str(data.get("pairingCode") or "").strip()
    if len(session_id) < 4 or len(pairing_code) < 4:
        return None, "QR payload is missing sessionId or pairingCode."
    relay_url = str(data.get("relayUrl") or "").strip()
    if relay_url and not relay_url.startswith(("https://", "http://")):
        return None, "QR payload contains an invalid relayUrl."
    expires_at = str(data.get("expiresAt") or "").strip()
    if expires_at:
        try:
            exp_dt = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
            if exp_dt.tzinfo is None:
                exp_dt = exp_dt.replace(tzinfo=timezone.utc)
            if exp_dt <= datetime.now(timezone.utc):
                return None, "Pairing QR code has expired. Click Connect Windows in NOVA AI for a new code."
        except ValueError:
            pass
    return {
        "v": int(data.get("v") or 1),
        "type": "nova_pair",
        "sessionId": session_id,
        "pairingCode": pairing_code,
        "relayUrl": relay_url.rstrip("/") if relay_url else "",
        "expiresAt": expires_at,
    }, "ok"


def decode_qr_from_image(image_path: str | Path) -> tuple[str | None, str]:
    """Decode a QR code image file if optional QR libraries (pyzbar/cv2) are installed."""
    path = Path(image_path)
    if not path.is_file():
        return None, f"QR image file not found: {path}"
    try:
        from PIL import Image
        from pyzbar.pyzbar import decode as zbar_decode

        img = Image.open(path)
        decoded = zbar_decode(img)
        if decoded:
            return decoded[0].data.decode("utf-8", errors="replace"), "ok"
        return None, "No QR code found in the selected image."
    except ImportError:
        pass
    try:
        import cv2

        img = cv2.imread(str(path))
        if img is None:
            return None, "Could not open image file."
        detector = cv2.QRCodeDetector()
        text, _pts, _ = detector.detectAndDecode(img)
        if text:
            return text, "ok"
        return None, "No QR code found in the selected image."
    except ImportError:
        return (
            None,
            "QR image decoding requires optional package 'pyzbar' or 'opencv-python'. "
            "You can still approve automatically detected pairing requests or paste the QR JSON.",
        )
    except Exception as exc:
        return None, f"Could not decode QR image: {exc}"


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


class PairingClient:
    """Manages pending pairing detection, code/QR confirmation, DPAPI auth persistence, and token refresh."""

    def __init__(self, config: CompanionConfig, auth_path: Path | None = None) -> None:
        self.config = config
        self._auth_path = auth_path
        self._lock = threading.Lock()
        self._auth: dict[str, str] | None = load_device_auth(auth_path)
        self._notified_sessions: set[str] = set()
        self._dismissed_sessions: set[str] = set()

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

    def get_auth_snapshot(self) -> dict[str, str] | None:
        with self._lock:
            return dict(self._auth) if self._auth else None

    def clear_auth(self) -> None:
        with self._lock:
            self._auth = None
            clear_device_auth(self._auth_path)
        log_event("device_unpaired", status="Disconnected")

    def mark_session_notified(self, session_id: str) -> None:
        with self._lock:
            self._notified_sessions.add(session_id)

    def should_notify_session(self, session_id: str) -> bool:
        with self._lock:
            return (
                bool(session_id)
                and session_id not in self._notified_sessions
                and session_id not in self._dismissed_sessions
            )

    def dismiss_session(self, session_id: str) -> None:
        with self._lock:
            self._dismissed_sessions.add(session_id)
            self._notified_sessions.add(session_id)

    def reset_session_prompts(self) -> None:
        with self._lock:
            self._notified_sessions.clear()
            self._dismissed_sessions.clear()

    def fetch_pending_pairing(self) -> dict[str, Any] | None:
        """Query GET /api/companion/pair/pending to detect active web-initiated pairing."""
        url = f"{self.config.relay_url}/api/companion/pair/pending"
        code, body = http_json_get(url, timeout=8.0)
        if code != 200 or not body.get("ok"):
            return None
        pending = body.get("pending")
        if (
            isinstance(pending, dict)
            and pending.get("sessionId")
            and pending.get("pairingCode")
        ):
            return pending
        return None

    def confirm_pairing(self, pending: dict[str, Any]) -> tuple[bool, str]:
        """Confirm pairing via POST /api/companion/pair/confirm and save credentials securely."""
        session_id = str(pending.get("sessionId") or "").strip()
        pairing_code = str(pending.get("pairingCode") or "").strip()
        relay_url = str(pending.get("relayUrl") or self.config.relay_url).strip()
        if not session_id or not pairing_code:
            return False, "Missing sessionId or pairingCode."

        if relay_url.startswith(("https://", "http://")):
            self.config.relay_url = normalize_relay_url(relay_url)
            self.config.persist_settings()

        url = f"{self.config.relay_url}/api/companion/pair/confirm"
        status_code, data = http_json_post(
            url,
            {
                "sessionId": session_id,
                "pairingCode": pairing_code,
                "deviceName": self.config.device_name,
                "osVersion": self.config.os_version,
                "appVersion": self.config.app_version,
                "capabilities": COMPANION_CAPABILITIES,
            },
            timeout=12.0,
        )
        if status_code != 200 or not data.get("ok") or not data.get("refreshToken") or not data.get("accessToken"):
            err = str(data.get("error") or f"Pairing verification failed (HTTP {status_code}).")
            log_event("pair_confirm_failed", status="error", detail=err, level="WARN")
            return False, err

        auth_record = {
            "deviceId": str(data["deviceId"]),
            "ownerEmail": str(data.get("ownerEmail") or ""),
            "refreshToken": str(data["refreshToken"]),
            "accessToken": str(data["accessToken"]),
            "accessTokenExpiresAt": str(data.get("accessTokenExpiresAt") or ""),
            "relayUrl": self.config.relay_url,
            "pairedAt": datetime.now(timezone.utc).isoformat(),
        }
        with self._lock:
            self._auth = auth_record
            self._notified_sessions.add(session_id)
        save_device_auth(auth_record, self._auth_path)
        log_event("pair_confirmed", status="ok", detail=auth_record["deviceId"])
        return True, auth_record["deviceId"]

    def pair_from_qr_payload(self, raw_payload: str) -> tuple[bool, str]:
        """Validate a NOVA AI QR JSON payload and approve pairing with the backend."""
        parsed, err = validate_qr_payload(raw_payload)
        if parsed is None:
            return False, err
        return self.confirm_pairing(parsed)

    def pair_from_qr_image(self, image_path: str | Path) -> tuple[bool, str]:
        raw_text, err = decode_qr_from_image(image_path)
        if raw_text is None:
            return False, err
        return self.pair_from_qr_payload(raw_text)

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
            err = str(data.get("error") or "Pairing revoked by owner. Please reconnect from NOVA AI.")
            self.clear_auth()
            log_event("token_refresh_revoked", status="unpaired", detail=err, level="WARN")
            return False, err, True
        if status_code != 200 or not data.get("ok") or not data.get("accessToken"):
            err = str(data.get("error") or f"Could not refresh access token (HTTP {status_code}).")
            return False, err, False

        new_token = str(data["accessToken"])
        # Note exact backend response key: accessTokenExpiresAt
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
