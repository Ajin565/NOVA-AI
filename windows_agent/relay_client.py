"""Secure outbound WebSocket relay client for NOVA AI Windows Desktop Companion."""

from __future__ import annotations

import asyncio
import json
import os
import platform
import secrets
import ssl
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

from .agent_engine import NovaWindowsAgentEngine
from .config import AgentConfig, log_event
from .protocol import CompanionCommand, CompanionResponse


def _auth_store_path() -> Path:
    if os.name == "nt":
        base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
        return Path(base) / "NovaCompanion" / "device_auth.json"
    return Path.home() / ".nova_companion" / "device_auth.json"


def _protect_secret(data: bytes) -> bytes:
    """Encrypt secret blob with Windows DPAPI when running on Windows."""
    if os.name == "nt":
        try:
            import win32crypt  # type: ignore

            return win32crypt.CryptProtectData(data, "NovaAICompanion", None, None, None, 0)
        except Exception:
            pass
    return data


def _unprotect_secret(data: bytes) -> bytes:
    if os.name == "nt":
        try:
            import win32crypt  # type: ignore

            _, plain = win32crypt.CryptUnprotectData(data, None, None, None, 0)
            return plain
        except Exception:
            pass
    return data


def save_device_auth(payload: dict[str, str]) -> None:
    path = _auth_store_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(payload).encode("utf-8")
    blob = _protect_secret(raw)
    path.write_bytes(blob)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def load_device_auth() -> dict[str, str] | None:
    path = _auth_store_path()
    if not path.exists():
        return None
    try:
        raw = _unprotect_secret(path.read_bytes())
        parsed = json.loads(raw.decode("utf-8"))
        if isinstance(parsed, dict) and parsed.get("deviceId") and parsed.get("refreshToken"):
            return {k: str(v) for k, v in parsed.items()}
    except Exception:
        return None
    return None


def clear_device_auth() -> None:
    path = _auth_store_path()
    try:
        if path.exists():
            path.unlink()
    except OSError:
        pass


def http_json_post(url: str, body: dict[str, Any], timeout: float = 15.0) -> tuple[int, dict[str, Any]]:
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    ctx = ssl.create_default_context() if url.startswith("https://") else None
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        try:
            payload = json.loads(err.read().decode("utf-8"))
        except Exception:
            payload = {"ok": False, "error": f"HTTP {err.code}"}
        return err.code, payload
    except Exception as exc:
        return 0, {"ok": False, "error": str(exc)}


def http_json_get(url: str, timeout: float = 10.0) -> tuple[int, dict[str, Any]]:
    req = urllib.request.Request(
        url,
        headers={"Accept": "application/json", "Cache-Control": "no-store"},
        method="GET",
    )
    ctx = ssl.create_default_context() if url.startswith("https://") else None
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        try:
            payload = json.loads(err.read().decode("utf-8"))
        except Exception:
            payload = {"ok": False, "error": f"HTTP {err.code}"}
        return err.code, payload
    except Exception as exc:
        return 0, {"ok": False, "error": str(exc)}


def http_to_ws_url(base_url: str, path: str = "/api/companion/ws") -> str:
    clean = base_url.rstrip("/")
    if clean.startswith("https://"):
        return "wss://" + clean[len("https://") :] + path
    if clean.startswith("http://"):
        return "ws://" + clean[len("http://") :] + path
    return "wss://" + clean + path


StatusListener = Callable[[str, str | None], None]
_SAFE_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def generate_local_pairing_code() -> str:
    """Generate a cryptographically secure pairing code locally on the Windows PC."""
    digits = "".join(str(secrets.randbelow(10)) for _ in range(4))
    suffix = "".join(secrets.choice(_SAFE_CODE_CHARS) for _ in range(2))
    return f"NOVA-{digits}-{suffix}"


class NovaRelayClient:
    """Maintains an outbound encrypted authenticated WebSocket to the NOVA AI relay."""

    def __init__(
        self,
        config: AgentConfig | None = None,
        engine: NovaWindowsAgentEngine | None = None,
        on_status: StatusListener | None = None,
    ) -> None:
        self.config = config or AgentConfig()
        self.engine = engine or NovaWindowsAgentEngine(self.config)
        self.on_status = on_status

        self.status = "Disconnected"
        self.last_error: str | None = None
        self.pairing_code: str | None = None
        self.pairing_expires_at: str | None = None
        self.device_id: str | None = None
        self.owner_email: str | None = None
        self._pairing_poll_active = False

        self._stop_requested = threading.Event()
        self._thread: threading.Thread | None = None
        self._active_ws: Any = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._auth: dict[str, str] | None = load_device_auth()
        if self._auth:
            self.device_id = self._auth.get("deviceId")
            self.owner_email = self._auth.get("ownerEmail")

    def _set_status(self, status: str, error: str | None = None) -> None:
        self.status = status
        self.last_error = error
        if self.on_status:
            try:
                self.on_status(status, error)
            except Exception:
                pass

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop_requested.clear()
        self._thread = threading.Thread(target=self._run_loop_thread, name="nova-relay", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_requested.set()
        self.engine.trigger_emergency_stop()
        if self._loop and self._active_ws:
            try:
                asyncio.run_coroutine_threadsafe(self._active_ws.close(), self._loop)
            except Exception:
                pass
        self._set_status("Disconnected", None)

    def unpair(self) -> None:
        clear_device_auth()
        self._auth = None
        self.device_id = None
        self.owner_email = None
        self.pairing_code = None
        self.stop()

    def reconnect(self) -> None:
        """Reconnect outbound WebSocket without discarding pairing credentials."""
        self.stop()
        time.sleep(0.25)
        self.start()

    def _capabilities(self) -> list[str]:
        return [
            "discover_apps",
            "open_app",
            "close_app",
            "switch_window",
            "window_action",
            "mouse_action",
            "keyboard_action",
            "type_text",
            "open_and_type",
            "browser_navigate",
            "browser_maps",
            "browser_youtube_play",
            "get_screen_state",
            "write_in_app",
            "compose_email",
        ]

    def request_new_pairing_code(self) -> tuple[bool, str]:
        """Generate a secure pairing code locally on this Windows PC and register it with NOVA AI."""
        url = f"{self.config.relay_url}/api/companion/pair/request"
        last_err = "Could not register pairing code with NOVA AI relay."
        for _ in range(3):
            local_code = generate_local_pairing_code()
            code, data = http_json_post(
                url,
                {
                    "pairingCode": local_code,
                    "deviceName": self.config.device_name,
                    "osVersion": f"{platform.system()} {platform.release()}",
                    "appVersion": self.config.app_version,
                    "capabilities": self._capabilities(),
                },
            )
            if code == 200 and data.get("ok") and data.get("requestId") and data.get("pollToken"):
                self.pairing_code = local_code
                self.pairing_expires_at = str(data.get("expiresAt") or "")
                self._set_status("Authentication required", f"Pairing code {self.pairing_code} ready.")
                log_event("pairing_code_issued", status="waiting_approval")

                req_id = str(data["requestId"])
                poll_token = str(data["pollToken"])
                self._pairing_poll_active = True
                threading.Thread(
                    target=self._poll_pair_approval,
                    args=(req_id, poll_token),
                    name="nova-pair-poll",
                    daemon=True,
                ).start()
                return True, self.pairing_code
            if code == 409:
                continue
            last_err = str(data.get("error") or f"Could not reach relay (HTTP {code}).")
            break

        self._set_status("Execution failed", last_err)
        return False, last_err

    def _poll_pair_approval(self, request_id: str, poll_token: str) -> None:
        url = f"{self.config.relay_url}/api/companion/pair/claim"
        for _ in range(200):  # ~10 minutes at 3s intervals
            if self._stop_requested.is_set():
                return
            code, data = http_json_post(url, {"requestId": request_id, "pollToken": poll_token})
            state = data.get("state")
            if state == "approved" and data.get("deviceId") and data.get("refreshToken"):
                self._auth = {
                    "deviceId": str(data["deviceId"]),
                    "ownerEmail": str(data.get("ownerEmail") or ""),
                    "refreshToken": str(data["refreshToken"]),
                    "accessToken": str(data.get("accessToken") or ""),
                    "accessTokenExpiresAt": str(data.get("accessTokenExpiresAt") or ""),
                }
                self.device_id = self._auth["deviceId"]
                self.owner_email = self._auth["ownerEmail"]
                self.pairing_code = None
                self._pairing_poll_active = False
                save_device_auth(self._auth)
                log_event("device_paired", status="approved", detail=self.device_id)
                self._set_status("Connecting", None)
                return
            if state in {"expired", "unauthorized"} or code in {401, 410}:
                self.pairing_code = None
                self._pairing_poll_active = False
                self._set_status("Authentication required", str(data.get("error") or "Pairing expired."))
                return
            time.sleep(3.0)
        self._pairing_poll_active = False

    def _refresh_access_token(self) -> str | None:
        if not self._auth or not self._auth.get("deviceId") or not self._auth.get("refreshToken"):
            return None
        url = f"{self.config.relay_url}/api/companion/token/refresh"
        code, data = http_json_post(
            url,
            {
                "deviceId": self._auth["deviceId"],
                "refreshToken": self._auth["refreshToken"],
            },
        )
        if code == 200 and data.get("ok") and data.get("accessToken"):
            self._auth["accessToken"] = str(data["accessToken"])
            self._auth["accessTokenExpiresAt"] = str(data.get("accessTokenExpiresAt") or "")
            save_device_auth(self._auth)
            return self._auth["accessToken"]
        if code == 401:
            # Revoked on server
            clear_device_auth()
            self._auth = None
            self.device_id = None
            self._set_status("Authentication required", "Device unpaired. Generate a new pairing code.")
            return None
        return None

    def _run_loop_thread(self) -> None:
        self._loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self._loop)
        try:
            self._loop.run_until_complete(self._connect_forever())
        finally:
            self._loop.close()

    async def _connect_forever(self) -> None:
        import websockets  # type: ignore

        backoff = 1.0
        while not self._stop_requested.is_set():
            if not self._auth:
                if not self.pairing_code and not self._pairing_poll_active:
                    await asyncio.to_thread(self.request_new_pairing_code)
                await asyncio.sleep(2.5)
                continue

            self._set_status("Connecting", None)
            access_token = self._refresh_access_token()
            if not access_token:
                await asyncio.sleep(min(backoff, 20.0))
                backoff = min(backoff * 1.8, 30.0)
                continue

            ws_url = http_to_ws_url(self.config.relay_url)
            try:
                async with websockets.connect(
                    ws_url,
                    ping_interval=20,
                    ping_timeout=20,
                    max_size=2 * 1024 * 1024,
                ) as ws:
                    self._active_ws = ws
                    await ws.send(json.dumps({"type": "auth", "accessToken": access_token}))
                    auth_reply = json.loads(await asyncio.wait_for(ws.recv(), timeout=10.0))
                    if auth_reply.get("type") != "auth_ok":
                        err = str(auth_reply.get("error") or "Authentication rejected.")
                        self._set_status("Authentication required", err)
                        await asyncio.sleep(3.0)
                        continue

                    if isinstance(auth_reply.get("permissions"), dict):
                        self.engine.update_permissions(auth_reply["permissions"])
                    self.owner_email = str(auth_reply.get("ownerEmail") or self.owner_email or "")
                    backoff = 1.0
                    self._set_status("Connected", None)
                    log_event("relay_connected", status="Connected", detail=self.device_id)

                    async for raw in ws:
                        if self._stop_requested.is_set():
                            break
                        try:
                            msg = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        await self._handle_relay_message(ws, msg)

            except Exception as exc:
                self._active_ws = None
                if self._stop_requested.is_set():
                    break
                log_event("relay_disconnected", status="Disconnected", error_code=type(exc).__name__)
                self._set_status("Disconnected", f"Reconnecting ({type(exc).__name__})...")
                await asyncio.sleep(backoff)
                backoff = min(backoff * 1.8, 30.0)

        self._active_ws = None
        self._set_status("Disconnected", None)

    async def _handle_relay_message(self, ws: Any, msg: dict[str, Any]) -> None:
        mtype = str(msg.get("type") or "")
        if mtype == "ping":
            await ws.send(
                json.dumps(
                    {
                        "type": "pong",
                        "ts": msg.get("ts"),
                        "permissions": self.engine.permissions,
                    }
                )
            )
            return

        if mtype == "permissions_update" and isinstance(msg.get("permissions"), dict):
            self.engine.update_permissions(msg["permissions"])
            return

        if mtype == "emergency_stop":
            self.engine.trigger_emergency_stop()
            await ws.send(json.dumps({"type": "status_update", "status": "Connected"}))
            return

        if mtype == "disconnected":
            self._set_status("Disconnected", str(msg.get("reason") or "Disconnected by owner."))
            await ws.close()
            return

        if mtype == "command" and isinstance(msg.get("command"), dict):
            cmd, err = CompanionCommand.from_payload(msg["command"], expected_device_id=self.device_id)
            if not cmd:
                bad_resp = CompanionResponse(
                    command_id=str(msg["command"].get("commandId") or "unknown"),
                    device_id=self.device_id or "unknown",
                    status="Failed",
                    ok=False,
                    summary=err,
                    error=err,
                    verification_status="rejected_validation",
                    verified=False,
                )
                await ws.send(json.dumps(bad_resp.to_message()))
                return

            self._set_status("Execution busy", f"Running {cmd.action}...")
            started = time.monotonic()
            # Run synchronous desktop automation off the asyncio event loop so heartbeats & emergency_stop remain instant!
            result = await asyncio.to_thread(self.engine.execute, cmd.action, cmd.params)
            duration_ms = int((time.monotonic() - started) * 1000)

            ok = bool(result.get("ok"))
            status_label = str(result.get("status") or ("Completed and verified" if ok else "Failed"))
            resp = CompanionResponse(
                command_id=cmd.command_id,
                device_id=self.device_id or cmd.device_id,
                status=status_label,
                ok=ok,
                summary=str(result.get("summary") or ""),
                result=result,
                error=None if ok else str(result.get("error") or result.get("summary") or "Execution failed"),
                verification_status=str(result.get("verificationStatus") or ("verified" if result.get("verified") else "unverified")),
                verified=bool(result.get("verified")),
                duration_ms=duration_ms,
            )
            await ws.send(json.dumps(resp.to_message()))
            self._set_status("Connected" if ok else "Execution failed", None if ok else resp.error)
