"""Automated tests for NOVA-WINDOWS-COMPANION covering local pairing code generation, backend registration, claiming, token refresh, WS auth, and system security."""

from __future__ import annotations

import asyncio
import json
import re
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
from loop_guard import LoopGuard, LoopGuardConfig
from pairing_client import PairingClient, generate_local_pairing_code
from pilot_stop import PilotStopSwitch
from screen_text import asks_for_secret, find_text
from system_control import (
    SystemController,
    build_maps_directions_url,
    build_maps_url,
    build_youtube_search_url,
    contains_tamil,
    is_safe_close_target,
    is_safe_hotkey,
    is_safe_launch_target,
    is_safe_web_url,
    resolve_authorized_path,
)
from websocket_client import CompanionWebSocketClient


class _MockCompanionPairingServer:
    """In-process mock implementing the exact companion-authoritative NOVA AI pairing API."""

    def __init__(self) -> None:
        self.requests: dict[str, dict] = {}
        self.code_to_id: dict[str, str] = {}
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

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}

                if self.path == "/api/companion/pair/request":
                    code = re.sub(r"[\s-]+", "", str(body.get("pairingCode") or "").strip())
                    if not re.match(r"^\d{6}$", code):
                        self._send(400, {"ok": False, "error": "Invalid pairingCode format"})
                        return
                    if code in parent.code_to_id:
                        self._send(409, {"ok": False, "error": "Already active"})
                        return
                    req_id = f"pr_mock_{len(parent.requests) + 1}"
                    poll_token = f"poll_secret_{len(parent.requests) + 1}"
                    parent.requests[req_id] = {
                        "requestId": req_id,
                        "pairingCode": code,
                        "pollToken": poll_token,
                        "approved": False,
                        "claimed": False,
                    }
                    parent.code_to_id[code] = req_id
                    self._send(
                        200,
                        {
                            "ok": True,
                            "requestId": req_id,
                            "pairingCode": code,
                            "pollToken": poll_token,
                            "expiresAt": "2099-01-01T00:00:00Z",
                        },
                    )
                    return

                if self.path == "/api/companion/pair/claim":
                    rec = parent.requests.get(str(body.get("requestId") or ""))
                    if not rec or rec["claimed"]:
                        self._send(410, {"ok": False, "state": "expired", "error": "Expired"})
                        return
                    if body.get("pollToken") != rec["pollToken"]:
                        self._send(401, {"ok": False, "state": "unauthorized", "error": "Invalid poll token"})
                        return
                    if not rec["approved"]:
                        self._send(200, {"ok": True, "state": "pending"})
                        return
                    rec["claimed"] = True
                    self._send(
                        200,
                        {
                            "ok": True,
                            "state": "approved",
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
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def approve(self, code: str) -> bool:
        req_id = self.code_to_id.get(re.sub(r"[\s-]+", "", code.strip()))
        if not req_id or req_id not in self.requests:
            return False
        self.requests[req_id]["approved"] = True
        return True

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

    def test_local_pairing_code_format_and_uniqueness(self) -> None:
        codes = {generate_local_pairing_code() for _ in range(50)}
        self.assertEqual(len(codes), 50)
        for code in codes:
            self.assertRegex(code, r"^\d{6}$")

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

        blocked = ctrl.execute_command({"commandId": "c1", "deviceId": "d1", "action": "run_shell", "params": {}})
        self.assertFalse(blocked["ok"])
        self.assertEqual(blocked["error"], "ACTION_NOT_ALLOWED")

        declined = ctrl.execute_command(
            {"commandId": "c2", "deviceId": "d1", "action": "send_email_confirmed", "permissionLevel": "sensitive", "params": {}}
        )
        self.assertFalse(declined["ok"])
        self.assertEqual(declined["status"], "Needs user confirmation")

        self.assertEqual(ctrl.find_app("Chrome open பண்ணு").name, "Google Chrome")
        self.assertEqual(ctrl.find_app("வாட்ஸ்அப் திற").name, "WhatsApp")

        ctrl.trigger_emergency_stop()
        stopped = ctrl.execute_command({"commandId": "c3", "deviceId": "d1", "action": "discover_apps", "params": {}})
        self.assertFalse(stopped["ok"])
        self.assertEqual(stopped["error"], "EMERGENCY_STOP_ACTIVE")

    def test_independent_permission_gates_and_privacy_defaults(self) -> None:
        self.assertFalse(self.config.allow_screen_capture)
        ctrl = SystemController(self.config, on_confirm_sensitive=lambda _t, _d: False)
        ctrl.update_permissions({
            "allowMouse": False,
            "allowKeyboard": True,
            "allowBrowserAutomation": False,
            "allowFileAccess": False,
        })
        mouse_blocked = ctrl.execute_command({"commandId": "p1", "deviceId": "d1", "action": "ui_click_element", "params": {"elementName": "OK"}})
        self.assertEqual(mouse_blocked["error"], "PERMISSION_DENIED_MOUSE")

        kbd_allowed_os_check = ctrl.execute_command({"commandId": "p2", "deviceId": "d1", "action": "type_text", "params": {"text": "Hello"}})
        self.assertNotEqual(kbd_allowed_os_check.get("error"), "PERMISSION_DENIED_KEYBOARD")

        br_blocked = ctrl.execute_command({"commandId": "p3", "deviceId": "d1", "action": "browser_read_page", "params": {}})
        self.assertEqual(br_blocked["error"], "PERMISSION_DENIED_BROWSER")

        file_blocked = ctrl.execute_command({"commandId": "p4", "deviceId": "d1", "action": "manage_files", "params": {"fileOperation": "list", "filePath": "Desktop"}})
        self.assertEqual(file_blocked["error"], "PERMISSION_DENIED_FILES")

        screen_state = ctrl.execute_command({"commandId": "p5", "deviceId": "d1", "action": "get_screen_state", "params": {"includeScreenshot": True}})
        self.assertTrue(screen_state["ok"])
        self.assertFalse(screen_state["result"]["screenshotIncluded"])

    def test_file_confinement_traversal_and_delete_confirmation(self) -> None:
        root = Path(self.tmp.name) / "Desktop"
        root.mkdir(parents=True, exist_ok=True)
        outside = Path(self.tmp.name) / "secret.txt"
        outside.write_text("top-secret", encoding="utf-8")

        # Traversal and outside absolute paths must be blocked
        self.assertIsNone(resolve_authorized_path("../../etc/passwd", [root])[0])
        self.assertIsNone(resolve_authorized_path(str(outside), [root])[0])
        link_path = root / "escape_link.txt"
        try:
            link_path.symlink_to(outside)
            self.assertIsNone(resolve_authorized_path(str(link_path), [root])[0])
        except OSError:
            pass

        ctrl = SystemController(
            self.config,
            on_confirm_sensitive=lambda _t, _d: False,
            allowed_file_roots=[root],
        )
        ctrl.update_permissions({"allowFileAccess": True})

        mk = ctrl.execute_command({"commandId": "f1", "deviceId": "d1", "action": "manage_files", "params": {"fileOperation": "create_folder", "filePath": "Desktop/NOVA_Test"}})
        self.assertTrue(mk["ok"])

        wr = ctrl.execute_command({"commandId": "f2", "deviceId": "d1", "action": "manage_files", "params": {"fileOperation": "write_text", "filePath": "Desktop/NOVA_Test/note.txt", "content": "வணக்கம் NOVA"}})
        self.assertTrue(wr["ok"])

        rd = ctrl.execute_command({"commandId": "f3", "deviceId": "d1", "action": "manage_files", "params": {"fileOperation": "read_text", "filePath": "Desktop/NOVA_Test/note.txt"}})
        self.assertTrue(rd["ok"])
        self.assertEqual(rd["result"]["content"], "வணக்கம் NOVA")

        ls = ctrl.execute_command({"commandId": "f4", "deviceId": "d1", "action": "manage_files", "params": {"fileOperation": "list", "filePath": "Desktop/NOVA_Test"}})
        self.assertTrue(ls["ok"])
        self.assertEqual(ls["result"]["entries"][0]["name"], "note.txt")

        # Delete MUST require explicit confirmation
        denied_del = ctrl.execute_command({"commandId": "f5", "deviceId": "d1", "action": "manage_files", "params": {"fileOperation": "delete", "filePath": "Desktop/NOVA_Test/note.txt"}})
        self.assertFalse(denied_del["ok"])
        self.assertEqual(denied_del["status"], "Needs user confirmation")
        self.assertTrue((root / "NOVA_Test" / "note.txt").exists())

        # Traversal via command is rejected cleanly
        trav = ctrl.execute_command({"commandId": "f6", "deviceId": "d1", "action": "manage_files", "params": {"fileOperation": "read_text", "filePath": "../secret.txt"}})
        self.assertFalse(trav["ok"])
        self.assertEqual(trav["error"], "PATH_DENIED")

    def test_system_actions_directions_and_youtube_authorization(self) -> None:
        self.assertIn("google.com/maps/dir/", build_maps_directions_url("Chennai", "Madurai"))
        self.assertIn("Chennai", build_maps_directions_url("Chennai", "Madurai"))

        ctrl = SystemController(self.config, on_confirm_sensitive=lambda _t, _d: False)
        bad_sys = ctrl.execute_command({"commandId": "s1", "deviceId": "d1", "action": "system_action", "params": {"systemAction": "format_disk"}})
        self.assertFalse(bad_sys["ok"])
        self.assertEqual(bad_sys["error"], "BLOCKED_SYSTEM_ACTION")

        lock_denied = ctrl.execute_command({"commandId": "s2", "deviceId": "d1", "action": "system_action", "params": {"systemAction": "lock_screen"}})
        self.assertFalse(lock_denied["ok"])
        self.assertEqual(lock_denied["status"], "Needs user confirmation")

        bad_settings = ctrl.execute_command({"commandId": "s3", "deviceId": "d1", "action": "system_action", "params": {"systemAction": "open_settings_page", "settingsPage": "registry_hack"}})
        self.assertFalse(bad_settings["ok"])
        self.assertEqual(bad_settings["error"], "INVALID_SETTINGS_PAGE")

        yt_unauth = ctrl.execute_command({"commandId": "y1", "deviceId": "d1", "action": "browser_youtube_play", "params": {"query": "Fa Fa song", "authorized": False}})
        self.assertFalse(yt_unauth["ok"])
        self.assertEqual(yt_unauth["status"], "Needs user confirmation")
        self.assertEqual(yt_unauth["error"], "PLAYBACK_NOT_AUTHORIZED")

    def test_full_companion_pairing_and_token_refresh_flow(self) -> None:
        mock = _MockCompanionPairingServer()
        mock.start()
        try:
            self.config.relay_url = mock.url
            client = PairingClient(self.config, auth_path=self.auth_path)

            # Companion generates its own local pairing code and registers it
            ok_code, local_code = client.ensure_pairing_code(force_new=True)
            self.assertTrue(ok_code)
            self.assertRegex(local_code, r"^\d{6}$")

            # Before user enters code in web app, claim returns pending
            state_before, _ = client.poll_pairing_approval()
            self.assertEqual(state_before, "pending")
            self.assertFalse(client.is_paired)

            # Wrong code cannot approve this companion
            wrong_code = "000000" if local_code != "000000" else "999999"
            self.assertFalse(mock.approve(wrong_code))

            # User enters matching companion code in web app & clicks Connect PC
            self.assertTrue(mock.approve(local_code))

            # Companion claims issued credentials once
            state_after, dev_id = client.poll_pairing_approval()
            self.assertEqual(state_after, "approved")
            self.assertEqual(dev_id, "win_mock_1234")
            self.assertTrue(client.is_paired)
            self.assertIsNone(client.pairing_code)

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

    def test_openultron_loop_guard(self) -> None:
        guard = LoopGuard(LoopGuardConfig(max_identical_calls=2, ping_pong_window=4, warn_before_block=True))
        # First two identical calls allowed
        self.assertFalse(guard.check_call("type_text", {"text": "abc"}).blocked)
        self.assertFalse(guard.check_call("type_text", {"text": "abc"}).blocked)
        # Third triggers warn-before-block
        warn_v = guard.check_call("type_text", {"text": "abc"})
        self.assertFalse(warn_v.blocked)
        self.assertTrue(warn_v.warned)
        # Fourth blocks
        block_v = guard.check_call("type_text", {"text": "abc"})
        self.assertTrue(block_v.blocked)
        # Reset clears state and detects A-B-A-B ping-pong with distinct params
        guard.reset()
        self.assertFalse(guard.check_call("focus_window", {"step": 1}).blocked)
        self.assertFalse(guard.check_call("click_button", {"step": 2}).blocked)
        self.assertFalse(guard.check_call("focus_window", {"step": 3}).blocked)
        pp_warn = guard.check_call("click_button", {"step": 4})
        self.assertTrue(pp_warn.warned)
        self.assertFalse(pp_warn.blocked)
        guard.check_call("focus_window", {"step": 5})
        pp_block = guard.check_call("click_button", {"step": 6})
        self.assertTrue(pp_block.blocked)

    def test_openultron_screen_text_secret_and_find_text(self) -> None:
        self.assertTrue(asks_for_secret("Enter password to continue"))
        self.assertTrue(asks_for_secret("Please enter your CVV"))
        self.assertTrue(asks_for_secret("உங்கள் கடவுச்சொல் உள்ளிடவும்"))
        self.assertTrue(asks_for_secret("कृपया पासवर्ड दर्ज करें"))
        self.assertFalse(asks_for_secret("Hello world, open Chrome"))
        sample_lines = [[["Save", 10, 20, 40, 16], ["Changes", 55, 20, 60, 16]]]
        hits = find_text(sample_lines, "the Save button")
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0][0], 30)

    def test_openultron_normalized_hotkeys_and_pilot_stop(self) -> None:
        for risky in ("f4+alt", "del+alt+ctrl", "shift+delete", "l+windows", "ctrl+alt+delete"):
            self.assertFalse(is_safe_hotkey(risky)[0], f"Expected risky hotkey to be blocked: {risky}")
        self.assertTrue(is_safe_hotkey("ctrl+c")[0])
        self.assertTrue(is_safe_hotkey("ctrl+shift+t")[0])
        sw = PilotStopSwitch()
        sw.start()
        sw.mark_cursor()
        self.assertFalse(sw.should_halt())
        sw.close()

    def test_openultron_system_status_loop_block_and_assets(self) -> None:
        self.assertTrue((ROOT / "OPENULTRON_NOTICE.md").is_file())
        self.assertTrue((ROOT / "ocr.ps1").is_file())
        ctrl = SystemController(self.config, on_confirm_sensitive=lambda _t, _d: False)
        status = ctrl.execute_command({"commandId": "st1", "deviceId": "d1", "action": "get_system_status", "params": {}})
        self.assertTrue(status["ok"])
        self.assertIn("osVersion", status["result"])
        self.assertIn("deviceName", status["result"])
        self.assertIn("psutilAvailable", status["result"])
        # Trigger LOOP_GUARD_BLOCKED on repeated identical non-read-only commands
        last_res: dict = {}
        ctrl_loop = SystemController(self.config, on_confirm_sensitive=lambda _t, _d: False)
        for idx in range(5):
            last_res = ctrl_loop.execute_command(
                {"commandId": f"lgm{idx}", "deviceId": "d1", "action": "type_text", "params": {"text": "repeat"}}
            )
        self.assertFalse(last_res["ok"])
        self.assertEqual(last_res["error"], "LOOP_GUARD_BLOCKED")


if __name__ == "__main__":
    unittest.main()
