"""Instant commands: a small grammar matched before any model call.

Adapted from Freefall ``instant.py`` (MIT), with Dutch phrases added because
Jarvis is used in Dutch. A match becomes ordinary command lines, which run
through the safety gate and mode just like model-written lines.

Supported (English and Dutch):
    open <app|link> / start <app> / open de <app>
    scroll up|down [N] / scroll omhoog|omlaag [N] / page up|down
    scroll down a page / scroll 2 pages / halve pagina
    next tab / previous tab / volgende tab / vorige tab
    zoom in / zoom out / inzoomen / uitzoomen
    find / zoek / back / terug / forward / vooruit / reload / herlaad / new tab / nieuw tabblad / undo / ongedaan maken
    press <chord> / druk op <chord>
    click / klik / right click / rechtsklik / double click / dubbelklik
    type <text> / typ <text> (quoted, or short literal text)
    again / opnieuw / a little more / iets meer
"""

from __future__ import annotations

import math
import re
import unicodedata
from dataclasses import dataclass
from typing import Optional, Tuple

from myjarvis.screen.keys import parse_combo

REPEAT_WINDOW_S = 15.0
NOTCH_PX = 120  # one scroll notch: 3 lines of 40 px
DEFAULT_NOTCHES = 3
MAX_NOTCHES = 30
MAX_OPEN_CHARS = 200
PAGE_FRACTION = 0.85
MAX_PAGES = 10
MAX_TYPE_CHARS = 2000

_TASKY = re.compile(
    r"\b(and|then|with|for|from|about|after|before|until|that|which|"
    r"en|dan|met|voor|vanaf|over|nadat|voordat|totdat|die|dat)\b|[,;:!?]",
    re.I,
)
_ARTICLE = re.compile(r"^(a|an|the|my|some|this|new|een|de|het|mijn|deze|nieuwe)\b", re.I)
_POLITE = re.compile(
    r"^(?:please\s+|hey\s+jarvis[,\s]+|jarvis[,\s]+|can you\s+|could you\s+|"
    r"alsjeblieft\s+|kun je\s+|kan je\s+|wil je\s+)+",
    re.I,
)
_PLEASE_SUFFIX = re.compile(r"\s+(?:please|alsjeblieft|graag)$", re.I)

_BROWSER_NAMES = frozenset(
    {"chrome", "msedge", "edge", "arc", "orion", "zen", "firefox", "safari", "brave", "opera", "vivaldi"}
)
_SHORTCUT_PHRASES = {
    "find": r"find(?:\s+(?:on\s+this\s+page|in\s+page))?|open\s+(?:the\s+)?find\s+bar|zoek(?:en)?(?:\s+op\s+deze\s+pagina)?",
    "back": r"go\s+back|(?:ga\s+)?terug",
    "forward": r"go\s+forward|vooruit|(?:ga\s+)vooruit",
    "reload": r"reload|herlaad|vernieuw",
    "new_tab": r"new\s+tab|nieuw\s+tabblad|nieuwe\s+tab(?:blad)?",
    "undo": r"undo(?:\s+(?:that|it|this))?|ongedaan\s+maken|maak\s+(?:dat\s+)?ongedaan|herstel",
    "zoom_in": r"zoom\s+in|inzoomen|vergroot",
    "zoom_out": r"zoom\s+out|uitzoomen|verklein",
    "next_tab": r"next\s+tab|volgende\s+tab",
    "previous_tab": r"(?:previous|prev)\s+tab|vorige\s+tab",
}
_SHORTCUT = re.compile(
    "^(?:" + "|".join(f"(?P<{name}>{rx})" for name, rx in _SHORTCUT_PHRASES.items()) + ")$",
    re.I,
)
BROWSER_ONLY = frozenset({"find", "back", "forward", "reload", "new_tab"})

_SCROLL_DIR = r"(up|down|omhoog|omlaag|boven|beneden|naar\s+boven|naar\s+beneden)"
_SCROLL = re.compile(
    rf"^scroll\s+{_SCROLL_DIR}(?:\s+(?:by|met)?\s*(\d{{1,3}})(?:\s+(?:times|notches|steps|lines|keer|stappen|regels))?)?$",
    re.I,
)
_SCROLL_PAGES = re.compile(
    rf"^scroll\s+{_SCROLL_DIR}\s+((?:a\s+|one\s+|half\s+a\s+|half\s+|een\s+|twee\s+|half\s+een\s+)?\d{{0,2}}\s*(?:full\s+)?(?:page|pages|pagina|pagina's|halve\s+pagina))$",
    re.I,
)
_PAGE = re.compile(r"^page\s+(up|down)$|^pagina\s+(omhoog|omlaag|boven|beneden)$", re.I)
_CLICK = re.compile(
    r"^(?:(double|right)[\s-]+)?(?:click|klik)(?:\s+(?:here|there|it|that|hier|daar|erop|erop\s+dat))?$|"
    r"^(?:dubbelklik|dubbel\s+klik|rechtsklik|rechts\s+klik)(?:\s+(?:hier|daar))?$",
    re.I,
)
_REPEAT = re.compile(
    r"^(?:(again|once\s+more|one\s+more\s+time|keep\s+going|keep\s+scrolling|scroll\s+more|more|"
    r"opnieuw|nog\s+een\s+keer|nog\s+eens|blijf\s+scrollen|meer)"
    r"|((?:a\s+)?(?:little|tiny|bit|wee)(?:\s+bit)?\s+more|iets\s+meer|een\s+(?:beetje|klein\s+beetje)\s+meer))$",
    re.I,
)


class InstantError(ValueError):
    """A matched command that cannot run here; the message is for the user."""


@dataclass(frozen=True)
class Intent:
    kind: str  # open | scroll | press | click | type | repeat
    text: str = ""
    keys: Tuple[str, ...] = ()
    dx: int = 0
    dy: int = 0
    pages: float = 0.0
    scale: float = 1.0
    button: str = "left"
    count: int = 1


def _quoted(s: str) -> Optional[str]:
    s = s.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in "\"'":
        return s[1:-1]
    if len(s) >= 2 and s[0] == "“" and s[-1] == "”":
        return s[1:-1]
    return None


def _is_browser(app: Optional[str]) -> bool:
    if not app:
        return True
    name = app.strip().lower()
    if name.endswith(".app"):
        name = name[:-4]
    return name in _BROWSER_NAMES


def _shortcut_keys(name: str, platform: Optional[str]) -> tuple[str, ...]:
    mac = (platform or "macos") == "macos"
    if name == "back":
        return ("cmd", "[") if mac else ("alt", "left")
    if name == "forward":
        return ("cmd", "]") if mac else ("alt", "right")
    if name == "zoom_in":
        return ("cmd", "=") if mac else ("control", "=")
    if name == "zoom_out":
        return ("cmd", "-") if mac else ("control", "-")
    if name == "next_tab":
        return ("control", "tab")
    if name == "previous_tab":
        return ("control", "shift", "tab")
    key = {"find": "f", "reload": "r", "new_tab": "t", "undo": "z"}[name]
    return ("cmd" if mac else "control", key)


def _looks_like_url(s: str) -> bool:
    low = s.lower()
    if low.startswith(("http://", "https://", "mailto:")):
        return True
    if " " in s:
        return False
    host = low.split("/", 1)[0]
    return bool(re.match(r"^[a-z0-9-]+(\.[a-z0-9-]+)+$", host))


def _link_ok(s: str) -> bool:
    if not s or len(s) > MAX_OPEN_CHARS or not s.isprintable():
        return False
    if "://" in s and not s.lower().startswith(("http://", "https://")):
        return False
    return True


def match(
    text: str,
    *,
    last_scroll: Optional[tuple[float, int, int]] = None,
    now: Optional[float] = None,
    platform: Optional[str] = None,
    app: Optional[str] = None,
) -> Optional[Intent]:
    """Return the instant command in ``text``, or None to send it to the model."""
    if not isinstance(text, str) or "\n" in text.strip() or len(text) > MAX_TYPE_CHARS + 16:
        return None
    request = _POLITE.sub("", text.strip())
    if suffix := _PLEASE_SUFFIX.search(request):
        request = request[: suffix.start()].rstrip().removesuffix(",")
    if not request:
        return None

    # open <app or link>
    if m := re.fullmatch(r"open\s+(.+)|start\s+(.+)|lanceer\s+(.+)", request, re.I):
        rest = next(g for g in m.groups() if g is not None).strip()
        quoted = _quoted(rest)
        name = quoted if quoted is not None else re.sub(r"^(?:de\s+|het\s+|the\s+|my\s+|mijn\s+)", "", rest, flags=re.I).strip()
        if quoted is None and not _looks_like_url(name) and _TASKY.search(rest):
            return None
        if _looks_like_url(name):
            if not _link_ok(name):
                return None
            return Intent("open", text=name)
        if quoted is None or not _looks_like_url(name):
            if not name or len(name) > MAX_OPEN_CHARS or not name.isprintable():
                return None
            return Intent("open", text=name)

    s = request.replace("’", "'").rstrip(" .!").strip()
    if not s:
        return None
    low = s.lower()
    norm = unicodedata.normalize("NFC", low).strip()

    # key shortcuts
    if not any(q in s for q in "\"'“”‘«»"):
        m = _SHORTCUT.match(norm)
        if m and m.lastgroup:
            name = m.lastgroup
            if name in BROWSER_ONLY and not _is_browser(app):
                return None
            return Intent("press", keys=_shortcut_keys(name, platform))

    verb_match = re.match(r"^(\S+)(?:\s+(.*))?$", s, re.S)
    if verb_match is None:
        return None
    verb = verb_match.group(1).lower()
    rest = (verb_match.group(2) or "").strip()

    # scroll
    if verb in {"scroll", "scrol"}:
        if m := _SCROLL_PAGES.match(norm):
            direction = "down" if re.search(r"down|omlaag|beneden", m.group(1), re.I) else "up"
            sign = 1 if direction == "down" else -1
            page_text = m.group(2).lower()
            if "half" in page_text or "halve" in page_text:
                return Intent("scroll", pages=sign * 0.5)
            num = re.search(r"\d{1,2}", page_text)
            n = int(num.group()) if num else 1
            n = max(1, min(MAX_PAGES, n))
            return Intent("scroll", pages=float(sign * n))
        if m := _SCROLL.match(norm):
            direction = "down" if re.search(r"down|omlaag|beneden", m.group(1), re.I) else "up"
            sign = 1 if direction == "down" else -1
            n = int(m.group(2)) if m.group(2) else DEFAULT_NOTCHES
            n = max(1, min(MAX_NOTCHES, n))
            return Intent("scroll", dy=sign * n * NOTCH_PX)
        return None
    if m := _PAGE.match(norm):
        direction = m.group(1) or m.group(2)
        sign = 1 if re.search(r"down|omlaag|beneden", direction, re.I) else -1
        return Intent("scroll", pages=float(sign))

    # click
    if _CLICK.match(norm):
        if re.search(r"dubbel|double", norm):
            return Intent("click", count=2)
        if re.search(r"rechts|right", norm):
            return Intent("click", button="right")
        return Intent("click")

    # press keys
    if verb in {"press", "druk"}:
        chord = rest
        chord = re.sub(r"^(?:op|de\s+toets(?:en)?|toets(?:en)?)\s+", "", chord, flags=re.I).strip()
        if not chord:
            return None
        words = chord.replace("+", " ").split()
        if not words or len(words) > 5:
            return None
        keys = parse_combo("+".join(words))
        if keys is None:
            return None
        return Intent("press", keys=tuple(keys))

    # type
    if verb in {"type", "typ"}:
        q = _quoted(rest)
        if q is not None:
            body = q
        else:
            body = rest
            if not body or _ARTICLE.match(body) or _TASKY.search(body):
                return None
        if not body or len(body) > MAX_TYPE_CHARS or "\n" in body or not body.isprintable():
            return None
        return Intent("type", text=body)

    # repeat last scroll
    if m := _REPEAT.match(norm):
        if last_scroll is not None and now is not None:
            t, dx, dy = last_scroll
            if 0 <= now - t <= REPEAT_WINDOW_S and (dx or dy):
                return Intent("repeat", dx=dx, dy=dy, scale=0.5 if m.group(2) else 1.0)
        return None

    return None


def _scaled(v: int, k: float) -> int:
    if not v:
        return 0
    return int(math.copysign(max(40, round(abs(v) * k)), v))


def plan(
    intent: Intent,
    width: int,
    height: int,
    pointer: Optional[tuple[int, int]] = None,
) -> list[str]:
    """Command lines for ``intent`` on a frame of ``width`` x ``height``."""
    from myjarvis.screen.commands import quote

    if width <= 0 or height <= 0:
        raise InstantError("no screen frame yet")
    if pointer is not None and not (0 <= pointer[0] < width and 0 <= pointer[1] < height):
        pointer = None
    x, y = pointer if pointer is not None else (width // 2, height // 2)
    k = intent.kind
    if k == "scroll":
        dy = intent.dy
        if intent.pages:
            dy = int(math.copysign(max(NOTCH_PX, round(abs(intent.pages) * height * PAGE_FRACTION)), intent.pages))
        return [f"scroll {x} {y} {intent.dx} {dy}"]
    if k == "repeat":
        return [f"scroll {x} {y} {_scaled(intent.dx, intent.scale)} {_scaled(intent.dy, intent.scale)}"]
    if k == "press":
        return ["press " + "+".join(intent.keys)]
    if k == "type":
        return ["type " + quote(intent.text)]
    if k == "open":
        if not _link_ok(intent.text):
            raise InstantError("open address is not allowed")
        return ["open " + quote(intent.text)]
    if k == "click":
        if pointer is None:
            raise InstantError("Point at what to click, then say the command again.")
        if intent.count == 2:
            return [f"double {x} {y}"]
        return [f"click {x} {y}" + (" right" if intent.button == "right" else "")]
    raise InstantError(f"unknown instant command {k!r}")


__all__ = ["Intent", "InstantError", "match", "plan", "REPEAT_WINDOW_S", "NOTCH_PX"]
