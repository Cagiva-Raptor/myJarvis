"""Desktop control for macOS: screenshots, mouse, keyboard, scroll, drag, open.

Uses the screen backend in ``myjarvis.screen.desktop``. Screenshots return
base64 image data in ``metadata`` so a vision model can see the screen before
it acts. Requires Accessibility (clicks/keys) and Screen Recording
(screenshots) permissions for the process that hosts the backend.
"""

from __future__ import annotations

import base64
import os
import tempfile
from typing import Any

from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.screen import desktop
from myjarvis.server.local_request import LOCAL_ONLY_MESSAGE, is_local_client
from myjarvis.tools._stubs import BaseTool, ToolSpec


@ToolRegistry.register("desktop_control")
class DesktopControlTool(BaseTool):
    """Send mouse/keyboard events and take screenshots on macOS."""

    tool_id = "desktop_control"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="desktop_control",
            description=(
                "Control the macOS desktop: take a screenshot (returns an image "
                "the model can see), move, click, double-click, right-click, "
                "drag, scroll, type text, press a key or key combo, open an app "
                "or link, or read the pointer position and frontmost app."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": [
                            "screenshot", "move", "click", "double_click",
                            "right_click", "drag", "scroll", "type", "key",
                            "open", "pointer", "frontmost",
                        ],
                        "description": "Action to perform.",
                    },
                    "x": {"type": "integer", "description": "X coordinate."},
                    "y": {"type": "integer", "description": "Y coordinate."},
                    "x2": {"type": "integer", "description": "End X for drag."},
                    "y2": {"type": "integer", "description": "End Y for drag."},
                    "dx": {"type": "integer", "description": "Horizontal scroll amount."},
                    "dy": {"type": "integer", "description": "Vertical scroll amount (positive scrolls down)."},
                    "text": {"type": "string", "description": "Text to type or app/link to open."},
                    "key": {"type": "string", "description": "Key name (e.g. return, tab, escape) or combo like cmd+t."},
                    "modifiers": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Modifiers for key: command, shift, option, control.",
                    },
                    "path": {"type": "string", "description": "Screenshot output path (optional)."},
                },
                "required": ["action"],
            },
            category="system",
            requires_confirmation=True,
            timeout_seconds=30.0,
            required_capabilities=["code:execute"],
        )

    def execute(self, **params: Any) -> ToolResult:
        if not is_local_client():
            return ToolResult(tool_name="desktop_control", content=LOCAL_ONLY_MESSAGE, success=False)
        action = params.get("action")

        # Pilot safety rules: respect the emergency stop, never act in a
        # banking/payment/password app, and never type into a password field.
        from myjarvis.screen import pilot_rules
        from myjarvis.tools.desktop_safe import is_stopped

        if is_stopped():
            return ToolResult(
                tool_name="desktop_control",
                content="Emergency stop is ON. Action refused.",
                success=False,
            )
        _verb = {"double_click": "double", "right_click": "click", "key": "press"}.get(
            str(action), str(action)
        )
        _app = ""
        _acting = ("type", "press", "click", "double", "drag", "scroll", "move")
        if _verb in _acting and desktop.is_macos():
            try:
                _app = desktop.front_app() or ""
            except Exception:
                _app = ""
        _password = False
        if _verb == "type" and desktop.is_macos():
            try:
                _password = bool(desktop.is_password_field_focused())
            except Exception:
                _password = False
        _decision = pilot_rules.check_command(
            _verb,
            {"text": str(params.get("text") or "")},
            app=_app,
            password_field=_password,
            confirmed=True,
        )
        if _decision.action == "deny":
            return ToolResult(
                tool_name="desktop_control", content=_decision.reason, success=False
            )

        try:
            if action == "screenshot":
                path = params.get("path") or os.path.join(
                    tempfile.gettempdir(), "jarvis_screenshot.jpg"
                )
                data = desktop.screenshot_bytes()
                with open(path, "wb") as handle:
                    handle.write(data)
                return ToolResult(
                    tool_name="desktop_control",
                    content=f"Screenshot saved to {path}",
                    success=True,
                    metadata={
                        "path": path,
                        "screenshot_base64": base64.b64encode(data).decode("ascii"),
                        "mime_type": "image/jpeg",
                    },
                )

            if action == "move":
                desktop.move(int(params["x"]), int(params["y"]))
                return ToolResult(tool_name="desktop_control", content=f"Moved to ({params['x']}, {params['y']}).", success=True)

            if action in ("click", "double_click", "right_click"):
                x, y = int(params["x"]), int(params["y"])
                if action == "double_click":
                    desktop.double(x, y)
                    verb = "double click"
                elif action == "right_click":
                    desktop.click(x, y, "right", 1)
                    verb = "right click"
                else:
                    desktop.click(x, y, "left", 1)
                    verb = "click"
                return ToolResult(tool_name="desktop_control", content=f"{verb} at ({x}, {y}) done.", success=True)

            if action == "drag":
                desktop.drag(int(params["x"]), int(params["y"]), int(params["x2"]), int(params["y2"]))
                return ToolResult(tool_name="desktop_control", content="Drag done.", success=True)

            if action == "scroll":
                desktop.scroll(int(params.get("x", 0)), int(params.get("y", 0)), int(params.get("dx", 0)), int(params.get("dy", 0)))
                return ToolResult(tool_name="desktop_control", content="Scroll done.", success=True)

            if action == "type":
                text = params.get("text", "")
                desktop.type_text(text)
                return ToolResult(tool_name="desktop_control", content=f"Typed {len(text)} chars.", success=True)

            if action == "key":
                key = str(params.get("key") or "")
                modifiers = [str(m) for m in (params.get("modifiers") or [])]
                combo = "+".join(modifiers + [key]) if modifiers else key
                from myjarvis.screen.keys import parse_combo

                keys = parse_combo(combo)
                if not keys:
                    return ToolResult(tool_name="desktop_control", content=f"Unknown key: {combo}", success=False)
                desktop.press(keys)
                return ToolResult(tool_name="desktop_control", content=f"Key '{combo}' sent.", success=True)

            if action == "open":
                target = str(params.get("text") or "").strip()
                if not target:
                    return ToolResult(tool_name="desktop_control", content="open needs text (app or link).", success=False)
                desktop.open_target(target)
                return ToolResult(tool_name="desktop_control", content=f"Opened {target}.", success=True)

            if action == "pointer":
                x, y = desktop.pointer_position()
                return ToolResult(tool_name="desktop_control", content=f"Pointer at ({x}, {y}).", success=True, metadata={"x": x, "y": y})

            if action == "frontmost":
                app = desktop.front_app()
                bounds = desktop.front_window_bounds()
                return ToolResult(
                    tool_name="desktop_control",
                    content=f"Frontmost app: {app or 'unknown'}",
                    success=True,
                    metadata={"app": app, "bounds": list(bounds) if bounds else None},
                )

            return ToolResult(tool_name="desktop_control", content=f"Unknown action: {action}", success=False)
        except Exception as exc:  # noqa: BLE001
            return ToolResult(tool_name="desktop_control", content=f"{action} failed: {exc}", success=False)


__all__ = ["DesktopControlTool"]
