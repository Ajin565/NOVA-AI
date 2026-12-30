"""Windows OCR fallback and secret-field detection adapted from OpenUltron (Apache-2.0).

Uses Windows built-in WinRT OCR via bundled read-only `ocr.ps1` (no external cloud OCR needed)
and detects password/PIN/CVV prompts (including Tamil and Hindi) so the agent refuses to type secrets.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

_SCRIPT = Path(__file__).with_name("ocr.ps1")
_MAX_SIDE = 10000

_KIND = re.compile(
    r"^(the|a|an) | (button|link|tab|menu|menu item|text|label|option|word|icon)$",
    re.I,
)

# Secret-field keywords across English, Tamil, and Hindi
_SECRET_RE = re.compile(
    r"\b(password|passcode|pass code|pin|cvv|cvc|otp|one[- ]time password|card number|parola\w*|[sş]ifre\w*|senha)\b|पासवर्ड|கடவுச்சொல்|பாஸ்வேர்ட்|பின்",
    re.I,
)


def ocr_image(img: Any, scale: int = 2) -> list[list[list[Any]]] | None:
    """Return OCR lines of [word, x, y, width, height] in image pixels; None if unavailable."""
    if not _SCRIPT.is_file():
        return None
    if os.name != "nt":
        return None
    try:
        max_dim = max(int(img.width), int(img.height), 1)
    except Exception:
        return None
    eff_scale = max(1, min(scale, _MAX_SIDE // max_dim))
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "screen.png")
        img.resize((img.width * eff_scale, img.height * eff_scale)).save(path)
        try:
            proc = subprocess.run(
                ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(_SCRIPT), path],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
                shell=False,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except (OSError, subprocess.TimeoutExpired):
            return None
    if proc.returncode != 0:
        return None
    lines: list[list[list[Any]]] = []
    for raw in (proc.stdout or "").splitlines():
        if not raw.startswith("["):
            continue
        try:
            words = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if words and isinstance(words[0], str):
            words = [words]
        lines.append(
            [[t, x / eff_scale, y / eff_scale, bw / eff_scale, bh / eff_scale] for t, x, y, bw, bh in words]
        )
    return lines


def _plain(text: str) -> str:
    return re.sub(r"[^\w]+", " ", text or "").strip().casefold()


def find_text(lines: list[list[list[Any]]], target: str) -> list[tuple[int, int, str]]:
    """Locate target words in OCR output, returning (center_x, center_y, full_line)."""
    want = (target or "").strip().strip("\"'“”")
    while (cut := _KIND.sub("", want)) != want:
        want = cut
    want = _plain(want)
    hits: list[tuple[int, int, str]] = []
    if not want:
        return hits
    for words in lines:
        for i in range(len(words)):
            for j in range(i + 1, len(words) + 1):
                if _plain(" ".join(str(w[0]) for w in words[i:j])) != want:
                    continue
                left = float(words[i][1])
                right = float(words[j - 1][1]) + float(words[j - 1][3])
                top = min(float(w[2]) for w in words[i:j])
                bottom = max(float(w[2]) + float(w[4]) for w in words[i:j])
                line = " ".join(str(w[0]) for w in words)
                hits.append((round((left + right) / 2), round((top + bottom) / 2), line))
    return hits


def asks_for_secret(text_or_lines: str | list[list[list[Any]]]) -> bool:
    """Return True if screen text or OCR lines indicate a password, PIN, OTP, or card-code prompt."""
    if isinstance(text_or_lines, str):
        return bool(_SECRET_RE.search(text_or_lines))
    return any(_SECRET_RE.search(" ".join(str(w[0]) for w in words)) for words in text_or_lines)
