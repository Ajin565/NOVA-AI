"""Secure localhost-only HTTP bridge connecting NOVA AI web UI to the Windows Agent."""

from __future__ import annotations

import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from .agent_engine import NovaWindowsAgentEngine
from .config import AgentConfig, log_event
from .security import verify_bearer_token


def create_bridge_server(
    config: AgentConfig | None = None,
    engine: NovaWindowsAgentEngine | None = None,
) -> ThreadingHTTPServer:
    cfg = config or AgentConfig()
    agent = engine or NovaWindowsAgentEngine(cfg)

    class BridgeHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            # Silence default request logging so sensitive URLs/headers never leak
            return

        def _set_cors(self) -> None:
            origin = (self.headers.get("Origin") or "").rstrip("/")
            if origin and origin in cfg.allowed_origins:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            self.send_header("Cache-Control", "no-store")

        def _send_json(self, code: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self._set_cors()
            self.end_headers()
            self.wfile.write(raw)

        def _require_auth(self) -> bool:
            if not verify_bearer_token(self.headers.get("Authorization"), cfg.pairing_token):
                self._send_json(401, {"ok": False, "error": "Invalid or missing NOVA Windows pairing token."})
                return False
            return True

        def do_OPTIONS(self) -> None:  # noqa: N802
            self.send_response(204)
            self._set_cors()
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/health":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "service": "nova-windows-agent",
                        "platform": sys.platform,
                        "isWindows": cfg.is_windows,
                        "smtpConfigured": bool(cfg.smtp_user and cfg.smtp_password),
                        "geminiConfigured": bool(cfg.gemini_api_key),
                        "screenUploadAllowed": cfg.allow_screen_upload,
                    },
                )
                return

            if self.path == "/apps":
                if not self._require_auth():
                    return
                res = agent.execute("discover_apps", {})
                self._send_json(200, res)
                return

            self._send_json(404, {"ok": False, "error": "Route not found."})

        def do_POST(self) -> None:  # noqa: N802
            if self.path != "/execute":
                self._send_json(404, {"ok": False, "error": "Route not found."})
                return
            if not self._require_auth():
                return

            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 2_000_000:
                    self._send_json(400, {"ok": False, "error": "Invalid request body length."})
                    return
                body = json.loads(self.rfile.read(length).decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                self._send_json(400, {"ok": False, "error": "Malformed JSON payload."})
                return

            action = str(body.get("action") or "").strip()
            params = body.get("params") if isinstance(body.get("params"), dict) else {}
            if not action:
                self._send_json(400, {"ok": False, "error": "Missing action name."})
                return

            result = agent.execute(action, params)
            self._send_json(200 if result.get("ok") or result.get("status") == "Needs user confirmation" else 400, result)

    return ThreadingHTTPServer((cfg.host, cfg.port), BridgeHandler)


def run_bridge_server(config: AgentConfig | None = None) -> None:
    cfg = config or AgentConfig()
    server = create_bridge_server(cfg)
    log_event(
        "bridge_started",
        status="ready",
        detail=f"listening=http://{cfg.host}:{cfg.port} platform={sys.platform}",
    )
    print(f"NOVA Windows Agent Bridge listening on http://{cfg.host}:{cfg.port}")
    print(f"Pairing token saved in: windows_agent/.nova_pairing_token (keep private!)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down NOVA Windows Agent Bridge...")
    finally:
        server.server_close()
