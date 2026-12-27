"""Authenticated outbound WebSocket client for the existing NOVA AI backend relay.

Exact WebSocket protocol (server.ts /api/companion/ws):
  1. Connect to wss://<relay>/api/companion/ws
  2. Immediately send {"type": "auth", "accessToken": "<15-min token>"}
  3. Receive {"type": "auth_ok", "deviceId", "ownerEmail", "permissions", "serverTime"}
     (status becomes "Connected" ONLY after verified auth_ok!)
  4. Respond to {"type": "ping"} with {"type": "pong", "permissions": {...}}
  5. Execute {"type": "command", "command": {...}} via SystemController and reply {"type": "command_result", ...}
  6. Handle {"type": "emergency_stop"}, {"type": "permissions_update"}, {"type": "disconnected"}
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
from typing import Any, Callable

from config import CompanionConfig, http_to_ws_url, log_event
from pairing_client import PairingClient
from system_control import SystemController

StatusCallback = Callable[[str, str | None], None]
PendingPairingCallback = Callable[[dict[str, Any]], None]


class CompanionWebSocketClient:
    """Maintains pairing auto-detection, token refresh, authenticated WS connection, and auto-reconnect."""

    def __init__(
        self,
        config: CompanionConfig,
        pairing_client: PairingClient,
        system_controller: SystemController,
        on_status: StatusCallback | None = None,
        on_pending_pairing: PendingPairingCallback | None = None,
    ) -> None:
        self.config = config
        self.pairing = pairing_client
        self.system = system_controller
        self.on_status = on_status
        self.on_pending_pairing = on_pending_pairing

        self.status: str = "Disconnected"
        self.last_error: str | None = None
        self.pending_pairing: dict[str, Any] | None = None

        self._stop_event = threading.Event()
        self._pause_event = threading.Event()  # Manual Disconnect (keeps pairing creds)
        self._thread: threading.Thread | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._ws: Any = None
        self._connected_flag = threading.Event()

    @property
    def is_connected(self) -> bool:
        return self._connected_flag.is_set()

    def _set_status(self, status: str, error: str | None = None) -> None:
        self.status = status
        self.last_error = error
        if self.on_status:
            try:
                self.on_status(status, error)
            except Exception:
                pass

    def start(self) -> None:
        """Start (or resume) background pairing auto-detection and WebSocket connection loop."""
        self._pause_event.clear()
        self._stop_event.clear()
        self.system.clear_emergency_stop()
        if self._thread and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._thread_main, name="nova-companion-ws", daemon=True)
        self._thread.start()

    def disconnect(self) -> None:
        """Disconnect live WebSocket while preserving pairing credentials for easy Reconnect."""
        self._pause_event.set()
        self._connected_flag.clear()
        self.system.trigger_emergency_stop()
        self._close_active_ws()
        self._set_status("Disconnected", None)

    def unpair_and_disconnect(self) -> None:
        """Clear saved device credentials, close WebSocket, and return to Waiting for Pairing."""
        self.pairing.clear_auth()
        self.pairing.reset_session_prompts()
        self.pending_pairing = None
        self._connected_flag.clear()
        self.system.trigger_emergency_stop()
        self._close_active_ws()
        self._set_status("Disconnected", "Device unpaired. Click Connect Windows in NOVA AI to pair again.")

    def reconnect(self) -> None:
        """Force immediate clean reconnection."""
        self._close_active_ws()
        self._pause_event.clear()
        self._stop_event.clear()
        self.system.clear_emergency_stop()
        if not (self._thread and self._thread.is_alive()):
            self.start()

    def shutdown(self) -> None:
        """Stop background loop completely (called on Exit)."""
        self._stop_event.set()
        self._pause_event.set()
        self._connected_flag.clear()
        self.system.trigger_emergency_stop()
        self._close_active_ws()

    def approve_pairing_and_connect(self, pending: dict[str, Any]) -> tuple[bool, str]:
        """Approve a detected pairing request and immediately connect via authenticated WebSocket."""
        ok, info = self.pairing.confirm_pairing(pending)
        if not ok:
            self._set_status("Authentication required", info)
            return False, info
        self.pending_pairing = None
        self._set_status("Connecting", None)
        self.start()
        return True, info

    def check_pairing_now(self) -> dict[str, Any] | None:
        """Immediately query backend for pending pairing request."""
        pending = self.pairing.fetch_pending_pairing()
        self.pending_pairing = pending
        return pending

    def _close_active_ws(self) -> None:
        loop = self._loop
        ws = self._ws
        if loop and ws:
            try:
                asyncio.run_coroutine_threadsafe(ws.close(), loop)
            except Exception:
                pass

    def _thread_main(self) -> None:
        self._loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self._loop)
        try:
            self._loop.run_until_complete(self._run_forever())
        finally:
            try:
                self._loop.close()
            except Exception:
                pass
            self._loop = None

    async def _run_forever(self) -> None:
        try:
            import websockets
        except ImportError:
            self._set_status("Execution failed", "Missing dependency 'websockets'. Run pip install -r requirements.txt.")
            return

        backoff = self.config.reconnect_min_sec

        while not self._stop_event.is_set():
            if self._pause_event.is_set():
                await asyncio.sleep(0.5)
                continue

            # Step 1: If unpaired, automatically detect pending web-initiated pairing requests
            if not self.pairing.is_paired:
                self._connected_flag.clear()
                self._set_status("Waiting for pairing", None)
                pending = await asyncio.to_thread(self.pairing.fetch_pending_pairing)
                self.pending_pairing = pending
                if pending:
                    sid = str(pending.get("sessionId") or "")
                    if self.pairing.should_notify_session(sid):
                        self.pairing.mark_session_notified(sid)
                        if self.on_pending_pairing:
                            try:
                                self.on_pending_pairing(pending)
                            except Exception:
                                pass
                await asyncio.sleep(self.config.poll_interval_sec)
                continue

            # Step 2: Obtain valid short-lived access token
            self._set_status("Connecting", None)
            ok_tok, token_or_err, should_unpair = await asyncio.to_thread(self.pairing.get_access_token, False)
            if not ok_tok:
                if should_unpair:
                    self._set_status("Authentication required", token_or_err)
                else:
                    self._set_status("Disconnected", token_or_err)
                await asyncio.sleep(min(backoff, self.config.reconnect_max_sec))
                backoff = min(backoff * 1.7, self.config.reconnect_max_sec)
                continue

            # Step 3: Open outbound authenticated WebSocket
            ws_url = http_to_ws_url(self.config.relay_url, "/api/companion/ws")
            try:
                async with websockets.connect(
                    ws_url,
                    open_timeout=12,
                    ping_interval=None,  # Application-level ping/pong managed by relay
                    max_size=2 * 1024 * 1024,
                ) as ws:
                    self._ws = ws
                    # First frame MUST be {"type": "auth", "accessToken": "..."} within 8s
                    await ws.send(json.dumps({"type": "auth", "accessToken": token_or_err}))

                    auth_raw = await asyncio.wait_for(ws.recv(), timeout=8.0)
                    auth_msg = json.loads(auth_raw) if isinstance(auth_raw, str) else {}
                    if auth_msg.get("type") != "auth_ok":
                        err = str(auth_msg.get("error") or "WebSocket authentication rejected.")
                        log_event("ws_auth_rejected", status="auth_error", detail=err, level="WARN")
                        # Try refreshing access token once on next loop
                        await asyncio.to_thread(self.pairing.get_access_token, True)
                        self._set_status("Authentication required", err)
                        await asyncio.sleep(backoff)
                        backoff = min(backoff * 1.7, self.config.reconnect_max_sec)
                        continue

                    # Sync permissions received from backend
                    if isinstance(auth_msg.get("permissions"), dict):
                        self.system.update_permissions(auth_msg["permissions"])

                    backoff = self.config.reconnect_min_sec
                    self._connected_flag.set()
                    self.system.clear_emergency_stop()
                    self._set_status("Connected", None)
                    log_event("ws_connected", status="Connected", detail=str(auth_msg.get("deviceId") or ""))

                    hb_task = asyncio.create_task(self._heartbeat_loop(ws))
                    try:
                        async for raw_frame in ws:
                            if self._stop_event.is_set() or self._pause_event.is_set():
                                break
                            await self._handle_message(ws, raw_frame)
                    finally:
                        hb_task.cancel()
                        try:
                            await hb_task
                        except (asyncio.CancelledError, Exception):
                            pass

            except asyncio.CancelledError:
                break
            except Exception as exc:
                self._connected_flag.clear()
                self._ws = None
                if not self._stop_event.is_set() and not self._pause_event.is_set():
                    msg = str(exc) or "Connection interrupted."
                    log_event("ws_disconnected", status="reconnecting", detail=msg, level="WARN")
                    self._set_status("Disconnected", f"Reconnecting... ({msg[:90]})")
                    await asyncio.sleep(backoff)
                    backoff = min(backoff * 1.7, self.config.reconnect_max_sec)
            finally:
                self._connected_flag.clear()
                self._ws = None

        self._set_status("Disconnected", None)

    async def _heartbeat_loop(self, ws: Any) -> None:
        while not self._stop_event.is_set() and not self._pause_event.is_set():
            await asyncio.sleep(self.config.heartbeat_interval_sec)
            try:
                await ws.send(
                    json.dumps(
                        {
                            "type": "heartbeat",
                            "ts": int(time.time() * 1000),
                            "permissions": self.config.permissions_dict(),
                        }
                    )
                )
            except Exception:
                return

    async def _handle_message(self, ws: Any, raw_frame: Any) -> None:
        try:
            msg = json.loads(raw_frame) if isinstance(raw_frame, str) else json.loads(raw_frame.decode("utf-8"))
        except Exception:
            return
        msg_type = str(msg.get("type") or "")

        if msg_type == "ping":
            await ws.send(
                json.dumps(
                    {
                        "type": "pong",
                        "ts": msg.get("ts") or int(time.time() * 1000),
                        "permissions": self.config.permissions_dict(),
                    }
                )
            )
            return

        if msg_type == "permissions_update":
            if isinstance(msg.get("permissions"), dict):
                self.system.update_permissions(msg["permissions"])
                log_event("permissions_updated", status="ok", detail=json.dumps(self.config.permissions_dict()))
            return

        if msg_type == "emergency_stop":
            self.system.trigger_emergency_stop()
            await ws.send(json.dumps({"type": "status_update", "status": "Connected"}))
            return

        if msg_type == "disconnected":
            reason = str(msg.get("reason") or "Disconnected by owner.")
            if "unpair" in reason.lower():
                self.pairing.clear_auth()
                self.pairing.reset_session_prompts()
                self._set_status("Disconnected", reason)
            else:
                self._pause_event.set()
                self._set_status("Disconnected", reason)
            await ws.close()
            return

        if msg_type == "command" and isinstance(msg.get("command"), dict):
            cmd = msg["command"]
            expected_device_id = self.pairing.device_id
            if expected_device_id and cmd.get("deviceId") != expected_device_id:
                await ws.send(
                    json.dumps(
                        {
                            "type": "command_result",
                            "commandId": str(cmd.get("commandId") or ""),
                            "deviceId": expected_device_id,
                            "ok": False,
                            "status": "Failed",
                            "summary": "Command rejected: device ID mismatch.",
                            "error": "DEVICE_MISMATCH",
                            "verificationStatus": "rejected_device_id",
                            "verified": False,
                            "executedAt": "",
                            "durationMs": 0,
                        }
                    )
                )
                return

            # Run command off the event loop so heartbeats keep flowing
            asyncio.create_task(self._execute_and_reply(ws, cmd))

    async def _execute_and_reply(self, ws: Any, command: dict[str, Any]) -> None:
        result = await asyncio.to_thread(self.system.execute_command, command)
        try:
            await ws.send(json.dumps(result))
        except Exception as exc:
            log_event("command_result_send_failed", status="error", detail=str(exc), level="ERROR")
