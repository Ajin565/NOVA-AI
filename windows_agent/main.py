"""Entry point for NOVA AI Windows Desktop Companion (Tray, Relay, Bridge, CLI, Voice)."""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from .agent_engine import NovaWindowsAgentEngine
from .bridge_server import run_bridge_server
from .config import AgentConfig
from .relay_client import NovaRelayClient


def _run_relay_headless(config: AgentConfig, pair_qr: str | None = None) -> None:
    def on_pending(pending: dict) -> None:
        code = pending.get("pairingCode", "")
        owner = pending.get("ownerEmail", "NOVA AI")
        print(f"\n=== Pairing request detected from {owner} ===")
        print(f"Code: {code}")
        try:
            ans = input("Approve pairing for this Windows PC? [y/N]: ").strip().lower()
        except EOFError:
            ans = "n"
        if ans in {"y", "yes"}:
            ok, info = client.approve_pending_pairing(pending)
            print("Approved! Connecting..." if ok else f"Failed: {info}")
        else:
            client.dismiss_pending_pairing(str(pending.get("sessionId") or ""))
            print("Pairing request denied.")

    client = NovaRelayClient(config, on_pending_pairing=on_pending)
    if pair_qr:
        raw = Path(pair_qr).read_text(encoding="utf-8") if Path(pair_qr).exists() else pair_qr
        ok, info = client.pair_from_qr_payload(raw)
        print("QR Pairing approved! Connecting..." if ok else f"QR Pairing failed: {info}")

    client.start()
    print(f"NOVA Windows Companion relay: {config.relay_url}")
    if not client.device_id:
        print("Waiting for you to click CONNECT WINDOWS in the NOVA AI web app...")
    print("Press Ctrl+C to stop.")
    try:
        while True:
            time.sleep(1.0)
    except KeyboardInterrupt:
        client.stop()


def _run_cli(engine: NovaWindowsAgentEngine) -> None:
    print("NOVA Windows Agent CLI. Type JSON like {\"action\":\"open_app\",\"params\":{\"appName\":\"Notepad\"}} or 'exit'.")
    while True:
        try:
            line = input("nova> ").strip()
        except (EOFError, KeyboardInterrupt):
            break
        if line.lower() in {"exit", "quit"}:
            break
        if not line:
            continue
        try:
            payload = json.loads(line)
            res = engine.execute(str(payload.get("action") or ""), payload.get("params") or {})
            print(json.dumps(res, ensure_ascii=False, indent=2))
        except Exception as exc:
            print(f"Error: {exc}")


def _run_voice(engine: NovaWindowsAgentEngine) -> None:
    import pyttsx3  # type: ignore
    import speech_recognition as sr  # type: ignore

    tts = pyttsx3.init()
    rec = sr.Recognizer()
    print("NOVA Windows Voice Mode ready (Tamil/English). Say 'stop listening' to quit.")
    while True:
        try:
            with sr.Microphone() as source:
                rec.adjust_for_ambient_noise(source, duration=0.4)
                audio = rec.listen(source, timeout=8, phrase_time_limit=10)
            text = rec.recognize_google(audio, language="ta-IN")
            print(f"You: {text}")
            if any(w in text.lower() for w in ("stop listening", "exit", "நிறுத்து")):
                break
            res = engine.execute("open_app", {"appName": text})
            msg = str(res.get("summary") or "Done.")
            print(f"NOVA: {msg}")
            tts.say(msg)
            tts.runAndWait()
        except sr.WaitTimeoutError:
            continue
        except KeyboardInterrupt:
            break
        except Exception as exc:
            print(f"Voice notice: {exc}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="NOVA AI Windows Desktop Companion")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--tray", action="store_true", help="Run as Windows system-tray companion (default on Windows)")
    mode.add_argument("--relay", action="store_true", help="Connect outbound to Google AI Studio relay (headless)")
    mode.add_argument("--bridge", action="store_true", help="Run localhost-only HTTP bridge (127.0.0.1:8765)")
    mode.add_argument("--cli", action="store_true", help="Run interactive JSON CLI")
    mode.add_argument("--voice", action="store_true", help="Run local microphone voice mode")
    parser.add_argument("--pair-qr", help="Optional QR JSON payload (or file path) to approve pairing directly")
    args = parser.parse_args(argv)

    config = AgentConfig()
    if args.bridge:
        run_bridge_server(config)
        return 0
    if args.relay:
        _run_relay_headless(config, pair_qr=args.pair_qr)
        return 0
    if args.cli:
        _run_cli(NovaWindowsAgentEngine(config))
        return 0
    if args.voice:
        _run_voice(NovaWindowsAgentEngine(config))
        return 0

    if args.tray or sys.platform == "win32":
        from .tray_app import run_tray_app

        run_tray_app(config)
        return 0

    _run_relay_headless(config, pair_qr=args.pair_qr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
