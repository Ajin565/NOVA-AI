"""Entry point for NOVA AI Windows Desktop Companion (Tray, Relay, Bridge, CLI, Voice)."""

from __future__ import annotations

import argparse
import json
import sys
import time

from .agent_engine import NovaWindowsAgentEngine
from .bridge_server import run_bridge_server
from .config import AgentConfig
from .relay_client import NovaRelayClient


def _run_relay_headless(config: AgentConfig) -> None:
    def on_status(status: str, err: str | None) -> None:
        msg = f" ({err})" if err else ""
        print(f"[NOVA Windows Companion] {status}{msg}", flush=True)

    client = NovaRelayClient(config, on_status=on_status)
    client.start()
    print(f"NOVA Windows Companion relay: {config.relay_url}", flush=True)
    if not client.device_id:
        ok, info = client.request_new_pairing_code()
        if ok:
            print(f"\n=== Pairing Code: {info} ===", flush=True)
            print("Enter this code in NOVA AI and click Connect PC.\n", flush=True)
        else:
            print(f"Could not register pairing code: {info}", flush=True)
    print("Press Ctrl+C to stop.", flush=True)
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
    args = parser.parse_args(argv)

    config = AgentConfig()
    if args.bridge:
        run_bridge_server(config)
        return 0
    if args.relay:
        _run_relay_headless(config)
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

    _run_relay_headless(config)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
