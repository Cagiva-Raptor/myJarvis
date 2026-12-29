"""Instant commands: fixed phrases answered without a model call.

Adapted from the instant-command idea in OpenUltron (Apache-2.0,
codeWithNitish01/OpenUltron). These cover time, date, volume, media,
brightness and locking the screen, in English and Dutch. System commands run
loud on this Mac through ``osascript``; nothing is sent to an AI model.
"""

from __future__ import annotations

import platform
import re
import subprocess
from datetime import datetime
from typing import Any, Dict, Optional

MAX_WORDS = 6

# (kind, regex, language). Order matters: more specific rules first.
_RULES = [
    (
        "volume_set",
        re.compile(r"^(?:set\s+)?volume\s+(?:to\s+|op\s+)?(\d{1,3})%?$"),
        "en",
    ),
    ("volume_set", re.compile(r"^geluid\s+(?:op\s+|naar\s+)?(\d{1,3})%?$"), "nl"),
    (
        "time",
        re.compile(r"^(?:what(?:'s| is) the time|what time is it|the time)$"),
        "en",
    ),
    ("time", re.compile(r"^(?:hoe laat is het|de tijd|wat is de tijd)$"), "nl"),
    (
        "date",
        re.compile(
            r"^(?:what(?:'s| is) the date|what is today'?s date|what day is it)$"
        ),
        "en",
    ),
    (
        "date",
        re.compile(
            r"^(?:welke datum is het|wat is de datum|welke dag is het"
            r"|wat is de datum vandaag)$"
        ),
        "nl",
    ),
    ("volume_up", re.compile(r"^(?:volume up|turn (?:the )?volume up)$"), "en"),
    ("volume_up", re.compile(r"^(?:volume omhoog|geluid harder|harder|luider)$"), "nl"),
    ("volume_down", re.compile(r"^(?:volume down|turn (?:the )?volume down)$"), "en"),
    ("volume_down", re.compile(r"^(?:volume omlaag|geluid zachter|zachter)$"), "nl"),
    ("unmute", re.compile(r"^(?:unmute|sound on)$"), "en"),
    ("unmute", re.compile(r"^(?:geluid aan|ongedempt)$"), "nl"),
    ("mute", re.compile(r"^mute$"), "en"),
    ("mute", re.compile(r"^(?:dempen|geluid uit|stil)$"), "nl"),
    (
        "media_toggle",
        re.compile(
            r"^(?:pause|play|play pause|pause music|play music|music on|music off)$"
        ),
        "en",
    ),
    (
        "media_toggle",
        re.compile(r"^(?:pauze|pauzeer|speel|muziek aan|muziek uit|muziek pauzeren)$"),
        "nl",
    ),
    (
        "media_next",
        re.compile(r"^(?:next song|next track|skip song|skip track|next)$"),
        "en",
    ),
    (
        "media_next",
        re.compile(r"^(?:volgende nummer|volgende liedje|volgende|skip nummer)$"),
        "nl",
    ),
    (
        "media_previous",
        re.compile(r"^(?:previous song|previous track|prev song|previous)$"),
        "en",
    ),
    ("media_previous", re.compile(r"^(?:vorige nummer|vorige liedje|vorige)$"), "nl"),
    (
        "brightness_up",
        re.compile(r"^(?:brightness up|screen brighter|brighter)$"),
        "en",
    ),
    ("brightness_up", re.compile(r"^(?:scherm helderder|helderder|feller)$"), "nl"),
    (
        "brightness_down",
        re.compile(r"^(?:brightness down|screen darker|darker)$"),
        "en",
    ),
    ("brightness_down", re.compile(r"^(?:scherm donkerder|donkerder|dimmer)$"), "nl"),
    ("lock", re.compile(r"^(?:lock|lock screen|lock the screen)$"), "en"),
    (
        "lock",
        re.compile(r"^(?:vergrendel het scherm|scherm vergrendelen|vergrendelen)$"),
        "nl",
    ),
]

_PREFIX = re.compile(
    r"^(?:hey\s+jarvis|jarvis|please|alsjeblieft|graag)\b[\s,]+",
    re.I,
)
_SUFFIX = re.compile(r"\s+(?:please|alsjeblieft|graag)$", re.I)

_DAYS_EN = (
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
)
_MONTHS_EN = (
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
)
_DAYS_NL = (
    "maandag",
    "dinsdag",
    "woensdag",
    "donderdag",
    "vrijdag",
    "zaterdag",
    "zondag",
)
_MONTHS_NL = (
    "januari",
    "februari",
    "maart",
    "april",
    "mei",
    "juni",
    "juli",
    "augustus",
    "september",
    "oktober",
    "november",
    "december",
)


def _normalize(text: str) -> str:
    cleaned = (text or "").strip().lower()
    cleaned = cleaned.replace("\u2019", "'").replace("\u2018", "'")
    cleaned = re.sub(r"[\u201c\u201d\"]", "", cleaned)
    cleaned = re.sub(r"[.?!,]+$", "", cleaned).strip()
    previous = None
    while previous != cleaned:
        previous = cleaned
        cleaned = _PREFIX.sub("", cleaned).strip()
        cleaned = _SUFFIX.sub("", cleaned).strip()
    return re.sub(r"\s+", " ", cleaned)


def match(text: str) -> Optional[Dict[str, Any]]:
    """Return the instant command in text, or None to let the model answer."""
    if not isinstance(text, str):
        return None
    if "\n" in text.strip() or len(text) > 120:
        return None
    phrase = _normalize(text)
    if not phrase or len(phrase.split()) > MAX_WORDS:
        return None
    for kind, pattern, lang in _RULES:
        m = pattern.match(phrase)
        if not m:
            continue
        intent: Dict[str, Any] = {"kind": kind, "lang": lang, "phrase": phrase}
        if kind == "volume_set":
            intent["value"] = max(0, min(int(m.group(1)), 100))
        return intent
    return None


def _osascript(script: str) -> None:
    result = subprocess.run(
        ["osascript", "-e", script],
        capture_output=True,
        text=True,
        timeout=10,
    )
    if result.returncode != 0:
        raise RuntimeError((result.stderr or "osascript failed").strip())


def _key(code: int) -> None:
    _osascript(f'tell application "System Events" to key code {code}')


def _run_system(intent: Dict[str, Any]) -> tuple[bool, str]:
    """Run a system command on macOS. Returns (ok, error)."""
    if platform.system() != "Darwin":
        return False, "This system command is only supported on macOS."
    kind = intent["kind"]
    try:
        if kind == "volume_set":
            _osascript(f"set volume output volume {int(intent['value'])}")
        elif kind == "volume_up":
            _osascript(
                "set v to (output volume of (get volume settings)) + 10\n"
                "if v > 100 then set v to 100\nset volume output volume v"
            )
        elif kind == "volume_down":
            _osascript(
                "set v to (output volume of (get volume settings)) - 10\n"
                "if v < 0 then set v to 0\nset volume output volume v"
            )
        elif kind == "mute":
            _osascript("set volume output muted true")
        elif kind == "unmute":
            _osascript("set volume output muted false")
        elif kind == "media_toggle":
            _key(16)  # play/pause media key
        elif kind == "media_next":
            _key(17)
        elif kind == "media_previous":
            _key(18)
        elif kind == "brightness_up":
            _key(144)
        elif kind == "brightness_down":
            _key(145)
        elif kind == "lock":
            from pathlib import Path

            tool = Path(
                "/System/Library/CoreServices/Menu Extras/User.menu"
                "/Contents/Resources/CGSession"
            )
            if not tool.exists():
                return False, "Locking the screen is not available on this Mac."
            result = subprocess.run(
                [str(tool), "-suspend"], capture_output=True, text=True, timeout=10
            )
            if result.returncode != 0:
                raise RuntimeError((result.stderr or "Lock failed").strip())
        else:
            return False, f"Unsupported instant command: {kind}"
    except Exception as exc:  # noqa: BLE001 - shown to the user
        return False, str(exc) or "The command failed."
    return True, ""


def _reply(intent: Dict[str, Any], now: datetime) -> str:
    kind = intent["kind"]
    lang = intent.get("lang", "en")
    if kind == "time":
        return now.strftime("%H:%M")
    if kind == "date":
        if lang == "nl":
            day = _DAYS_NL[now.weekday()]
            month = _MONTHS_NL[now.month - 1]
            return f"{day} {now.day} {month} {now.year}"
        day = _DAYS_EN[now.weekday()]
        month = _MONTHS_EN[now.month - 1]
        return f"{day} {month} {now.day}, {now.year}"
    return ""


def run_instant_command(text: str, *, now: Optional[datetime] = None) -> Dict[str, Any]:
    """Answer a fixed command without a model call. Never raises."""
    intent = match(text)
    if intent is None:
        return {"matched": False, "text": text}
    out: Dict[str, Any] = {
        "matched": True,
        "ok": True,
        "kind": intent["kind"],
        "text": text,
        "reply": _reply(intent, now or datetime.now()),
    }
    if not out["reply"]:
        ok, error = _run_system(intent)
        out["ok"] = ok
        if error:
            out["error"] = error
    return out


__all__ = ["match", "run_instant_command", "MAX_WORDS"]
