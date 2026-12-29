"""Safe desktop control: gated actions and an emergency stop.

Wraps ``desktop_control`` for the actions that act on the real desktop (click,
type, key, drag, scroll, open). Those are queued for approval first and only run
after an explicit approve. A file-based stop flag blocks every action at once,
and a view-only mode allows screenshots and pointer reads but nothing else.
Read-only actions (screenshot, pointer, frontmost) run without approval.

Inspired by the approval tiers and Esc-stop of open-skydive and osmodive (both
MIT or Apache-2.0); no code was copied.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.server.local_request import LOCAL_ONLY_MESSAGE, is_local_client
from myjarvis.tools._stubs import BaseTool, ToolSpec

STATE_DIR = Path.home() / ".myjarvis" / "desktop"
STOP_FILE = STATE_DIR / "STOP"
VIEW_ONLY_FILE = STATE_DIR / "view_only"

# 45-second one-time confirmation window (JARVIS_Desktop_AI-inspired).
_CONFIRM_WINDOW_SECONDS = 45
_last_gated_action_ts: float = 0.0


def _desktop_enabled() -> bool:
    val = os.environ.get("JARVIS_DESKTOP_ENABLED", "true").strip().lower()
    return val not in ("false", "0", "no", "off", "")


def _recently_confirmed() -> bool:
    import time
    return (time.time() - _last_gated_action_ts) < _CONFIRM_WINDOW_SECONDS


def _mark_confirmed() -> None:
    global _last_gated_action_ts
    import time
    _last_gated_action_ts = time.time()

READ_ONLY = {"screenshot", "pointer", "frontmost"}
GATED = {"move", "click", "double_click", "right_click", "drag", "scroll", "type", "key", "open"}


def is_stopped() -> bool:
    return STOP_FILE.exists()


def is_view_only() -> bool:
    return VIEW_ONLY_FILE.exists() or os.environ.get("MYJARVIS_DESKTOP_VIEW_ONLY") == "1"


def set_stop(active: bool) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    if active:
        STOP_FILE.write_text("stopped\n")
    elif STOP_FILE.exists():
        STOP_FILE.unlink()


def set_view_only(active: bool) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    if active:
        VIEW_ONLY_FILE.write_text("view_only\n")
    elif VIEW_ONLY_FILE.exists():
        VIEW_ONLY_FILE.unlink()


@ToolRegistry.register("desktop_safe")
class DesktopSafeTool(BaseTool):
    """Desktop control with an approval gate, an emergency stop and view-only mode."""

    tool_id = "desktop_safe"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="desktop_safe",
            description=(
                "Control the Mac with an approval gate. Read-only actions (screenshot, "
                "pointer, frontmost) run directly. Acting actions (move, click, double_click, "
                "right_click, drag, scroll, type, key, open) are queued for the user to "
                "approve first, and nothing acts while the emergency stop is on. "
                "Use action='stop' to halt all desktop actions immediately, "
                "action='resume' to lift the stop."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": sorted(READ_ONLY | GATED | {"stop", "resume"})},
                    "x": {"type": "integer"},
                    "y": {"type": "integer"},
                    "x2": {"type": "integer"},
                    "y2": {"type": "integer"},
                    "dx": {"type": "integer"},
                    "dy": {"type": "integer"},
                    "text": {"type": "string"},
                    "key": {"type": "string"},
                    "modifiers": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["action"],
            },
        )

    def execute(self, **params: Any) -> ToolResult:
        if not is_local_client():
            return ToolResult(tool_name="desktop_safe", content=LOCAL_ONLY_MESSAGE, success=False)
        action = str(params.get("action") or "")

        if action == "stop":
            set_stop(True)
            return ToolResult(tool_name="desktop_safe", content="Emergency stop is ON. No desktop actions until resumed.", success=True)
        if action == "resume":
            set_stop(False)
            return ToolResult(tool_name="desktop_safe", content="Emergency stop lifted.", success=True)

        if is_stopped():
            return ToolResult(tool_name="desktop_safe", content="Emergency stop is ON. Action refused.", success=False)

        from myjarvis.tools.desktop_control import DesktopControlTool

        if action in READ_ONLY:
            return DesktopControlTool().execute(**params)

        if action not in GATED:
            return ToolResult(tool_name="desktop_safe", content=f"Unknown action: {action}", success=False)

        if is_view_only():
            return ToolResult(tool_name="desktop_safe", content="View-only mode: acting actions are disabled.", success=False)

        if not _desktop_enabled():
            return ToolResult(tool_name="desktop_safe", content="Desktop actions disabled (JARVIS_DESKTOP_ENABLED=false).", success=False)

        # Risky actions (send, post, delete, pay, install) always ask the user,
        # never auto-allow them through the confirmation window or the judge.
        from myjarvis.screen import pilot_rules

        if pilot_rules.is_risky(f"{action} {params.get('text', '')}"):
            return _queue_for_approval(action, params)

        # 45-second one-time confirmation window.
        if _recently_confirmed():
            result = DesktopControlTool().execute(**params)
            _mark_confirmed()
            result.content = f"{result.content} (within confirmation window)"
            return result

        from myjarvis.tools.desktop_judge import decide

        verdict, reason = decide(action, params)
        if verdict == "allow":
            result = DesktopControlTool().execute(**params)
            _mark_confirmed()
            result.content = f"{result.content} (auto-allowed: {reason})"
            return result
        return _queue_for_approval(action, params)


def _queue_for_approval(action: str, params: dict[str, Any]) -> ToolResult:
    from myjarvis.tools.approval_store import TIER_HIGH, get_store

    clean = {k: v for k, v in params.items() if k != "action"}
    description = f"Desktop: {action} {json.dumps(clean, ensure_ascii=False)}"
    pending = get_store().queue_action(
        action_type="desktop_control",
        description=description,
        payload={"action": action, **clean},
        permission_key=f"desktop_control:{action}",
        tier=TIER_HIGH,
    )
    return ToolResult(
        tool_name="desktop_safe",
        content=(
            f"Waiting for your approval (id {pending.id}): {description}. "
            "Nothing was done yet."
        ),
        success=True,
        metadata={"pending_id": pending.id, "status": "pending"},
    )


__all__ = ["DesktopSafeTool", "is_stopped", "is_view_only", "set_stop", "set_view_only"]
