"""Reminders with a background scheduler (JARVIS_Desktop_AI-inspired).

Reminders are persisted to ``~/.myjarvis/reminders.json``.  A daemon thread
wakes periodically and marks overdue reminders as "due" so they can be
surfaced again after a restart.

Tools:
* ``reminder_add`` — add a reminder (text + due time in minutes from now, or ISO time).
* ``reminder_list`` — list pending/due reminders.
* ``reminder_ack`` — acknowledge (remove) a reminder.
"""

from __future__ import annotations

import json
import threading
import time
from datetime import datetime, timezone
from typing import Any

from myjarvis.core.config import DEFAULT_CONFIG_DIR
from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec

_REMINDERS_FILE = DEFAULT_CONFIG_DIR / "reminders.json"
_SCHEDULER_STARTED = False
_SCHEDULER_LOCK = threading.Lock()


def _load() -> list[dict[str, Any]]:
    if not _REMINDERS_FILE.exists():
        return []
    try:
        data = json.loads(_REMINDERS_FILE.read_text())
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _save(items: list[dict[str, Any]]) -> None:
    DEFAULT_CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    _REMINDERS_FILE.write_text(json.dumps(items, ensure_ascii=False, indent=2))


def _now() -> float:
    return time.time()


def _ensure_scheduler() -> None:
    global _SCHEDULER_STARTED
    with _SCHEDULER_LOCK:
        if _SCHEDULER_STARTED:
            return
        _SCHEDULER_STARTED = True
        t = threading.Thread(target=_loop, daemon=True, name="reminder_scheduler")
        t.start()


def _loop() -> None:
    while True:
        try:
            items = _load()
            changed = False
            now = _now()
            for it in items:
                if (
                    not it.get("done")
                    and not it.get("due")
                    and float(it.get("due_ts", 0)) <= now
                ):
                    it["due"] = True
                    changed = True
            if changed:
                _save(items)
        except Exception:
            pass
        time.sleep(30)


_ensure_scheduler()


def _parse_due(due: Any) -> float:
    if isinstance(due, bool):
        raise ValueError("invalid due")
    if isinstance(due, (int, float)):
        # minutes from now
        return _now() + float(due) * 60.0
    if isinstance(due, str):
        s = due.strip()
        if s.isdigit():
            return _now() + float(s) * 60.0
        # ISO timestamp
        try:
            dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp()
        except ValueError:
            raise ValueError("due must be minutes (number) or ISO timestamp")
    raise ValueError("due must be number or string")


@ToolRegistry.register("reminder_add")
class ReminderAddTool(BaseTool):
    tool_id = "reminder_add"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="reminder_add",
            description=(
                "Add a reminder. 'due' is minutes from now (number) "
                "or an ISO timestamp. "
                "Overdue reminders are restored after a restart."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "text": {"type": "string", "description": "What to remind about."},
                    "due": {
                        "description": "Minutes from now (number) or ISO timestamp.",
                        "oneOf": [{"type": "number"}, {"type": "string"}],
                    },
                },
                "required": ["text", "due"],
                "additionalProperties": False,
            },
            category="reminders",
        )

    def execute(self, **params: Any) -> ToolResult:
        text = str(params.get("text") or "").strip()
        if not text:
            return ToolResult(
                tool_name="reminder_add",
                content="Reminder text is required.",
                success=False,
            )
        try:
            due_ts = _parse_due(params.get("due"))
        except (TypeError, ValueError) as exc:
            return ToolResult(tool_name="reminder_add", content=str(exc), success=False)
        items = _load()
        rid = f"r{int(time.time() * 1000)}"
        items.append(
            {
                "id": rid,
                "text": text,
                "due_ts": due_ts,
                "due": False,
                "done": False,
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
        )
        _save(items)
        return ToolResult(
            tool_name="reminder_add",
            content=f"Reminder '{rid}' set.",
            success=True,
            metadata={"id": rid},
        )


@ToolRegistry.register("reminder_list")
class ReminderListTool(BaseTool):
    tool_id = "reminder_list"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="reminder_list",
            description="List pending and due reminders.",
            parameters={
                "type": "object",
                "properties": {},
                "additionalProperties": False,
            },
            category="reminders",
        )

    def execute(self, **params: Any) -> ToolResult:
        items = [it for it in _load() if not it.get("done")]
        if not items:
            return ToolResult(
                tool_name="reminder_list", content="No pending reminders.", success=True
            )
        lines = []
        for it in items:
            state = "DUE" if it.get("due") else "pending"
            lines.append(f"[{it['id']}] ({state}) {it['text']}")
        return ToolResult(
            tool_name="reminder_list", content="\n".join(lines), success=True
        )


@ToolRegistry.register("reminder_ack")
class ReminderAckTool(BaseTool):
    tool_id = "reminder_ack"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="reminder_ack",
            description="Acknowledge (remove) a reminder by id.",
            parameters={
                "type": "object",
                "properties": {"id": {"type": "string"}},
                "required": ["id"],
                "additionalProperties": False,
            },
            category="reminders",
        )

    def execute(self, **params: Any) -> ToolResult:
        rid = str(params.get("id") or "").strip()
        items = _load()
        before = len(items)
        items = [it for it in items if it.get("id") != rid]
        if len(items) == before:
            return ToolResult(
                tool_name="reminder_ack",
                content=f"Reminder '{rid}' not found.",
                success=False,
            )
        _save(items)
        return ToolResult(
            tool_name="reminder_ack", content=f"Acknowledged '{rid}'.", success=True
        )


__all__ = ["ReminderAddTool", "ReminderListTool", "ReminderAckTool"]
