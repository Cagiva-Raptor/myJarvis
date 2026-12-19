"""Safety gate for screen actions.

Adapted from the ideas in Freefall's safety gate (MIT): modes, a confirmation
step for risky actions and a panic stop. It classifies each command and says
whether it may run, must wait for confirmation, or is refused.
"""

from __future__ import annotations

import re
import threading
from dataclasses import dataclass
from enum import Enum
from typing import Optional

from myjarvis.screen.commands import MUTATING, Command


class Mode(str, Enum):
    DRY_RUN = "dry_run"   # plan only, never act
    DRIVE = "drive"       # act with mouse and keyboard
    GUIDE = "guide"       # explain only, never act
    BACKGROUND = "background"  # act in a target app without moving the mouse


# Words that make an action risky: sending, deleting, paying, credentials.
_RISK_RE = re.compile(
    r"\b(send|submit|delete|remove|trash|erase|pay|buy|order|purchase|checkout|"
    r"transfer|confirm|approve|password|passcode|login|sign\s*in|"
    r"verstuur|verzend|verwijder|wis|wissen|betaal|koop|bestel|bevestig|"
    r"overschrijven|wachtwoord|inloggen|aanmelden)\b",
    re.I,
)

# Verbs that are safe to report but never mutate the screen in guide mode.
_READ_ONLY_VERBS = {"say", "done", "wait"}


@dataclass
class Verdict:
    action: str  # "allow" | "confirm" | "deny" | "dry_run"
    reason: str = ""
    mode: str = Mode.DRIVE.value

    @property
    def allowed(self) -> bool:
        return self.action == "allow"


class SafetyGate:
    def __init__(self, mode: Mode | str = Mode.DRIVE, *, require_confirmation: bool = True) -> None:
        self._lock = threading.Lock()
        self._mode = Mode(mode) if not isinstance(mode, Mode) else mode
        self._require_confirmation = require_confirmation
        self._stopped = False
        self._escape_times: list[float] = []
        self._escape_window = 1.5

    @property
    def mode(self) -> Mode:
        with self._lock:
            return self._mode

    @property
    def stopped(self) -> bool:
        with self._lock:
            return self._stopped

    def set_mode(self, mode: Mode | str) -> Mode:
        new = mode if isinstance(mode, Mode) else Mode(mode)
        with self._lock:
            self._mode = new
        return new

    def stop(self) -> None:
        with self._lock:
            self._stopped = True

    def reset(self) -> None:
        with self._lock:
            self._stopped = False
            self._escape_times.clear()

    def register_escape(self, now: Optional[float] = None) -> bool:
        """Record an Escape press. Returns True when two presses happened
        within the window, which stops the agent."""
        import time as _t

        ts = now if now is not None else _t.time()
        with self._lock:
            self._escape_times = [t for t in self._escape_times if ts - t <= self._escape_window]
            self._escape_times.append(ts)
            if len(self._escape_times) >= 2:
                self._stopped = True
                self._escape_times.clear()
                return True
        return False

    def check(self, command: Command | str, *, confirmed: bool = False) -> Verdict:
        if isinstance(command, str):
            text = command
            verb = command.strip().split(" ", 1)[0].lower()
        else:
            text = command.raw
            verb = command.verb
        with self._lock:
            stopped = self._stopped
            mode = self._mode
            require_confirmation = self._require_confirmation

        if stopped:
            return Verdict("deny", "Stopped. The screen agent is paused.", mode.value)
        if mode is Mode.GUIDE and verb not in _READ_ONLY_VERBS:
            return Verdict("deny", "Guide mode only explains; it does not act.", mode.value)
        if mode is Mode.DRY_RUN and verb in MUTATING:
            return Verdict("dry_run", f"Dry-run: would run {text!r}.", mode.value)
        if verb in MUTATING and require_confirmation and _RISK_RE.search(text):
            if not confirmed:
                return Verdict(
                    "confirm",
                    "This action looks risky (send/delete/pay/credentials). Ask the user to confirm.",
                    mode.value,
                )
        return Verdict("allow", "", mode.value)


_GATE: Optional[SafetyGate] = None
_GATE_LOCK = threading.Lock()


def get_safety_gate() -> SafetyGate:
    global _GATE
    with _GATE_LOCK:
        if _GATE is None:
            _GATE = SafetyGate(Mode.DRIVE)
        return _GATE


__all__ = ["Mode", "Verdict", "SafetyGate", "get_safety_gate"]
