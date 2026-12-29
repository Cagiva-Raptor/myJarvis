"""Pilot safety rules for acting on the desktop.

Adapted from OpenUltron's Pilot mode (Apache-2.0, codeWithNitish01/OpenUltron):
one action per line, at most 8 screens per request, wait at most 3 seconds,
never act in banking/payment/password apps, never type into a password field,
and ask the user first before a click or typing that sends, posts, deletes or
pays. Stop the run with Esc twice or by moving the mouse 40 px.
"""

from __future__ import annotations

import math
import re
import time
from dataclasses import dataclass
from typing import Any, Dict, Optional, Tuple

ROUNDS = 8
MAX_WAIT_MS = 3000
MOVE_STOP_PX = 40
ESC_WINDOW_S = 1.5
MAX_LINE_CHARS = 2000
MAX_TYPE_CHARS = 2000

# Apps and sites that may not be driven by the agent.
_BLOCKED = re.compile(
    r"\b(bank|banking|bankieren|rabobank|ing|abn|abn\s*amro|belfius|kbc|triodos|"
    r"bunq|revolut|paypal|klarna|wise|stripe|payment|payments|betaal|betalen|"
    r"wallet|crypto|coinbase|binance|bitvavo|1password|bitwarden|lastpass|dashlane|"
    r"keepass|keychain|wachtwoord|wachtwoorden|password|passwords|authenticator|"
    r"digid|itsme|sms\s*code|verificatie)\b",
    re.I,
)
# Sites that belong to a blocked service even without a word boundary match.
_BLOCKED_DOMAIN = re.compile(
    r"(paypal\.|rabobank\.|ing\.nl|abnamro\.|belfius\.|kbc\.|bunq\.|revolut\.|"
    r"binance\.|coinbase\.|1password\.|bitwarden\.|lastpass\.)",
    re.I,
)

# Words that make a click or typed text risky: sending, posting, deleting, paying.
_RISKY = re.compile(
    r"\b(send|submit|post|publish|tweet|reply|share|upload|delete|remove|trash|"
    r"erase|pay|buy|order|purchase|checkout|transfer|install|confirm|accept|"
    r"verstuur|verzend|versturen|plaats|publiceer|deel|upload|verwijder|wis|wissen|"
    r"betaal|betalen|koop|bestel|overschrijven|installeer|bevestig|accepteer)\b",
    re.I,
)

_SAFE_VERBS = {"say", "done", "wait"}
_MUTATING_VERBS = {"move", "click", "double", "drag", "scroll", "type", "press", "open"}
_VERB_ALIASES = {
    "double_click": "double",
    "doubleclick": "double",
    "right_click": "click",
    "rightclick": "click",
    "key": "press",
    "hotkey": "press",
    "click": "click",
    "point": "click",
    "type": "type",
    "write": "type",
    "open": "open",
    "scroll": "scroll",
    "wait": "wait",
    "say": "say",
    "done": "done",
    "move": "move",
    "drag": "drag",
    "double": "double",
    "press": "press",
}


@dataclass(frozen=True)
class Decision:
    action: str  # "allow" | "confirm" | "deny"
    reason: str = ""

    @property
    def allowed(self) -> bool:
        return self.action == "allow"


def is_blocked_target(name: str) -> bool:
    """True for banking, payment and password apps or sites."""
    text = (name or "").strip()
    if not text:
        return False
    return bool(_BLOCKED.search(text) or _BLOCKED_DOMAIN.search(text))


def is_risky(text: str) -> bool:
    """True when text looks like it sends, posts, deletes, pays or installs."""
    return bool(_RISKY.search(text or ""))


def normalize_verb(verb: str) -> str:
    key = (verb or "").strip().lower()
    return _VERB_ALIASES.get(key, key)


def _command_text(args: Optional[Dict[str, Any]]) -> str:
    data = args or {}
    for key in ("text", "name", "target"):
        value = data.get(key)
        if value:
            return str(value)
    return ""


def _keys_text(args: Optional[Dict[str, Any]]) -> str:
    keys = (args or {}).get("keys") or ()
    if isinstance(keys, str):
        return keys
    return "+".join(str(k) for k in keys)


def check_command(
    verb: str,
    args: Optional[Dict[str, Any]] = None,
    *,
    app: str = "",
    password_field: bool = False,
    confirmed: bool = False,
) -> Decision:
    """Decide whether one desktop command may run, needs a yes, or is denied."""
    name = normalize_verb(verb)
    text = _command_text(args)

    if name == "open":
        if is_blocked_target(text):
            return Decision(
                "deny",
                "Blocked: banking, payment and password apps or sites are not allowed.",
            )
        return Decision("allow")

    if name in _SAFE_VERBS or name not in _MUTATING_VERBS:
        return Decision("allow")

    if app and is_blocked_target(app):
        return Decision(
            "deny",
            f"The front app ({app}) looks like a banking, payment or password "
            "app. I will not act in it.",
        )

    if name == "type" and password_field:
        return Decision("deny", "Never type into a password field.")

    if name in ("click", "type") and is_risky(text):
        if not confirmed:
            return Decision(
                "confirm",
                "This looks like it sends, posts, deletes, pays or installs. "
                "Ask the user to confirm first.",
            )

    return Decision("allow")


def clamp_wait(ms: Any) -> int:
    """Wait at most MAX_WAIT_MS; a missing value becomes 500 ms."""
    try:
        value = int(ms)
    except (TypeError, ValueError):
        value = 500
    return max(0, min(value, MAX_WAIT_MS))


_CMD = re.compile(
    r"^(?P<cmd>open|click|point|type|press|scroll|wait|say|done)\b\s*(?P<rest>.*)$",
    re.I | re.S,
)
_QUOTED = re.compile(r'"((?:[^"\\]|\\.)*)"')
_NUM = re.compile(r"#(\d+)")


def parse_command_line(line: str) -> Optional[Tuple[str, Dict[str, Any]]]:
    """One Pilot command line -> (verb, args), or None when it is not valid.

    Exactly one command per line; unknown or too long lines are ignored.
    """
    if not isinstance(line, str):
        return None
    raw = line.strip().strip("`").strip()
    if not raw or len(raw) > MAX_LINE_CHARS or "\n" in raw:
        return None
    match = _CMD.match(raw)
    if not match:
        return None
    cmd = match["cmd"].lower()
    rest = match["rest"].strip()
    quoted = _QUOTED.search(rest)
    text = quoted[1].replace('\\"', '"') if quoted else ""
    number = _NUM.search(rest[: quoted.start()] if quoted else rest)
    index = int(number[1]) if number else None
    if cmd in ("open", "point", "say", "done"):
        value = text or rest
        return (cmd, {"text": value}) if value else None
    if cmd == "click":
        if index is None and not text:
            return None
        return cmd, {
            "id": index,
            "name": re.sub(r"\s*\(\w+\)$", "", text),
            "double": "double" in rest.lower(),
            "right": "right" in rest.lower(),
        }
    if cmd == "type":
        return (cmd, {"text": text[:MAX_TYPE_CHARS], "id": index}) if text else None
    if cmd == "press":
        keys = rest.strip('"').strip().lower().replace(" ", "")
        return (cmd, {"keys": keys}) if keys else None
    if cmd == "scroll":
        return cmd, {"keys": "pageup" if "up" in rest.lower() else "pagedown"}
    if cmd == "wait":
        digits = re.search(r"\d+", rest)
        return cmd, {"ms": clamp_wait(digits[0] if digits else 500)}
    return None


class PilotRun:
    """State of one Pilot run: max 8 screens, Esc twice or mouse move stops it."""

    def __init__(
        self,
        *,
        rounds: int = ROUNDS,
        moved_px: int = MOVE_STOP_PX,
        esc_window: float = ESC_WINDOW_S,
    ) -> None:
        self.max_rounds = max(1, int(rounds))
        self.moved_px = float(moved_px)
        self.esc_window = float(esc_window)
        self.rounds_used = 0
        self.stopped = False
        self.reason = ""
        self._origin: Optional[Tuple[float, float]] = None
        self._escapes: list[float] = []

    def begin(self, x: Optional[float] = None, y: Optional[float] = None) -> None:
        self.rounds_used = 0
        self.stopped = False
        self.reason = ""
        self._escapes.clear()
        self._origin = (float(x), float(y)) if x is not None and y is not None else None

    def next_round(self) -> bool:
        """Reserve the next screen. False when the run reached its limit."""
        if self.stopped:
            return False
        if self.rounds_used >= self.max_rounds:
            self.stopped = True
            self.reason = f"Stopped after {self.max_rounds} screens."
            return False
        self.rounds_used += 1
        return True

    def note_pointer(self, x: float, y: float) -> bool:
        """Record the pointer. True when the user moved it far enough to stop."""
        if self.stopped:
            return True
        if self._origin is None:
            self._origin = (float(x), float(y))
            return False
        if (
            math.hypot(float(x) - self._origin[0], float(y) - self._origin[1])
            >= self.moved_px
        ):
            self.stop("Stopped: the user moved the mouse.")
            return True
        return False

    def note_escape(self, now: Optional[float] = None) -> bool:
        """Record an Esc press. True when Esc was pressed twice quickly."""
        if self.stopped:
            return True
        ts = time.time() if now is None else float(now)
        self._escapes = [t for t in self._escapes if ts - t <= self.esc_window]
        self._escapes.append(ts)
        if len(self._escapes) >= 2:
            self._escapes.clear()
            self.stop("Stopped: Escape was pressed twice.")
            return True
        return False

    def stop(self, reason: str = "Stopped.") -> None:
        self.stopped = True
        self.reason = reason


__all__ = [
    "ROUNDS",
    "MAX_WAIT_MS",
    "MOVE_STOP_PX",
    "ESC_WINDOW_S",
    "MAX_LINE_CHARS",
    "MAX_TYPE_CHARS",
    "Decision",
    "PilotRun",
    "is_blocked_target",
    "is_risky",
    "normalize_verb",
    "check_command",
    "clamp_wait",
    "parse_command_line",
]
