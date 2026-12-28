"""macOS desktop backend: mouse, keyboard, scroll, drag, open and capture.

Uses CoreGraphics through ctypes (no pyobjc) so it works with the standard
Python install. Adapted from Jarvis' old ``desktop_control`` helper and the
event ideas in Freefall ``act/quartz.py`` (MIT).
"""

from __future__ import annotations

import ctypes
import glob
import os
import plistlib
import subprocess
import sys
import tempfile
import time
from typing import Optional

from myjarvis.screen.commands import Command
from myjarvis.screen.keys import KEY_CODES, MODIFIERS, flags_for


def is_macos() -> bool:
    return sys.platform == "darwin"


if is_macos():
    _CG = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")

    class _CGPoint(ctypes.Structure):
        _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]

    _CG.CGEventCreateMouseEvent.restype = ctypes.c_void_p
    _CG.CGEventCreateMouseEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, _CGPoint, ctypes.c_uint32]
    _CG.CGEventCreateKeyboardEvent.restype = ctypes.c_void_p
    _CG.CGEventCreateKeyboardEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint16, ctypes.c_bool]
    _CG.CGEventCreateScrollWheelEvent.restype = ctypes.c_void_p
    _CG.CGEventCreateScrollWheelEvent.argtypes = [
        ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_int32, ctypes.c_int32,
    ]
    _CG.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
    _CG.CGEventSetFlags.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
    _CG.CGEventSetIntegerValueField.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int64]
    _CG.CGEventKeyboardSetUnicodeString.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_uint16)]
    _CG.CGEventGetLocation.restype = _CGPoint
    _CG.CGEventGetLocation.argtypes = [ctypes.c_void_p]
    _CG.CGEventCreate.restype = ctypes.c_void_p
    _CG.CGEventCreate.argtypes = [ctypes.c_void_p]

    _TAP = 0  # kCGHIDEventTap
    _LEFT_DOWN, _LEFT_UP, _RIGHT_DOWN, _RIGHT_UP = 1, 2, 3, 4
    _MOUSE_MOVED, _LEFT_DRAG, _RIGHT_DRAG = 5, 6, 7
    _OTHER_DOWN, _OTHER_UP, _OTHER_DRAG = 25, 26, 27
    _BUTTONS = {
        "left": (_LEFT_DOWN, _LEFT_UP, _LEFT_DRAG, 0),
        "right": (_RIGHT_DOWN, _RIGHT_UP, _RIGHT_DRAG, 1),
        "middle": (_OTHER_DOWN, _OTHER_UP, _OTHER_DRAG, 2),
    }
    _CLICK_STATE = 1
else:  # pragma: no cover - non-macOS
    _CG = None
    _BUTTONS = {}


def _require_mac() -> None:
    if not is_macos():
        raise RuntimeError("Desktop control is currently supported on macOS only.")


def _mouse_event(event_type: int, x: float, y: float, button: int, click_state: int = 1) -> None:
    ev = _CG.CGEventCreateMouseEvent(None, event_type, _CGPoint(float(x), float(y)), button)
    if event_type in (_LEFT_DOWN, _LEFT_UP, _RIGHT_DOWN, _RIGHT_UP, _OTHER_DOWN, _OTHER_UP):
        _CG.CGEventSetIntegerValueField(ev, _CLICK_STATE, click_state)
    _CG.CGEventPost(_TAP, ev)


def pointer_position() -> tuple[int, int]:
    _require_mac()
    ev = _CG.CGEventCreate(None)
    p = _CG.CGEventGetLocation(ev)
    return int(round(p.x)), int(round(p.y))


def move(x: float, y: float) -> None:
    _require_mac()
    _mouse_event(_MOUSE_MOVED, x, y, 0)


def click(x: float, y: float, button: str = "left", count: int = 1) -> None:
    _require_mac()
    if button not in _BUTTONS:
        raise ValueError(f"unknown mouse button {button!r}")
    down, up, _drag, btn = _BUTTONS[button]
    for i in range(max(1, count)):
        state = i + 1
        _mouse_event(down, x, y, btn, state)
        time.sleep(0.02)
        _mouse_event(up, x, y, btn, state)
        if i < count - 1:
            time.sleep(0.05)


def double(x: float, y: float) -> None:
    click(x, y, "left", 2)


def drag(x1: float, y1: float, x2: float, y2: float) -> None:
    _require_mac()
    _mouse_event(_LEFT_DOWN, x1, y1, 0)
    steps = 12
    for i in range(1, steps + 1):
        t = i / steps
        _mouse_event(_LEFT_DRAG, x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, 0)
        time.sleep(0.01)
    _mouse_event(_LEFT_UP, x2, y2, 0)


def scroll(x: float, y: float, dx: int, dy: int) -> None:
    _require_mac()
    move(x, y)
    time.sleep(0.01)
    ev = _CG.CGEventCreateScrollWheelEvent(None, 1, 2, int(dy), int(dx))  # line units
    _CG.CGEventPost(_TAP, ev)


def type_text(text: str) -> None:
    _require_mac()
    for ch in text:
        code = ord(ch)
        if code <= 0xFFFF:
            units = [code]
        else:
            code -= 0x10000
            units = [0xD800 + (code >> 10), 0xDC00 + (code & 0x3FF)]
        arr = (ctypes.c_uint16 * len(units))(*units)
        for down in (True, False):
            ev = _CG.CGEventCreateKeyboardEvent(None, 0, down)
            _CG.CGEventKeyboardSetUnicodeString(ev, len(units), arr)
            _CG.CGEventPost(_TAP, ev)
        time.sleep(0.008)


def press(keys: list[str] | tuple[str, ...]) -> None:
    _require_mac()
    keys = [k.lower() for k in keys]
    mods = [k for k in keys if k in MODIFIERS]
    mains = [k for k in keys if k not in MODIFIERS]
    flags = flags_for(mods)
    for m in mods:
        code = KEY_CODES.get(m)
        if code is None:
            raise ValueError(f"unknown key {m!r}")
        ev = _CG.CGEventCreateKeyboardEvent(None, code, True)
        _CG.CGEventPost(_TAP, ev)
    for key in mains:
        code = KEY_CODES.get(key)
        if code is None:
            raise ValueError(f"unknown key {key!r}")
        down = _CG.CGEventCreateKeyboardEvent(None, code, True)
        _CG.CGEventSetFlags(down, flags)
        _CG.CGEventPost(_TAP, down)
        time.sleep(0.01)
        up = _CG.CGEventCreateKeyboardEvent(None, code, False)
        _CG.CGEventSetFlags(up, flags)
        _CG.CGEventPost(_TAP, up)
    for m in reversed(mods):
        code = KEY_CODES.get(m)
        if code is None:
            continue
        ev = _CG.CGEventCreateKeyboardEvent(None, code, False)
        _CG.CGEventPost(_TAP, ev)


def activate_app(app: str) -> None:
    """Bring ``app`` to the foreground without moving the mouse."""
    _require_mac()
    app = app.strip()
    if not app:
        return
    # Use AppleScript activate, which does not touch the pointer.
    script = f'tell application "{app}" to activate'
    subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=5)


import json as _json

_APP_ALIASES_PATH = os.path.join(
    os.path.expanduser("~"), ".myjarvis", "app_aliases.json"
)


def _load_app_aliases() -> dict:
    try:
        with open(_APP_ALIASES_PATH, "r", encoding="utf-8") as f:
            return _json.load(f)
    except (FileNotFoundError, _json.JSONDecodeError):
        return {}


def _save_app_aliases(aliases: dict) -> None:
    os.makedirs(os.path.dirname(_APP_ALIASES_PATH), exist_ok=True)
    with open(_APP_ALIASES_PATH, "w", encoding="utf-8") as f:
        _json.dump(aliases, f, indent=2, ensure_ascii=False)


def _resolve_app_bundle_id(name: str) -> str | None:
    """Find the bundle id for an app by scanning /Applications."""
    clean = "".join(ch for ch in name if (ch.isprintable() and not ch.isspace()) or ch == " ").strip()
    for app_path in glob.glob("/Applications/*.app"):
        plist = os.path.join(app_path, "Contents", "Info.plist")
        if not os.path.isfile(plist):
            continue
        try:
            with open(plist, "rb") as f:
                info = plistlib.load(f)
        except Exception:
            continue
        app_name = info.get("CFBundleName") or info.get("CFBundleDisplayName") or ""
        app_name = "".join(ch for ch in app_name if ch.isprintable()).strip()
        if app_name.lower() == clean.lower():
            return info.get("CFBundleIdentifier")
    return None


# Namen die de spraakherkenning vaak schrijft zoals ze klinken, met het doel dat geopend moet worden.
_SPOKEN_ALIASES = {
    "youtube": "https://www.youtube.com",
    "ютуб": "https://www.youtube.com",
    "google": "https://www.google.com",
    "гугл": "https://www.google.com",
    "сафари": "Safari",
    "мейл": "Mail",
    "календарь": "Calendar",
    "календар": "Calendar",
}


def open_target(target: str) -> None:
    """Open an app by name or a URL/folder path.

    Remembers the working open-method (bundle id) per app name in
    ``~/.myjarvis/app_aliases.json`` so the next open is instant and
    immune to odd display names (e.g. a leading LRM character).
    """
    target = target.strip()
    if not target:
        raise ValueError("open target is empty")
    low = target.lower()
    # Spraakherkenning schrijft Engelse namen soms in Cyrillisch ("Ютуб").
    key = low.strip(" .!?,")
    if key in _SPOKEN_ALIASES:
        target = _SPOKEN_ALIASES[key]
        low = target.lower()
    if low.startswith(("http://", "https://", "mailto:")):
        cmd = ["open", target]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
        if result.returncode != 0:
            raise RuntimeError((result.stderr or "open failed").strip())
        return
    if os.path.isdir(os.path.expanduser(target)):
        cmd = ["open", os.path.expanduser(target)]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
        if result.returncode != 0:
            raise RuntimeError((result.stderr or "open failed").strip())
        return

    clean = "".join(ch for ch in target if (ch.isprintable() and not ch.isspace()) or ch == " ").strip()
    aliases = _load_app_aliases()

    # 1. Use remembered bundle id if we have one.
    remembered = aliases.get(clean.lower())
    if isinstance(remembered, str) and remembered:
        r = subprocess.run(["open", "-b", remembered], capture_output=True, text=True, timeout=15)
        if r.returncode == 0:
            return

    # 2. Look up bundle id by scanning /Applications (robust against odd
    #    display names). Remember it so future opens skip the scan.
    bundle_id = _resolve_app_bundle_id(clean)
    if bundle_id:
        if clean.lower() not in aliases:
            aliases[clean.lower()] = bundle_id
            _save_app_aliases(aliases)
        r = subprocess.run(["open", "-b", bundle_id], capture_output=True, text=True, timeout=15)
        if r.returncode == 0:
            return

    # 3. Try by name (works for most apps).
    r = subprocess.run(["open", "-a", clean], capture_output=True, text=True, timeout=15)
    if r.returncode == 0:
        return

    # 4. Last resort: open by path.
    for app_path in glob.glob("/Applications/*.app"):
        plist = os.path.join(app_path, "Contents", "Info.plist")
        if not os.path.isfile(plist):
            continue
        try:
            with open(plist, "rb") as f:
                info = plistlib.load(f)
        except Exception:
            continue
        app_name = info.get("CFBundleName") or info.get("CFBundleDisplayName") or ""
        app_name = "".join(ch for ch in app_name if ch.isprintable()).strip()
        if app_name.lower() == clean.lower():
            r = subprocess.run(["open", app_path], capture_output=True, text=True, timeout=15)
            if r.returncode == 0:
                bundle_id = info.get("CFBundleIdentifier")
                if bundle_id:
                    aliases[clean.lower()] = bundle_id
                    _save_app_aliases(aliases)
                return

    # 5. Last resort: only a real path may be opened as a file.
    if "/" in clean or clean.startswith("~"):
        r = subprocess.run(["open", os.path.expanduser(clean)], capture_output=True, text=True, timeout=15)
        if r.returncode != 0:
            raise RuntimeError((r.stderr or "open failed").strip())
        return
    raise RuntimeError(f"Geen app of link gevonden voor '{target}'.")


def is_password_field_focused() -> bool:
    """Best-effort: is the focused UI element a secure (password) field?"""
    _require_mac()
    script = (
        'tell application "System Events"\n'
        '  try\n'
        '    set fe to focused UI element of (first application process whose frontmost is true)\n'
        '    return (role of fe is "AXSecureTextField")\n'
        '  on error\n'
        '    return false\n'
        '  end try\n'
        'end tell'
    )
    try:
        r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=5)
        return r.stdout.strip().lower() == "true"
    except Exception:
        return False


def find_by_description(description: str) -> Optional[tuple[int, int, int, int]]:
    """Best-effort: find a UI element whose title/name contains ``description``.

    Returns (x, y, w, h) in screen points, or None. Uses the macOS
    accessibility tree via AppleScript.
    """
    _require_mac()
    desc = description.strip().replace('"', '\\"')
    if not desc:
        return None
    script = (
        'tell application "System Events"\n'
        '  set frontProc to first application process whose frontmost is true\n'
        '  tell frontProc\n'
        '    try\n'
        '      set elems to entire contents of front window\n'
        '    on error\n'
        '      set elems to {}\n'
        '    end try\n'
        '    repeat with el in elems\n'
        '      try\n'
        '        set elName to (name of el as text)\n'
        '      on error\n'
        '        set elName to ""\n'
        '      end try\n'
        '      if elName contains "' + desc + '" then\n'
        '        try\n'
        '          set p to position of el\n'
        '          set s to size of el\n'
        '          return (item 1 of p as text) & "|" & (item 2 of p as text) & "|" & (item 1 of s as text) & "|" & (item 2 of s as text)\n'
        '        on error\n'
        '          -- skip elements whose geometry cannot be read\n'
        '        end try\n'
        '      end if\n'
        '    end repeat\n'
        '  end tell\n'
        'end tell\n'
        'return ""'
    )
    try:
        r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=10)
        out = r.stdout.strip()
        if not out:
            return None
        import re as _re
        nums = _re.findall(r"-?\d+", out)
        if len(nums) < 4:
            return None
        parts = [int(n) for n in nums[:4]]
        if len(parts) != 4:
            return None
        x, y, w, h = parts
        if w <= 0 or h <= 0:
            return None
        return x, y, w, h
    except Exception:
        return None


def front_app() -> str:
    _require_mac()
    script = 'tell application "System Events" to get name of first application process whose frontmost is true'
    try:
        r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=5)
        return r.stdout.strip() if r.returncode == 0 else ""
    except Exception:
        return ""


def front_window_bounds() -> Optional[tuple[int, int, int, int]]:
    """(x, y, w, h) of the frontmost app window in screen points, or None."""
    _require_mac()
    script = (
        'tell application "System Events"\n'
        '  set p to first application process whose frontmost is true\n'
        '  tell p\n'
        '    set pos to position of front window\n'
        '    set sz to size of front window\n'
        '    return (item 1 of pos) & "," & (item 2 of pos) & "," & (item 1 of sz) & "," & (item 2 of sz)\n'
        '  end tell\n'
        'end tell'
    )
    try:
        r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=5)
        if r.returncode != 0:
            return None
        parts = [int(float(p.strip())) for p in r.stdout.strip().split(",")]
        if len(parts) != 4:
            return None
        x, y, w, h = parts
        if w <= 0 or h <= 0:
            return None
        return x, y, w, h
    except Exception:
        return None


def screenshot_bytes(region: Optional[tuple[int, int, int, int]] = None, *, cursor: bool = False) -> bytes:
    """Capture the screen (or ``x,y,w,h`` region) as JPEG bytes."""
    _require_mac()
    fd, path = tempfile.mkstemp(prefix="jarvis-shot-", suffix=".jpg")
    os.close(fd)
    try:
        cmd = ["screencapture", "-x", "-t", "jpg"]
        if cursor:
            cmd.append("-C")
        if region is not None:
            x, y, w, h = region
            cmd.extend(["-R", f"{x},{y},{w},{h}"])
        cmd.append(path)
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
        if r.returncode != 0:
            raise RuntimeError(f"screencapture failed: {r.stderr.strip()}")
        with open(path, "rb") as handle:
            return handle.read()
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def execute_command(command: Command) -> str:
    """Run one parsed, safety-approved command. Returns a short result text."""
    verb, a = command.verb, command.args
    if verb == "move":
        move(a["x"], a["y"])
        return f"moved to {a['x']},{a['y']}"
    if verb == "click":
        click(a["x"], a["y"], a.get("button", "left"), int(a.get("count", 1) or 1))
        return f"clicked {a['x']},{a['y']}"
    if verb == "double":
        double(a["x"], a["y"])
        return f"double-clicked {a['x']},{a['y']}"
    if verb == "drag":
        drag(a["x1"], a["y1"], a["x2"], a["y2"])
        return f"dragged {a['x1']},{a['y1']} -> {a['x2']},{a['y2']}"
    if verb == "scroll":
        scroll(a["x"], a["y"], a["dx"], a["dy"])
        return f"scrolled by {a['dx']},{a['dy']}"
    if verb == "type":
        type_text(a["text"])
        return f"typed {len(a['text'])} chars"
    if verb == "press":
        press(a["keys"])
        return f"pressed {'+'.join(a['keys'])}"
    if verb == "open":
        open_target(a["text"])
        return f"opened {a['text']}"
    if verb == "wait":
        time.sleep(a["ms"] / 1000.0)
        return f"waited {a['ms']} ms"
    if verb == "say":
        return a.get("text", "")
    if verb == "done":
        return a.get("text", "done")
    raise ValueError(f"unsupported command {verb!r}")


__all__ = [
    "is_macos", "pointer_position", "move", "click", "double", "drag", "scroll",
    "type_text", "press", "open_target", "front_app", "front_window_bounds",
    "screenshot_bytes", "execute_command", "activate_app", "is_password_field_focused", "find_by_description",
]
