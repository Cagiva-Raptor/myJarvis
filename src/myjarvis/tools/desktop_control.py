"""Basic desktop control for macOS via CoreGraphics (ctypes) and screencapture.

This helper can take screenshots and send mouse/keyboard events through
macOS CoreGraphics. It does NOT give the agent vision: the agent cannot see
the screen, so clicks are blind. Use coordinates you know.
Requires Accessibility (for clicks/keys) and Screen Recording (for screenshots)
permissions for the process that hosts the backend. Events are posted by this
process itself, so macOS attributes them to this app bundle ("Jarvis").
"""

from __future__ import annotations

import ctypes
import os
import subprocess
import tempfile
import time
from typing import Any

from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec


# --- CoreGraphics via ctypes -------------------------------------------------

_CG = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")


class _CGPoint(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]


# function signatures
_CG.CGEventCreateMouseEvent.restype = ctypes.c_void_p
_CG.CGEventCreateMouseEvent.argtypes = [
    ctypes.c_void_p,
    ctypes.c_uint32,
    _CGPoint,
    ctypes.c_uint32,
]
_CG.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
_CG.CGEventCreateKeyboardEvent.restype = ctypes.c_void_p
_CG.CGEventCreateKeyboardEvent.argtypes = [
    ctypes.c_void_p,
    ctypes.c_uint16,
    ctypes.c_bool,
]
_CG.CGEventKeyboardSetUnicodeString.argtypes = [
    ctypes.c_void_p,
    ctypes.c_size_t,
    ctypes.POINTER(ctypes.c_uint16),
]
_CG.CGEventSetFlags.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
_CG.CGEventSetIntegerValueField.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int64]

# constants
_KCG_HID_EVENT_TAP = 0
_KCG_EVENT_LEFT_MOUSE_DOWN = 1
_KCG_EVENT_LEFT_MOUSE_UP = 2
_KCG_MOUSE_BUTTON_LEFT = 0
_KCG_EVENT_FLAG_MASK_SHIFT = 0x00020000
_KCG_EVENT_FLAG_MASK_CONTROL = 0x00040000
_KCG_EVENT_FLAG_MASK_ALTERNATE = 0x00080000
_KCG_EVENT_FLAG_MASK_COMMAND = 0x00100000
_KCG_MOUSE_EVENT_CLICK_STATE = 1

_MOD_FLAGS = {
    "command": _KCG_EVENT_FLAG_MASK_COMMAND,
    "shift": _KCG_EVENT_FLAG_MASK_SHIFT,
    "option": _KCG_EVENT_FLAG_MASK_ALTERNATE,
    "control": _KCG_EVENT_FLAG_MASK_CONTROL,
}

_KEY_CODES = {
    "return": 36,
    "enter": 36,
    "tab": 48,
    "escape": 53,
    "space": 49,
    "delete": 51,
    "backspace": 51,
    "up": 126,
    "down": 125,
    "left": 123,
    "right": 124,
}


def _post_mouse(x: int, y: int, clicks: int = 1) -> None:
    point = _CGPoint(float(x), float(y))
    for i in range(clicks):
        state = i + 1
        down = _CG.CGEventCreateMouseEvent(None, _KCG_EVENT_LEFT_MOUSE_DOWN, point, _KCG_MOUSE_BUTTON_LEFT)
        _CG.CGEventSetIntegerValueField(down, _KCG_MOUSE_EVENT_CLICK_STATE, state)
        _CG.CGEventPost(_KCG_HID_EVENT_TAP, down)
        time.sleep(0.02)
        up = _CG.CGEventCreateMouseEvent(None, _KCG_EVENT_LEFT_MOUSE_UP, point, _KCG_MOUSE_BUTTON_LEFT)
        _CG.CGEventSetIntegerValueField(up, _KCG_MOUSE_EVENT_CLICK_STATE, state)
        _CG.CGEventPost(_KCG_HID_EVENT_TAP, up)
        if i < clicks - 1:
            time.sleep(0.05)


def _type_text(text: str) -> None:
    for ch in text:
        code = ord(ch)
        if code <= 0xFFFF:
            units = [code]
        else:
            code -= 0x10000
            units = [0xD800 + (code >> 10), 0xDC00 + (code & 0x3FF)]
        arr = (ctypes.c_uint16 * len(units))(*units)
        down = _CG.CGEventCreateKeyboardEvent(None, 0, True)
        _CG.CGEventKeyboardSetUnicodeString(down, len(units), arr)
        _CG.CGEventPost(_KCG_HID_EVENT_TAP, down)
        time.sleep(0.01)
        up = _CG.CGEventCreateKeyboardEvent(None, 0, False)
        _CG.CGEventKeyboardSetUnicodeString(up, len(units), arr)
        _CG.CGEventPost(_KCG_HID_EVENT_TAP, up)
        time.sleep(0.01)


def _send_key(key: str, modifiers: list[str]) -> None:
    flags = 0
    for m in modifiers or []:
        flags |= _MOD_FLAGS.get(m, 0)
    kl = key.lower()
    if kl in _KEY_CODES:
        code = _KEY_CODES[kl]
        down = _CG.CGEventCreateKeyboardEvent(None, code, True)
        if flags:
            _CG.CGEventSetFlags(down, flags)
        _CG.CGEventPost(_KCG_HID_EVENT_TAP, down)
        time.sleep(0.01)
        up = _CG.CGEventCreateKeyboardEvent(None, code, False)
        if flags:
            _CG.CGEventSetFlags(up, flags)
        _CG.CGEventPost(_KCG_HID_EVENT_TAP, up)
    else:
        # treat as a character keystroke
        _type_text(key)


@ToolRegistry.register("desktop_control")
class DesktopControlTool(BaseTool):
    """Send mouse/keyboard events and take screenshots on macOS."""

    tool_id = "desktop_control"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="desktop_control",
            description=(
                "Basic macOS desktop control: take a screenshot, click, "
                "double-click, type text, or press a key. Blind (no vision)."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": [
                            "screenshot",
                            "click",
                            "double_click",
                            "type",
                            "key",
                        ],
                        "description": "Action to perform.",
                    },
                    "x": {"type": "integer", "description": "X coordinate for click."},
                    "y": {"type": "integer", "description": "Y coordinate for click."},
                    "text": {
                        "type": "string",
                        "description": "Text to type (action=type).",
                    },
                    "key": {
                        "type": "string",
                        "description": "Key name for action=key (e.g. return, tab, escape).",
                    },
                    "modifiers": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Modifiers for key: command, shift, option, control.",
                    },
                    "path": {
                        "type": "string",
                        "description": "Screenshot output path (optional).",
                    },
                },
                "required": ["action"],
            },
            category="system",
            requires_confirmation=True,
            timeout_seconds=30.0,
            required_capabilities=["code:execute"],
        )

    def execute(self, **params: Any) -> ToolResult:
        action = params.get("action")
        if action == "screenshot":
            path = params.get("path") or os.path.join(
                tempfile.gettempdir(), "jarvis_screenshot.png"
            )
            try:
                r = subprocess.run(
                    ["screencapture", "-x", path],
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
            except Exception as exc:  # noqa: BLE001
                return ToolResult(
                    tool_name="desktop_control",
                    content=f"screencapture failed: {exc}",
                    success=False,
                )
            if r.returncode != 0:
                return ToolResult(
                    tool_name="desktop_control",
                    content=f"screencapture error: {r.stderr.strip()}",
                    success=False,
                )
            return ToolResult(
                tool_name="desktop_control",
                content=f"Screenshot saved to {path}",
                success=True,
                metadata={"path": path},
            )

        if action in ("click", "double_click"):
            x = params.get("x")
            y = params.get("y")
            if x is None or y is None:
                return ToolResult(
                    tool_name="desktop_control",
                    content="x and y are required for click.",
                    success=False,
                )
            try:
                _post_mouse(
                    int(x),
                    int(y),
                    clicks=2 if action == "double_click" else 1,
                )
            except Exception as exc:  # noqa: BLE001
                return ToolResult(
                    tool_name="desktop_control",
                    content=f"click failed: {exc}",
                    success=False,
                )
            verb = "double click" if action == "double_click" else "click"
            return ToolResult(
                tool_name="desktop_control",
                content=f"{verb} at ({x}, {y}) done.",
                success=True,
            )

        if action == "type":
            text = params.get("text", "")
            try:
                _type_text(text)
            except Exception as exc:  # noqa: BLE001
                return ToolResult(
                    tool_name="desktop_control",
                    content=f"type failed: {exc}",
                    success=False,
                )
            return ToolResult(
                tool_name="desktop_control",
                content=f"Typed {len(text)} chars.",
                success=True,
            )

        if action == "key":
            key = params.get("key") or ""
            modifiers = params.get("modifiers") or []
            try:
                _send_key(key, modifiers)
            except Exception as exc:  # noqa: BLE001
                return ToolResult(
                    tool_name="desktop_control",
                    content=f"key failed: {exc}",
                    success=False,
                )
            return ToolResult(
                tool_name="desktop_control",
                content=f"Key '{key}' sent.",
                success=True,
            )

        return ToolResult(
            tool_name="desktop_control",
            content=f"Unknown action: {action}",
            success=False,
        )


__all__ = ["DesktopControlTool"]
