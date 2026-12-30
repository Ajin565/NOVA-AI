"""Agent loop guard adapted from OpenUltron (Apache-2.0).

Detects and prevents degenerate tool-calling loops:
1. SHA-256 hash tracking for repeated identical (action, params) calls.
2. Ping-pong pattern detection (A-B-A-B or A-B-C-A-B-C).
3. Per-action poll budget protection.
4. Warn-before-block behavior on first cycle detection.
"""

from __future__ import annotations

import hashlib
import json
from collections import deque
from dataclasses import dataclass, field
from typing import Any


@dataclass(slots=True)
class LoopGuardConfig:
    enabled: bool = True
    max_identical_calls: int = 3
    ping_pong_window: int = 6
    poll_tool_budget: int = 8
    warn_before_block: bool = True


@dataclass(slots=True)
class LoopVerdict:
    blocked: bool = False
    reason: str = ""
    warned: bool = False
    _warn_key: str = field(default="", repr=False, compare=False)


class LoopGuard:
    """Tracks recent action calls and prevents infinite retry/cycling loops."""

    def __init__(self, config: LoopGuardConfig | None = None) -> None:
        self._config = config or LoopGuardConfig()
        self._call_counts: dict[str, int] = {}
        self._per_action_counts: dict[str, int] = {}
        self._sequence: deque[str] = deque(maxlen=max(4, self._config.ping_pong_window * 2))
        self._warned_keys: set[str] = set()

    def reset(self) -> None:
        self._call_counts.clear()
        self._per_action_counts.clear()
        self._sequence.clear()
        self._warned_keys.clear()

    def check_call(self, action: str, params: dict[str, Any] | str) -> LoopVerdict:
        if not self._config.enabled:
            return LoopVerdict()
        # Observation & discovery actions are legitimately repeated more often
        is_read_only = action in ("get_screen_state", "list_open_windows", "browser_read_page", "discover_apps", "get_system_status")
        if isinstance(params, dict):
            serialized = json.dumps(params, sort_keys=True, ensure_ascii=False, default=str)
        else:
            serialized = str(params)

        call_hash = hashlib.sha256(f"{action}:{serialized}".encode("utf-8")).hexdigest()[:16]
        self._call_counts[call_hash] = self._call_counts.get(call_hash, 0) + 1
        max_ident = self._config.max_identical_calls + (2 if is_read_only else 0)

        verdict = LoopVerdict()
        if self._call_counts[call_hash] > max_ident:
            verdict = LoopVerdict(
                blocked=True,
                reason=f"Identical action '{action}' repeated {self._call_counts[call_hash]} times (max {max_ident}).",
            )
            verdict._warn_key = f"identical:{call_hash}"
        else:
            self._per_action_counts[action] = self._per_action_counts.get(action, 0) + 1
            if is_read_only and self._per_action_counts[action] > self._config.poll_tool_budget:
                verdict = LoopVerdict(
                    blocked=True,
                    reason=f"Observation action '{action}' exceeded poll budget ({self._config.poll_tool_budget}).",
                )
                verdict._warn_key = f"poll:{action}"
            else:
                self._sequence.append(action)
                if len(self._sequence) >= self._config.ping_pong_window and self._detect_ping_pong():
                    verdict = LoopVerdict(
                        blocked=True,
                        reason="Repetitive ping-pong action pattern detected.",
                    )
                    verdict._warn_key = "ping_pong"

        if verdict.blocked and self._config.warn_before_block:
            key = verdict._warn_key or verdict.reason
            if key not in self._warned_keys:
                self._warned_keys.add(key)
                return LoopVerdict(blocked=False, warned=True, reason=verdict.reason)
        return verdict

    def _detect_ping_pong(self) -> bool:
        seq = list(self._sequence)
        n = len(seq)
        # Check period-2 (A-B-A-B) and period-3 (A-B-C-A-B-C) cycles
        for period in (2, 3):
            if n < period * 2:
                continue
            tail = seq[-period * 2 :]
            if tail[:period] == tail[period:] and len(set(tail[:period])) > 1:
                return True
        return False
