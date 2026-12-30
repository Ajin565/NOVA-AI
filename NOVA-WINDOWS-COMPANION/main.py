"""Entry point for NOVA AI Windows Companion desktop application."""

from __future__ import annotations

import argparse
import ctypes
import json
import sys
import time
from typing import Any

from config import APP_NAME, APP_VERSION, CompanionConfig, is_windows_os, log_event
from pairing_client import PairingClient
from system_control import SystemController
from websocket_client import CompanionWebSocketClient


def _acquire_single_instance_mutex() -> Any:
    """Prevent duplicate background tray instances on Windows."""
    if not is_windows_os():
        return None
    try:
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.CreateMutexW(None, False, "Global\\NOVA_AI_WINDOWS_COMPANION_MUTEX")
        if handle and kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
            return False
        return handle
    except Exception:
        return None


def _run_headless(
    config: CompanionConfig,
    pairing: PairingClient,
    ws_client: CompanionWebSocketClient,
) -> int:
    def _on_status(status: str, err: str | None) -> None:
        suffix = f" ({err})" if err else ""
        print(f"[NOVA Companion] {status}{suffix}", flush=True)

    def _on_code(code: str | None, expires_at: str | None) -> None:
        if code:
            print("\n========================================", flush=True)
            print(f"  Pairing Code: {code}", flush=True)
            if expires_at:
                print(f"  Expires At:   {expires_at}", flush=True)
            print("  Enter this code in NOVA AI -> Connect PC", flush=True)
            print("========================================\n", flush=True)

    ws_client.on_status = _on_status
    ws_client.on_pairing_code = _on_code
    print(f"{APP_NAME} v{APP_VERSION} (headless mode) -> {config.relay_url}", flush=True)
    ws_client.start()
    try:
        while True:
            time.sleep(0.5)
    except KeyboardInterrupt:
        print("\nShutting down NOVA AI Companion...", flush=True)
        ws_client.shutdown()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=f"{APP_NAME} — Real Windows 11 Desktop Agent")
    parser.add_argument("--relay-url", help="Override the NOVA AI backend URL")
    parser.add_argument("--headless", action="store_true", help="Run in terminal mode without system tray UI")
    parser.add_argument("--show-code", action="store_true", help="Register and print a pairing code, then exit")
    parser.add_argument("--unpair", action="store_true", help="Remove saved device pairing credentials and exit")
    parser.add_argument("--version", action="store_true", help="Print version and exit")
    args = parser.parse_args(argv)

    if args.version:
        print(f"{APP_NAME} {APP_VERSION}")
        return 0

    config = CompanionConfig.load(relay_override=args.relay_url)
    pairing = PairingClient(config)
    system = SystemController(config)
    ws_client = CompanionWebSocketClient(config, pairing, system)

    if args.unpair:
        pairing.clear_auth()
        print("Saved pairing credentials cleared.")
        return 0

    if args.show_code:
        ok, info = pairing.ensure_pairing_code(force_new=True)
        print(
            json.dumps(
                {
                    "ok": ok,
                    "relayUrl": config.relay_url,
                    "deviceName": config.device_name,
                    "pairingCode": info if ok else None,
                    "expiresAt": pairing.pairing_expires_at if ok else None,
                    "error": None if ok else info,
                },
                indent=2,
            )
        )
        return 0 if ok else 1

    if args.headless:
        return _run_headless(config, pairing, ws_client)

    mutex = _acquire_single_instance_mutex()
    if mutex is False:
        log_event("duplicate_instance_blocked", status="skipped")
        return 0

    try:
        from companion_ui import run_tray_app

        run_tray_app(config, pairing, system, ws_client)
        return 0
    except Exception as exc:
        log_event("tray_start_fallback", status="headless", detail=str(exc), level="WARN")
        return _run_headless(config, pairing, ws_client)


if __name__ == "__main__":
    raise SystemExit(main())
