"""Automated tests for NOVA-WINDOWS-COMPANION covering pairing, QR, DPAPI persistence, WS auth, and system security."""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from config import (
    CompanionConfig,
    http_to_ws_url,
    load_device_auth,
    save_device_auth,
)
from pairing_client import PairingClient, validate_qr_payload
from system_control import (
    SystemController,
    build_maps_url,
    build_youtube_search_url,
    contains_tamil,
    is_safe_close_target,
    is_safe_hotkey,
    is_safe_launch_target,
    is_safe_web_url,
)
from websocket_client import CompanionWebSocketClient


class _MockPairingServer:
    """In-process HTTP mock implementing the exact NOVA AI pairing API contract."""

    def __init__(self) -> None:
        self.pending: dict | None = {
            "sessionId": "ps_test_session_01",
            "pairingCode": "NOVA-8421-K9",
            "ownerEmail": "owner@example.com",
            "relayUrl": "",
            "expiresAt": "2099-01-01T00:00:00Z",
        }
        self.used = False
        self.refresh_calls = 0

        parent = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: object) -> None:
                return

            def _send(self, code: int, payload: dict) -> None:
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:  # noqa: N802
                if self.path == "/api/companion/pair/pending":
                    self._send(200, {"ok": True, "pending": parent.pending if not parent.used else None})
                    return
                self._send(404, {"ok": False, "error": "Not found"})

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}

                if self.path == "/api/companion/pair/confirm":
                    if not parent.pending or body.get("sessionId") != parent.pending["sessionId"]:
                        self._send(410, {"ok": False, "error": "Expired"})
                        return
                    if parent.used:
                        self._send(409, {"ok": False, "error": "Already used"})
                        return
                    if body.get("pairingCode") != parent.pending["pairingCode"]:
                        self._send(403, {"ok": False, "error": "Code mismatch"})
                        return
                    parent.used = True
                    self._send(
                        200,
                        {
                            "ok": True,
                            "deviceId": "win_mock_1234",
                            "ownerEmail": "owner@example.com",
                            "accessToken": "tok_initial_valid",
                            "accessTokenExpiresAt": "2099-01-01T00:00:00Z",
                            "refreshToken": "ref_secret_token_99999",
                        },
                    )
                    return

                if self.path == "/api/companion/token/refresh":
                    parent.refresh_calls += 1
                    if body.get("deviceId") == "win_mock_1234" and body.get("refreshToken") == "ref_secret_token_99999":
                        self._send(
                            200,
                            {
                                "ok": True,
                                "accessToken": "tok_refreshed_valid",
                                "accessTokenExpiresAt": "2099-01-01T00:00:00Z",
                            },
                        )
                        return
                    self._send(401, {"ok": False, "error": "Revoked"})
                    return

                self._send(404, {"ok": False, "error": "Not found"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.pending["relayUrl"] = self.url
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def start(self) -> None:
        self.thread.start()

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()


class CompanionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.auth_path = Path(self.tmp.name) / "device_auth.json"
        self.config = CompanionConfig(
            relay_url="https://example.test",
            app_url="https://example.test",
            device_name="TEST-WIN11-PC",
            os_version="Windows 11",
            is_windows=False,
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_ws_url_conversion(self) -> None:
        self.assertEqual(http_to_ws_url("https://nova.example.com"), "wss://nova.example.com/api/companion/ws")
        self.assertEqual(http_to_ws_url("http://127.0.0.1:3000/"), "ws://127.0.0.1:3000/api/companion/ws")

    def test_auth_persistence_roundtrip(self) -> None:
        payload = {"deviceId": "win_abc", "refreshToken": "ref_123", "ownerEmail": "a@b.com"}
        save_device_auth(payload, self.auth_path)
        loaded = load_device_auth(self.auth_path)
        self.assertEqual(loaded, payload)

    def test_qr_validation(self) -> None:
        ok, err = validate_qr_payload(
            json.dumps(
                {
                    "v": 1,
                    "type": "nova_pair",
                    "sessionId": "ps_1234",
                    "pairingCode": "NOVA-1234-AB",
                    "relayUrl": "https://nova.example.com",
                    "expiresAt": "2099-01-01T00:00:00Z",
                }
            )
        )
        self.assertIsNotNone(ok)
        self.assertEqual(err, "ok")

        bad_json, _ = validate_qr_payload("{invalid")
        self.assertIsNone(bad_json)

        bad_type, _ = validate_qr_payload(json.dumps({"type": "wrong", "sessionId": "s1", "pairingCode": "c1"}))
        self.assertIsNone(bad_type)

        expired, msg = validate_qr_payload(
            json.dumps(
                {
                    "type": "nova_pair",
                    "sessionId": "ps_old",
                    "pairingCode": "NOVA-0000-AA",
                    "expiresAt": "2020-01-01T00:00:00Z",
                }
            )
        )
        self.assertIsNone(expired)
        self.assertIn("expired", msg.lower())

    def test_system_security_guardrails(self) -> None:
        self.assertFalse(is_safe_launch_target("powershell.exe -enc AAA")[0])
        self.assertFalse(is_safe_launch_target("cmd /c dir")[0])
        self.assertFalse(is_safe_launch_target("notepad.exe & calc.exe")[0])
        self.assertTrue(is_safe_launch_target("notepad.exe")[0])
        self.assertTrue(is_safe_launch_target("ms-settings:bluetooth")[0])
        self.assertFalse(is_safe_close_target("explorer.exe")[0])
        self.assertFalse(is_safe_close_target("MsMpEng.exe")[0])
        self.assertTrue(is_safe_close_target("chrome.exe")[0])
        self.assertFalse(is_safe_hotkey("ctrl+alt+del")[0])
        self.assertFalse(is_safe_hotkey("alt+f4")[0])
        self.assertTrue(is_safe_hotkey("ctrl+c")[0])
        self.assertFalse(is_safe_web_url("javascript:alert(1)")[0])
        self.assertTrue(is_safe_web_url("https://www.google.com")[0])
        self.assertTrue(contains_tamil("வணக்கம்"))
        self.assertIn("satellite", build_maps_url("Chennai", satellite=True))
        self.assertIn("youtube.com", build_youtube_search_url("Fa Fa"))

    def test_system_controller_allowlist_confirmation_and_stop(self) -> None:
        ctrl = SystemController(self.config, on_confirm_sensitive=lambda _t, _d: False)

        # Unlisted action must be rejected
        blocked = ctrl.execute_command({"commandId": "c1", "deviceId": "d1", "action": "run_shell", "params": {}})
        self.assertFalse(blocked["ok"])
        self.assertEqual(blocked["error"], "ACTION_NOT_ALLOWED")

        # Sensitive action declined by user must NOT execute
        declined = ctrl.execute_command(
            {"commandId": "c2", "deviceId": "d1", "action": "send_email_confirmed", "permissionLevel": "sensitive", "params": {}}
        )
        self.assertFalse(declined["ok"])
        self.assertEqual(declined["status"], "Needs user confirmation")

        # App discovery with Tamil alias works
        self.assertEqual(ctrl.find_app("Chrome open பண்ணு").name, "Google Chrome")
        self.assertEqual(ctrl.find_app("வாட்ஸ்அப் திற").name, "WhatsApp")

        # Emergency stop halts subsequent commands
        ctrl.trigger_emergency_stop()
        stopped = ctrl.execute_command({"commandId": "c3", "deviceId": "d1", "action": "discover_apps", "params": {}})
        self.assertFalse(stopped["ok"])
        self.assertEqual(stopped["error"], "EMERGENCY_STOP_ACTIVE")

    def test_full_pairing_and_token_refresh_flow(self) -> None:
        mock = _MockPairingServer()
        mock.start()
        try:
            self.config.relay_url = mock.url
            client = PairingClient(self.config, auth_path=self.auth_path)

            # Auto-detect pending request
            pending = client.fetch_pending_pairing()
            self.assertIsNotNone(pending)
            self.assertEqual(pending["pairingCode"], "NOVA-8421-K9")

            # Mismatched code rejected
            ok_bad, _ = client.confirm_pairing({**pending, "pairingCode": "NOVA-0000-XX"})
            self.assertFalse(ok_bad)

            # Matching code accepted and persisted
            ok_good, dev_id = client.confirm_pairing(pending)
            self.assertTrue(ok_good)
            self.assertEqual(dev_id, "win_mock_1234")
            self.assertTrue(client.is_paired)

            # Replay rejected (409)
            ok_replay, _ = client.confirm_pairing(pending)
            self.assertFalse(ok_replay)

            # Token refresh matches exact accessTokenExpiresAt response field
            ok_ref, new_tok, should_unpair = client.refresh_access_token()
            self.assertTrue(ok_ref)
            self.assertEqual(new_tok, "tok_refreshed_valid")
            self.assertFalse(should_unpair)
            self.assertEqual(mock.refresh_calls, 1)
        finally:
            mock.stop()

    def test_websocket_auth_handshake_and_command_roundtrip(self) -> None:
        try:
            import websockets
        except ImportError:
            self.skipTest("websockets package not installed in this Python environment")

        async def _run() -> None:
            received_auth: dict = {}
            received_result: dict = {}
            received_pong: dict = {}

            async def server_handler(ws: object) -> None:
                auth_msg = json.loads(await ws.recv())  # type: ignore[attr-defined]
                received_auth.update(auth_msg)
                if auth_msg.get("type") != "auth" or auth_msg.get("accessToken") != "tok_ws_ok":
                    await ws.send(json.dumps({"type": "auth_error", "error": "Unauthorized"}))  # type: ignore[attr-defined]
                    return
                await ws.send(
                    json.dumps(
                        {
                            "type": "auth_ok",
                            "deviceId": "win_ws_test",
                            "ownerEmail": "owner@example.com",
                            "permissions": {
                                "allowMouseKeyboard": True,
                                "allowBrowserAutomation": True,
                                "allowScreenCapture": False,
                            },
                        }
                    )
                )  # type: ignore[attr-defined]
                await ws.send(json.dumps({"type": "ping", "ts": 12345}))  # type: ignore[attr-defined]
                received_pong.update(json.loads(await ws.recv()))  # type: ignore[attr-defined]
                await ws.send(
                    json.dumps(
                        {
                            "type": "command",
                            "command": {
                                "commandId": "cmd_ws_1",
                                "deviceId": "win_ws_test",
                                "action": "discover_apps",
                                "targetApp": "",
                                "params": {},
                                "permissionLevel": "normal",
                                "timeoutMs": 10000,
                            },
                        }
                    )
                )  # type: ignore[attr-defined]
                received_result.update(json.loads(await ws.recv()))  # type: ignore[attr-defined]
                await ws.send(json.dumps({"type": "disconnected", "reason": "Test complete"}))  # type: ignore[attr-defined]

            async with websockets.serve(server_handler, "127.0.0.1", 0) as srv:
                port = srv.sockets[0].getsockname()[1]
                cfg = CompanionConfig(relay_url=f"http://127.0.0.1:{port}", is_windows=False)
                save_device_auth(
                    {
                        "deviceId": "win_ws_test",
                        "ownerEmail": "owner@example.com",
                        "refreshToken": "ref_ws",
                        "accessToken": "tok_ws_ok",
                        "accessTokenExpiresAt": "2099-01-01T00:00:00Z",
                        "relayUrl": cfg.relay_url,
                    },
                    self.auth_path,
                )
                pairing = PairingClient(cfg, auth_path=self.auth_path)
                system = SystemController(cfg)
                statuses: list[str] = []
                ws_client = CompanionWebSocketClient(
                    cfg,
                    pairing,
                    system,
                    on_status=lambda s, _e: statuses.append(s),
                )
                ws_client.start()
                for _ in range(40):
                    if received_result:
                        break
                    await asyncio.sleep(0.1)
                ws_client.shutdown()

            self.assertEqual(received_auth.get("type"), "auth")
            self.assertEqual(received_auth.get("accessToken"), "tok_ws_ok")
            self.assertEqual(received_pong.get("type"), "pong")
            self.assertEqual(received_result.get("type"), "command_result")
            self.assertEqual(received_result.get("commandId"), "cmd_ws_1")
            self.assertTrue(received_result.get("ok"))
            self.assertIn("Connected", statuses)

        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()
