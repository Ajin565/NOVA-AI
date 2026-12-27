"""Entry point for NOVA AI Windows Companion desktop application."""

from __future__ import annotations

import argparse
import ctypes
import json
import sys
import time
from pathlib import Path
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
    system: SystemController,
    ws_client: CompanionWebSocketClient,
) -> int:
    def _on_status(status: str, err: str | None) -> None:
        suffix = f" ({err})" if err else ""
        print(f"[NOVA Companion] {status}{suffix}", flush=True)

    def _on_pending(pending: dict[str, Any]) -> None:
        print("\n=== NOVA AI Pairing Request Detected ===", flush=True)
        print(f"Account:      {pending.get('ownerEmail') or 'Owner'}", flush=True)
        print(f"Windows PC:   {config.device_name}", flush=True)
        print(f"Pairing Code: {pending.get('pairingCode')}", flush=True)
        print(f"Expires At:   {pending.get('expiresAt')}", flush=True)
        try:
            answer = input("Approve pairing for this Windows PC? [y/N]: ").strip().lower()
        except EOFError:
            answer = "n"
        if answer in ("y", "yes"):
            ok, msg = ws_client.approve_pairing_and_connect(pending)
            if ok:
                print(f"[NOVA Companion] Pairing approved ({msg}). Connecting WebSocket...", flush=True)
            else:
                print(f"[NOVA Companion] Pairing failed: {msg}", flush=True)
        else:
            pairing.dismiss_session(str(pending.get("sessionId") or ""))
            print("[NOVA Companion] Pairing request denied.", flush=True)

    ws_client.on_status = _on_status
    ws_client.on_pending_pairing = _on_pending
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
    parser.add_argument("--pair-qr", help="Pair immediately using a QR JSON string or path to a JSON file")
    parser.add_argument("--pair-qr-image", help="Pair using a QR code image screenshot (requires optional pyzbar/opencv)")
    parser.add_argument("--check-once", action="store_true", help="Check backend for a pending pairing request and exit")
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

    if args.check_once:
        pending = pairing.fetch_pending_pairing()
        print(json.dumps({"ok": True, "relayUrl": config.relay_url, "paired": pairing.is_paired, "pending": pending}, indent=2))
        return 0

    if args.pair_qr:
        raw = args.pair_qr
        possible_path = Path(raw)
        if possible_path.is_file():
            raw = possible_path.read_text(encoding="utf-8")
        ok, msg = pairing.pair_from_qr_payload(raw)
        if not ok:
            print(f"QR pairing failed: {msg}", file=sys.stderr)
            return 1
        print(f"Paired successfully as device {msg}.")
        if args.headless:
            return _run_headless(config, pairing, system, ws_client)

    if args.pair_qr_image:
        ok, msg = pairing.pair_from_qr_image(args.pair_qr_image)
        if not ok:
            print(f"QR image pairing failed: {msg}", file=sys.stderr)
            return 1
        print(f"Paired successfully as device {msg}.")
        if args.headless:
            return _run_headless(config, pairing, system, ws_client)

    if args.headless:
        return _run_headless(config, pairing, system, ws_client)

    # Single-instance check for system tray GUI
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
        return _run_headless(config, pairing, system, ws_client)


if __name__ == "__main__":
    raise SystemExit(main())
