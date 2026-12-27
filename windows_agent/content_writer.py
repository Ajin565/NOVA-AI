"""Intelligent Tamil/English content generation and verified typing into Windows apps."""

from __future__ import annotations

import time
from typing import Any

from .config import AgentConfig
from .input_engine import WindowsInputEngine, contains_tamil
from .window_control import WindowsWindowController


def detect_target_language(command: str, explicit_language: str | None = None) -> str:
    """Honor explicit language first; otherwise Tamil command -> Tamil, English -> English."""
    if explicit_language:
        norm = explicit_language.strip().lower()
        if norm in {"ta", "tamil"}:
            return "ta"
        if norm in {"en", "english"}:
            return "en"
        return norm
    if contains_tamil(command) or any(word in command.lower() for word in ("tamil", "தமிழ்")):
        return "ta"
    return "en"


class ContentWriter:
    """Generates requested writing in the matching language, opens the app, and types it safely."""

    def __init__(
        self,
        config: AgentConfig,
        window_ctrl: WindowsWindowController,
        input_engine: WindowsInputEngine,
    ) -> None:
        self.config = config
        self.window_ctrl = window_ctrl
        self.input_engine = input_engine

    def generate_text(self, prompt: str, language: str = "en") -> tuple[str | None, str | None]:
        if not self.config.gemini_api_key:
            return None, "GEMINI_API_KEY is not configured in windows_agent/.env."
        try:
            from google import genai  # type: ignore[import-not-found]

            client = genai.Client(api_key=self.config.gemini_api_key)
            lang_instruction = (
                "Write the entire output in natural, accurate Tamil (தமிழ் script). Do not translate into English."
                if language == "ta"
                else f"Write the entire output in clear, natural {('English' if language == 'en' else language)}."
            )
            interaction = client.interactions.create(
                model=self.config.gemini_model,
                input=prompt.strip(),
                system_instruction=(
                    f"{lang_instruction} Return ONLY the requested document/message content with no preamble."
                ),
                store=False,
            )
            text = (getattr(interaction, "output_text", None) or "").strip()
            if not text:
                return None, "AI writer returned empty content."
            return text, None
        except Exception as exc:
            return None, f"Content generation failed: {str(exc)[:180]}"

    def write_in_app(
        self,
        app_name: str,
        *,
        text: str | None = None,
        prompt: str | None = None,
        language: str | None = None,
    ) -> dict[str, Any]:
        source_text = (text or "").strip()
        resolved_lang = detect_target_language(prompt or source_text, language)

        if not source_text and prompt:
            generated, err = self.generate_text(prompt, language=resolved_lang)
            if err or not generated:
                return {"ok": False, "status": "Failed", "summary": err or "Could not generate text.", "verified": False}
            source_text = generated

        if not source_text:
            return {
                "ok": False,
                "status": "Failed",
                "summary": "Either literal text or a writing prompt is required.",
                "verified": False,
            }

        open_res = self.window_ctrl.open_app(app_name)
        if not open_res.get("ok"):
            return {
                **open_res,
                "generatedText": source_text,
                "language": resolved_lang,
            }

        time.sleep(0.9)
        type_res = self.input_engine.type_text(source_text)
        return {
            "ok": bool(type_res.get("ok")),
            "status": type_res.get("status", "Failed"),
            "summary": f"Opened '{app_name}' and {type_res.get('summary', '').lower()}",
            "language": resolved_lang,
            "generatedText": source_text,
            "verified": bool(type_res.get("verified")),
        }
