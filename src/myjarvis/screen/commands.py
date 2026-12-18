"""Small line-command grammar for the screen agent.

Adapted from Freefall ``commands.py`` (MIT) with a focused verb set that our
desktop backend can execute:

    move X Y              click X Y [left|right|middle] [xN]   double X Y
    drag X1 Y1 X2 Y2      scroll X Y DX DY                     type "text"
    press KEY[+KEY]       wait MS                              open "name"
    say "text"            done "summary"
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Union

from myjarvis.screen.keys import parse_combo

MAX_TYPE_CHARS = 2000
MAX_OPEN_CHARS = 200
MAX_WAIT_MS = 10_000
VERBS = {
    "move", "click", "double", "drag", "scroll", "type", "press", "wait",
    "open", "say", "done",
}
VERB_ALIASES = {
    "doubleclick": "double", "double_click": "double", "dblclick": "double",
    "rightclick": "click", "right_click": "click", "mouse_move": "move",
    "hover": "move", "key": "press", "hotkey": "press", "keypress": "press",
    "sleep": "wait", "finish": "done", "write": "type",
}
STRING_VERBS = {"type", "say", "done", "open"}
MUTATING = {"move", "click", "double", "drag", "scroll", "type", "press", "open"}

_NUM = r"-?\d+(?:\.\d+)?"
_PREFIX = re.compile(r"^\s*(?:[-*•>]+\\s*|\d+[.)]\\s+|`+)?")
_SMART = str.maketrans({"“": '"', "”": '"', "„": '"', "‘": "'", "’": "'"})


@dataclass
class Command:
    verb: str
    args: dict[str, Any]
    raw: str

    def summary(self) -> str:
        return self.raw


@dataclass
class Rejected:
    raw: str
    reason: str


Parsed = Union[Command, Rejected]


def quote(text: str) -> str:
    s = text.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\t", "\\t")
    return f'"{s}"'


def _unquote(text: str) -> str:
    s = text.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in "\"'":
        s = s[1:-1]
        out, i = [], 0
        while i < len(s):
            ch = s[i]
            if ch == "\\" and i + 1 < len(s):
                nxt = s[i + 1]
                out.append({"n": "\n", "t": "\t", '"': '"', "'": "'", "\\": "\\"}.get(nxt, "\\" + nxt))
                i += 2
                continue
            out.append(ch)
            i += 1
        return "".join(out)
    return s


def _unterminated_quote(text: str) -> bool:
    s = text.strip()
    if not s or s[0] not in "\"'":
        return False
    i = 1
    while i < len(s):
        if s[i] == "\\":
            i += 2
            continue
        if s[i] == s[0]:
            return False
        i += 1
    return True


def _clean(line: str) -> str:
    s = line.translate(_SMART).strip()
    s = _PREFIX.sub("", s, count=1).rstrip("`").strip()
    s = re.sub(r"^([A-Za-z_]+)\((.*)\)\s*;?$", r"\1 \2", s)
    return s


def _nums(tokens: list[str], n: int) -> list[int] | None:
    if len(tokens) < n:
        return None
    out: list[int] = []
    for t in tokens[:n]:
        if not re.fullmatch(_NUM, t):
            return None
        out.append(round(float(t)))
    return out


def parse_line(line: str, *, width: int | None = None, height: int | None = None) -> Parsed | None:
    s = _clean(line)
    if not s or s.startswith("#") or s.startswith("//"):
        return None
    m = re.match(r"([A-Za-z_]+)\b(.*)$", s)
    if not m:
        return None
    verb_raw = m.group(1).lower()
    rest = m.group(2).strip()
    verb = VERB_ALIASES.get(verb_raw, verb_raw)
    if verb not in VERBS:
        return None
    raw = s

    def bad(reason: str) -> Rejected:
        return Rejected(raw=raw, reason=reason)

    def in_bounds(x: int, y: int) -> bool:
        if width is None or height is None:
            return x >= 0 and y >= 0
        return 0 <= x < width and 0 <= y < height

    if verb in STRING_VERBS:
        quoted = len(rest) >= 2 and rest[0] in "\"'"
        if not quoted and verb == "type" and m.group(1)[0].isupper():
            return None
        if quoted and _unterminated_quote(rest):
            return bad("unterminated quoted string")
        text = _unquote(rest)
        if verb == "type" and (not text or len(text) > MAX_TYPE_CHARS):
            return bad(f"type needs 1-{MAX_TYPE_CHARS} chars")
        if verb == "open" and (not text.strip() or len(text) > MAX_OPEN_CHARS):
            return bad(f"open needs an app, folder or link (1-{MAX_OPEN_CHARS} chars)")
        return Command(verb, {"text": text}, raw)

    tokens = [t for t in re.split(r"[\s,]+", rest) if t]

    if verb in {"move", "double"}:
        xy = _nums(tokens, 2)
        if xy is None:
            return bad(f"{verb} needs X Y")
        if not in_bounds(*xy):
            return bad(f"point {xy[0]},{xy[1]} outside the screen")
        return Command(verb, {"x": xy[0], "y": xy[1]}, raw)

    if verb == "click":
        xy = _nums(tokens, 2)
        if xy is None:
            return bad("click needs X Y")
        if not in_bounds(*xy):
            return bad(f"point {xy[0]},{xy[1]} outside the screen")
        button = "right" if verb_raw in {"rightclick", "right_click"} else "left"
        count = 1
        for t in tokens[2:]:
            tl = t.lower()
            if tl in {"left", "right", "middle"}:
                button = tl
            elif re.fullmatch(r"x[1-3]", tl):
                count = int(tl[1:])
            else:
                return bad(f"unknown click option {t!r}")
        return Command("click", {"x": xy[0], "y": xy[1], "button": button, "count": count}, raw)

    if verb == "drag":
        v = _nums(tokens, 4)
        if v is None:
            return bad("drag needs X1 Y1 X2 Y2")
        if not (in_bounds(v[0], v[1]) and in_bounds(v[2], v[3])):
            return bad("drag point outside the screen")
        return Command("drag", {"x1": v[0], "y1": v[1], "x2": v[2], "y2": v[3]}, raw)

    if verb == "scroll":
        v = _nums(tokens, 4)
        if v is None:
            return bad("scroll needs X Y DX DY")
        if not in_bounds(v[0], v[1]):
            return bad("scroll point outside the screen")
        return Command("scroll", {"x": v[0], "y": v[1], "dx": v[2], "dy": v[3]}, raw)

    if verb == "press":
        if not tokens:
            return bad("press needs KEY[+KEY]")
        combo = parse_combo(rest.replace(" ", "")) if "+" in rest else parse_combo(tokens[0])
        if combo is None:
            return bad(f"unknown key in {rest!r}")
        return Command("press", {"keys": combo}, raw)

    if verb == "wait":
        v = _nums(tokens, 1)
        if v is None:
            return bad("wait needs MS")
        if not 0 <= v[0] <= MAX_WAIT_MS:
            return bad(f"wait must be 0-{MAX_WAIT_MS} ms")
        return Command("wait", {"ms": v[0]}, raw)

    return None


def parse_all(text: str, *, width: int | None = None, height: int | None = None) -> list[Parsed]:
    return [
        p
        for line in text.splitlines()
        if (p := parse_line(line, width=width, height=height)) is not None
    ]


class LineStream:
    """Feed streamed text; get complete command lines back immediately.

    A command runs as soon as its newline arrives, so the first click does not
    wait for the model to finish the whole reply.
    """

    def __init__(self, *, width: int | None = None, height: int | None = None) -> None:
        self.width = width
        self.height = height
        self.buffer = ""

    def feed(self, chunk: str) -> list[Parsed]:
        self.buffer += chunk
        out: list[Parsed] = []
        while "\n" in self.buffer:
            line, self.buffer = self.buffer.split("\n", 1)
            parsed = parse_line(line, width=self.width, height=self.height)
            if parsed is not None:
                out.append(parsed)
        return out

    def flush(self) -> list[Parsed]:
        line, self.buffer = self.buffer, ""
        if not line.strip():
            return []
        parsed = parse_line(line, width=self.width, height=self.height)
        return [parsed] if parsed is not None else []


__all__ = [
    "Command", "Rejected", "Parsed", "MAX_TYPE_CHARS", "MAX_OPEN_CHARS",
    "MAX_WAIT_MS", "VERBS", "MUTATING", "quote", "parse_line", "parse_all", "LineStream",
]
