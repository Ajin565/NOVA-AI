"""Modular Windows Agent execution coordinator with retry, dedup, and verification."""

from __future__ import annotations

import hashlib
import json
import threading
import time
from typing import Any

from .app_discovery import WindowsAppDiscovery
from .browser_automation import WindowsBrowserAutomation
from .config import AgentConfig, log_event
from .content_writer import ContentWriter
from .email_service import EmailService
from .input_engine import WindowsInputEngine
from .security import check_confirmation_required, validate_action_name
from .window_control import WindowsWindowController
from .screen_observer import WindowsScreenObserver


class NovaWindowsAgentEngine:
    """Routes validated actions to real Windows execution modules with recovery and dedup."""

    def __init__(
        self,
        config: AgentConfig | None = None,
        *,
        discovery: WindowsAppDiscovery | None = None,
        window_ctrl: WindowsWindowController | None = None,
        input_engine: WindowsInputEngine | None = None,
        screen_observer: WindowsScreenObserver | None = None,
        email_service: EmailService | None = None,
        browser: WindowsBrowserAutomation | None = None,
    ) -> None:
        self.config = config or AgentConfig()
        self.discovery = discovery or WindowsAppDiscovery(is_windows=self.config.is_windows)
        self.window_ctrl = window_ctrl or WindowsWindowController(
            discovery=self.discovery, is_windows=self.config.is_windows
        )
        self.input_engine = input_engine or WindowsInputEngine(is_windows=self.config.is_windows)
        self.screen_observer = screen_observer or WindowsScreenObserver(
            is_windows=self.config.is_windows, allow_screenshot=self.config.allow_screen_upload
        )
        self.browser = browser or WindowsBrowserAutomation(is_windows=self.config.is_windows)
        self.content_writer = ContentWriter(self.config, self.window_ctrl, self.input_engine)
        self.email_service = email_service or EmailService(self.config)
        self.stop_event = threading.Event()
        self.permissions: dict[str, bool] = {
            "allowMouseKeyboard": True,
            "allowBrowserAutomation": True,
            "allowScreenCapture": self.config.allow_screen_upload,
        }
        self._recent_actions: dict[str, tuple[float, dict[str, Any]]] = {}

    def trigger_emergency_stop(self) -> None:
        """Immediately signal active multi-step automation to halt."""
        self.stop_event.set()
        log_event("emergency_stop_triggered", status="stopped")

    def clear_emergency_stop(self) -> None:
        self.stop_event.clear()

    def update_permissions(self, updates: dict[str, Any]) -> dict[str, bool]:
        for key in ("allowMouseKeyboard", "allowBrowserAutomation", "allowScreenCapture"):
            if key in updates and isinstance(updates[key], bool):
                self.permissions[key] = updates[key]
        self.screen_observer.allow_screenshot = bool(self.permissions["allowScreenCapture"])
        return dict(self.permissions)

    def _fingerprint(self, action: str, params: dict[str, Any]) -> str:
        raw = json.dumps({"action": action, "params": params}, sort_keys=True, ensure_ascii=False)
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]

    def execute(self, action: str, params: dict[str, Any] | None = None, *, max_retries: int = 1) -> dict[str, Any]:
        payload = params or {}
        if action == "emergency_stop":
            self.trigger_emergency_stop()
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": "Emergency stop activated. Pending desktop automation halted.",
                "verified": True,
            }

        if not validate_action_name(action):
            return {"ok": False, "status": "Failed", "summary": f"Action '{action}' is not allowed.", "verified": False}

        if self.stop_event.is_set():
            self.stop_event.clear()

        # Local companion permission enforcement
        if action in {"mouse_action", "keyboard_action", "type_text", "open_and_type"} and not self.permissions["allowMouseKeyboard"]:
            return {
                "ok": False,
                "status": "Waiting for permission",
                "summary": "Mouse and keyboard control is paused in NOVA Windows Companion permissions.",
                "verified": False,
            }
        if action in {"browser_navigate", "browser_maps", "browser_youtube_play"} and not self.permissions["allowBrowserAutomation"]:
            return {
                "ok": False,
                "status": "Waiting for permission",
                "summary": "Browser automation is paused in NOVA Windows Companion permissions.",
                "verified": False,
            }

        confirm = check_confirmation_required(action, payload)
        if confirm:
            return {
                "ok": False,
                "status": "Needs user confirmation",
                "summary": confirm["reason"],
                "confirmation": confirm,
                "verified": False,
            }

        # Duplicate-action guard (prevents double-opening / double-sending within 2.5s)
        fp = self._fingerprint(action, payload)
        now = time.monotonic()
        if fp in self._recent_actions and (now - self._recent_actions[fp][0]) < 2.5:
            cached = dict(self._recent_actions[fp][1])
            cached["deduplicated"] = True
            return cached

        started = time.monotonic()
        result: dict[str, Any] = {"ok": False, "status": "Failed", "summary": "Not executed.", "verified": False}
        attempts = 0
        while attempts <= max_retries:
            attempts += 1
            result = self._dispatch(action, payload)
            if result.get("ok") or result.get("status") in {
                "Needs user confirmation",
                "Waiting for permission",
                "Waiting for user interaction",
            }:
                break
            if attempts <= max_retries:
                time.sleep(0.35)

        duration_ms = int((time.monotonic() - started) * 1000)
        log_event(
            "action_executed",
            action=action,
            status=str(result.get("status")),
            duration_ms=duration_ms,
            detail=f"attempts={attempts}",
        )
        self._recent_actions[fp] = (time.monotonic(), result)
        return result

    def _dispatch(self, action: str, p: dict[str, Any]) -> dict[str, Any]:
        if action == "discover_apps":
            apps = self.discovery.discover(force_refresh=bool(p.get("refresh")))
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Discovered {len(apps)} application(s).",
                "apps": [a.to_dict() for a in apps[:80]],
                "verified": True,
            }
        if action == "open_app":
            return self.window_ctrl.open_app(str(p.get("appName") or ""))
        if action == "close_app":
            return self.window_ctrl.close_app(str(p.get("appName") or ""))
        if action == "switch_window":
            return self.window_ctrl.focus_window(str(p.get("title") or p.get("appName") or ""))
        if action == "window_action":
            return self.window_ctrl.window_action(str(p.get("windowAction") or ""), p.get("appName"))
        if action == "mouse_action":
            return self.input_engine.mouse_action(
                str(p.get("mouseAction") or "click"),
                x=p.get("x"),
                y=p.get("y"),
                scroll_amount=int(p.get("scrollAmount", -400)),
            )
        if action == "keyboard_action":
            return self.input_engine.keyboard_action(str(p.get("hotkey") or ""))
        if action == "type_text":
            return self.input_engine.type_text(str(p.get("text") or ""), press_enter=bool(p.get("pressEnter")))
        if action == "open_and_type":
            return self._open_and_type_verified(
                str(p.get("appName") or "Notepad"),
                str(p.get("text") or ""),
                press_enter=bool(p.get("pressEnter", False)),
            )
        if action == "browser_navigate":
            return self.browser.navigate(str(p.get("url") or ""), stop_event=self.stop_event)
        if action == "browser_maps":
            return self.browser.open_google_maps(
                str(p.get("query") or ""),
                satellite=bool(p.get("satellite", False)),
                stop_event=self.stop_event,
            )
        if action == "browser_youtube_play":
            return self.browser.play_youtube_song(
                str(p.get("query") or ""),
                stop_event=self.stop_event,
            )
        if action == "get_screen_state":
            return self.screen_observer.inspect_screen(
                include_screenshot=bool(p.get("includeScreenshot")) and self.permissions["allowScreenCapture"]
            )
        if action == "write_in_app":
            return self.content_writer.write_in_app(
                str(p.get("appName") or "Notepad"),
                text=p.get("text"),
                prompt=p.get("prompt"),
                language=p.get("language"),
            )
        if action == "compose_email":
            return self.email_service.compose_email(
                recipient=str(p.get("recipient") or ""),
                subject=str(p.get("subject") or ""),
                body=str(p.get("body") or ""),
                attachment_path=p.get("attachmentPath"),
                open_client_draft=bool(p.get("openClientDraft", True)),
            )
        if action in {"send_email_confirmed", "confirm_action"}:
            return self.email_service.send_confirmed_email(
                str(p.get("confirmationId") or ""),
                bool(p.get("approved")),
            )
        return {"ok": False, "status": "Failed", "summary": f"Unhandled action: {action}", "verified": False}

    def _open_and_type_verified(self, app_name: str, text: str, *, press_enter: bool = False) -> dict[str, Any]:
        """Open an application (e.g. Notepad), wait until ready, focus editor, type text, and verify entry."""
        if not text:
            return {"ok": False, "status": "Failed", "summary": "Text to type is required.", "verified": False}
        if self.stop_event.is_set():
            return {"ok": False, "status": "Failed", "summary": "Stopped by emergency stop.", "verified": False}

        opened = self.window_ctrl.open_app(app_name)
        if not opened.get("ok"):
            return opened

        if not self.config.is_windows:
            return {
                "ok": False,
                "status": "Waiting for permission",
                "summary": f"Cannot verify typing into {app_name} outside Windows 10/11.",
                "verified": False,
            }

        time.sleep(0.9)
        if self.stop_event.is_set():
            return {"ok": False, "status": "Failed", "summary": "Stopped by emergency stop.", "verified": False}

        self.window_ctrl.focus_window(app_name)
        time.sleep(0.35)

        typed = self.input_engine.type_text(text, press_enter=press_enter)
        if not typed.get("ok"):
            return typed

        time.sleep(0.3)
        verified = False
        verification_note = "Text entered; UI readback unavailable on this window."
        try:
            import pyperclip  # type: ignore
            import pyautogui  # type: ignore

            prev_clip = ""
            try:
                prev_clip = pyperclip.paste()
            except Exception:
                pass
            pyperclip.copy("")
            pyautogui.hotkey("ctrl", "a")
            time.sleep(0.08)
            pyautogui.hotkey("ctrl", "c")
            time.sleep(0.15)
            copied = pyperclip.paste() or ""
            pyautogui.press("end")
            if prev_clip:
                pyperclip.copy(prev_clip)
            sample = text.strip()[:40]
            if sample and sample in copied:
                verified = True
                verification_note = f"Verified '{sample}' is present inside {app_name}."
        except Exception:
            pass

        return {
            "ok": True,
            "status": "Completed and verified" if verified else "Waiting for user interaction",
            "summary": f"Opened {app_name} and typed text. {verification_note}",
            "verified": verified,
            "verificationStatus": "verified_readback" if verified else "typed_unverified",
            "method": typed.get("method"),
        }
