"""Automated unit and localhost HTTP bridge integration tests for NOVA Windows Agent."""

from __future__ import annotations

import json
import threading
import unittest
import urllib.error
import urllib.request

from windows_agent.agent_engine import NovaWindowsAgentEngine
from windows_agent.app_discovery import WindowsAppDiscovery
from windows_agent.bridge_server import create_bridge_server
from windows_agent.config import AgentConfig
from windows_agent.content_writer import detect_target_language
from windows_agent.email_service import EmailService
from windows_agent.input_engine import choose_typing_strategy, contains_tamil
from windows_agent.security import (
    is_safe_close_target,
    is_safe_hotkey,
    is_safe_launch_target,
    is_valid_email_address,
    verify_bearer_token,
)


class WindowsAgentCoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.config = AgentConfig(
            port=0,
            pairing_token="test-secret-pairing-token-1234567890",
            is_windows=False,
            allow_screen_upload=False,
        )
        self.discovery = WindowsAppDiscovery(is_windows=False)
        self.engine = NovaWindowsAgentEngine(self.config, discovery=self.discovery)

    def test_app_discovery_tamil_and_english_aliases(self) -> None:
        self.assertEqual(self.discovery.find_app("Chrome open பண்ணு").name, "Google Chrome")
        self.assertEqual(self.discovery.find_app("Open Notepad").name, "Notepad")
        self.assertEqual(self.discovery.find_app("வாட்ஸ்அப் திற").name, "WhatsApp")
        self.assertEqual(self.discovery.find_app("Switch to Word").name, "Microsoft Word")
        bt = self.discovery.find_app("Open Settings and go to Bluetooth")
        self.assertIsNotNone(bt)
        self.assertEqual(bt.launch_target, "ms-settings:bluetooth")

    def test_tamil_unicode_detection_and_typing_strategy(self) -> None:
        self.assertTrue(contains_tamil("வணக்கம், இது ஒரு சோதனை."))
        self.assertFalse(contains_tamil("Hello world"))
        self.assertEqual(choose_typing_strategy("வணக்கம்"), "clipboard_unicode_paste")
        self.assertEqual(choose_typing_strategy("Hello"), "ascii_direct")
        self.assertEqual(detect_target_language("ஒரு விடுப்பு கடிதம் எழுது"), "ta")
        self.assertEqual(detect_target_language("Write a leave letter"), "en")
        self.assertEqual(detect_target_language("Write a leave letter", "ta"), "ta")

    def test_security_guardrails(self) -> None:
        self.assertFalse(is_safe_close_target("explorer.exe")[0])
        self.assertFalse(is_safe_close_target("MsMpEng.exe")[0])
        self.assertTrue(is_safe_close_target("chrome.exe")[0])
        self.assertFalse(is_safe_launch_target("powershell -EncodedCommand AAA")[0])
        self.assertFalse(is_safe_launch_target("regedit.exe")[0])
        self.assertTrue(is_safe_launch_target("notepad.exe")[0])
        self.assertFalse(is_safe_hotkey("ctrl+alt+del")[0])
        self.assertFalse(is_safe_hotkey("alt+f4")[0])
        self.assertTrue(is_safe_hotkey("ctrl+c")[0])
        self.assertTrue(is_valid_email_address("manager@example.com"))
        self.assertFalse(is_valid_email_address("not-an-email"))
        self.assertTrue(verify_bearer_token("Bearer test-secret-pairing-token-1234567890", self.config.pairing_token))
        self.assertFalse(verify_bearer_token("Bearer wrong", self.config.pairing_token))

    def test_email_composition_requires_explicit_confirmation(self) -> None:
        svc = EmailService(self.config)
        bad = svc.compose_email(recipient="bad", subject="Hi", body="Hello")
        self.assertFalse(bad["ok"])

        draft = svc.compose_email(
            recipient="manager@example.com",
            subject="Leave Request",
            body="Requesting leave tomorrow.",
            open_client_draft=False,
        )
        self.assertTrue(draft["ok"])
        self.assertEqual(draft["status"], "Needs user confirmation")
        cfm_id = draft["pendingEmail"]["confirmationId"]

        # Cancel path confirms nothing was sent
        cancelled = svc.send_confirmed_email(cfm_id, approved=False)
        self.assertTrue(cancelled["ok"])
        self.assertIn("Nothing was sent", cancelled["summary"])

        # Re-use must fail cleanly
        again = svc.send_confirmed_email(cfm_id, approved=True)
        self.assertFalse(again["ok"])

    def test_engine_blocks_unlisted_and_sensitive_actions(self) -> None:
        blocked = self.engine.execute("run_arbitrary_shell", {"cmd": "dir"})
        self.assertFalse(blocked["ok"])

        confirm = self.engine.execute(
            "compose_email",
            {"recipient": "a@b.com", "subject": "Hi", "body": "Body", "autoSend": True},
        )
        self.assertEqual(confirm["status"], "Needs user confirmation")

        # Duplicate guard test
        first = self.engine.execute("discover_apps", {})
        second = self.engine.execute("discover_apps", {})
        self.assertTrue(first["ok"])
        self.assertTrue(second.get("deduplicated"))

    def test_localhost_bridge_auth_and_execute(self) -> None:
        server = create_bridge_server(self.config, self.engine)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            # 1. Public health check works
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=4) as resp:
                health = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(health["ok"])
                self.assertEqual(health["service"], "nova-windows-agent")

            # 2. Protected /execute rejects missing token
            req_unauth = urllib.request.Request(
                f"http://127.0.0.1:{port}/execute",
                data=json.dumps({"action": "discover_apps"}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req_unauth, timeout=4)
            self.assertEqual(ctx.exception.code, 401)

            # 3. Protected /execute accepts valid token
            req_ok = urllib.request.Request(
                f"http://127.0.0.1:{port}/execute",
                data=json.dumps({"action": "discover_apps"}).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {self.config.pairing_token}",
                },
                method="POST",
            )
            with urllib.request.urlopen(req_ok, timeout=4) as resp:
                body = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(body["ok"])
                self.assertGreater(len(body["apps"]), 5)
        finally:
            server.shutdown()
            server.server_close()

    def test_structured_protocol_validation(self) -> None:
        from windows_agent.protocol import CompanionCommand, CompanionResponse

        cmd, err = CompanionCommand.from_payload(
            {
                "commandId": "cmd_123",
                "deviceId": "win_abc",
                "action": "open_and_type",
                "targetApp": "Notepad",
                "params": {"appName": "Notepad", "text": "Hello"},
                "permissionLevel": "normal",
                "timeoutMs": 999999,
            },
            expected_device_id="win_abc",
        )
        self.assertIsNotNone(cmd)
        self.assertEqual(err, "ok")
        self.assertEqual(cmd.timeout_ms, 60000)

        # Wrong device ID must be rejected
        bad_dev, _ = CompanionCommand.from_payload(
            {"commandId": "cmd_1", "deviceId": "win_other", "action": "open_app"},
            expected_device_id="win_abc",
        )
        self.assertIsNone(bad_dev)

        # Unlisted action must be rejected
        bad_act, _ = CompanionCommand.from_payload(
            {"commandId": "cmd_2", "deviceId": "win_abc", "action": "format_drive"},
            expected_device_id="win_abc",
        )
        self.assertIsNone(bad_act)

        resp = CompanionResponse(
            command_id="cmd_123",
            device_id="win_abc",
            status="Completed and verified",
            ok=True,
            summary="Verified text in Notepad.",
            verified=True,
            verification_status="verified_readback",
        ).to_message()
        self.assertEqual(resp["type"], "command_result")
        self.assertTrue(resp["verified"])

    def test_browser_helpers_permissions_and_emergency_stop(self) -> None:
        from windows_agent.browser_automation import build_maps_url, build_youtube_search_url
        from windows_agent.relay_client import http_to_ws_url

        self.assertIn("Chennai+Airport", build_maps_url("Chennai Airport", satellite=True))
        self.assertIn("Fa+Fa+song", build_youtube_search_url("Fa Fa song"))
        self.assertEqual(
            http_to_ws_url("https://example.run.app"),
            "wss://example.run.app/api/companion/ws",
        )

        # Pausing mouse/keyboard must block input commands honestly
        self.engine.update_permissions({"allowMouseKeyboard": False})
        blocked_input = self.engine.execute("open_and_type", {"appName": "Notepad", "text": "Hello"})
        self.assertFalse(blocked_input["ok"])
        self.assertEqual(blocked_input["status"], "Waiting for permission")

        # Pausing browser automation must block maps/youtube honestly
        self.engine.update_permissions({"allowBrowserAutomation": False})
        blocked_browser = self.engine.execute("browser_maps", {"query": "Chennai Airport", "satellite": True})
        self.assertFalse(blocked_browser["ok"])
        self.assertEqual(blocked_browser["status"], "Waiting for permission")

        # Emergency stop sets cancellation event cleanly
        stop_res = self.engine.execute("emergency_stop", {})
        self.assertTrue(stop_res["ok"])
        self.assertTrue(self.engine.stop_event.is_set())

    def test_web_initiated_qr_validation_and_dismissal(self) -> None:
        from windows_agent.relay_client import NovaRelayClient

        client = NovaRelayClient(config=self.config, engine=self.engine)

        # Invalid JSON QR payload must be rejected cleanly
        ok_bad_json, msg_bad_json = client.pair_from_qr_payload("{not-json")
        self.assertFalse(ok_bad_json)
        self.assertIn("Invalid QR payload", msg_bad_json)

        # Wrong payload type must be rejected cleanly
        ok_wrong_type, msg_wrong_type = client.pair_from_qr_payload(json.dumps({"type": "other", "sessionId": "s1"}))
        self.assertFalse(ok_wrong_type)
        self.assertIn("not a NOVA AI pairing request", msg_wrong_type)

        # Missing pairingCode/sessionId must be rejected cleanly
        ok_missing, msg_missing = client.pair_from_qr_payload(json.dumps({"type": "nova_pair", "sessionId": "s1"}))
        self.assertFalse(ok_missing)
        self.assertIn("Missing sessionId or pairingCode", msg_missing)

        # Dismissing a pending session tracks its ID cleanly
        client.dismiss_pending_pairing("pair_sess_123")
        self.assertIn("pair_sess_123", client._dismissed_session_ids)


if __name__ == "__main__":
    unittest.main()
