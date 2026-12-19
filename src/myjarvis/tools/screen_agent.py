"""Screen agent tool: observe the screen, run command lines, instant commands,
switch modes, manage per-app notes and ask quick structured decisions.

All acting commands pass through the safety gate (dry-run, drive, guide and
confirmation for risky actions such as send/delete/pay/credentials).
"""

from __future__ import annotations

from typing import Any, Dict, List

from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.screen import app_notes
from myjarvis.screen.agent import ScreenAgent, get_default_agent
from myjarvis.screen.decisions import Question
from myjarvis.server.local_request import LOCAL_ONLY_MESSAGE, is_local_client
from myjarvis.tools._stubs import BaseTool, ToolSpec

_AGENT = get_default_agent()


@ToolRegistry.register("screen_agent")
class ScreenAgentTool(BaseTool):
    tool_id = "screen_agent"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="screen_agent",
            description=(
                "Screen-aware desktop agent. Actions: observe (screenshot + "
                "pointer + front app), act (run command lines such as "
                "'click 100 200', 'scroll 500 400 0 360', 'type \"hi\"', "
                "'press cmd+t', 'open \"Safari\"'), instant (run a short voice "
                "command like 'scroll down' or 'open Safari'), mode "
                "(dry_run|drive|guide|background), status, stop, reset, notes_get, "
                "notes_set, decide (structured yes/no or choice questions), "
                "find (find a UI element by description), speak (spoken reply), "
                "live_start, live_stop, live_status, live_tool (act/find/check/say/task)."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": [
                            "observe", "act", "instant", "mode", "status",
                            "stop", "reset", "notes_get", "notes_set", "decide",
                            "find", "speak",
                            "live_start", "live_stop", "live_status", "live_tool",
                        ],
                    },
                    "lines": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Command lines for action=act.",
                    },
                    "text": {"type": "string", "description": "Voice command, app name or decision context."},
                "tool": {"type": "string", "description": "Live tool name: act, find, check, say, task."},
                "live_args": {"type": "object", "description": "Arguments for live_tool."},
                    "mode": {"type": "string", "enum": ["dry_run", "drive", "guide"]},
                    "confirmed": {"type": "boolean", "description": "User confirmed a risky action."},
                    "include_image": {"type": "boolean", "description": "Include screenshot base64 in observe."},
                    "app": {"type": "string", "description": "App name for notes."},
                    "note": {"type": "string", "description": "Note text for notes_set."},
                    "questions": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": {"type": "string"},
                                "kind": {"type": "string", "enum": ["predicate", "choice", "score"]},
                                "instructions": {"type": "string"},
                                "options": {"type": "array", "items": {"type": "string"}},
                                "levels": {"type": "integer"},
                            },
                            "required": ["name", "kind"],
                        },
                    },
                },
                "required": ["action"],
            },
            category="system",
            requires_confirmation=False,
            timeout_seconds=60.0,
            required_capabilities=["code:execute"],
        )

    def execute(self, **params: Any) -> ToolResult:
        if not is_local_client():
            return ToolResult(tool_name="screen_agent", content=LOCAL_ONLY_MESSAGE, success=False)
        action = params.get("action")
        try:
            if action == "observe":
                data = _AGENT.observe(include_image=bool(params.get("include_image")))
                content = (
                    f"Screen {data.get('frame', {}).get('width', '?')}x"
                    f"{data.get('frame', {}).get('height', '?')}, mode {data['mode']}, "
                    f"front app {data.get('front_app') or 'unknown'}, "
                    f"pointer {data.get('pointer')}"
                )
                return ToolResult(tool_name="screen_agent", content=content, success=bool(data.get("ok")), metadata=data)

            if action == "act":
                lines = params.get("lines") or []
                if isinstance(lines, str):
                    lines = lines.splitlines()
                data = _AGENT.run_lines(
                    [str(x) for x in lines],
                    confirmed=bool(params.get("confirmed")),
                    mode=params.get("mode"),
                )
                summary = "; ".join(
                    f"{r['line']} -> {r['status']}" + (f" ({r.get('reason')})" if r.get("reason") else "")
                    for r in data["results"]
                )
                return ToolResult(tool_name="screen_agent", content=summary or "No commands.", success=data["ok"], metadata=data)

            if action == "instant":
                data = _AGENT.run_instant(
                    str(params.get("text") or ""),
                    confirmed=bool(params.get("confirmed")),
                    mode=params.get("mode"),
                )
                if not data.get("matched"):
                    return ToolResult(tool_name="screen_agent", content="No instant command matched.", success=True, metadata=data)
                return ToolResult(tool_name="screen_agent", content=str(data.get("lines") or data.get("error") or ""), success=bool(data.get("ok")), metadata=data)

            if action == "mode":
                return ToolResult(tool_name="screen_agent", content=str(_AGENT.set_mode(str(params.get("mode") or "drive"))), success=True)

            if action == "status":
                return ToolResult(tool_name="screen_agent", content=str(_AGENT.status()), success=True, metadata=_AGENT.status())

            if action == "stop":
                return ToolResult(tool_name="screen_agent", content="Screen agent stopped.", success=True, metadata=_AGENT.stop())

            if action == "reset":
                return ToolResult(tool_name="screen_agent", content="Screen agent resumed.", success=True, metadata=_AGENT.reset())

            if action == "notes_get":
                app = str(params.get("app") or "")
                return ToolResult(tool_name="screen_agent", content=app_notes.get_notes(app) or "(no notes)", success=True)

            if action == "notes_set":
                app_notes.set_notes(str(params.get("app") or ""), str(params.get("note") or ""))
                return ToolResult(tool_name="screen_agent", content="Notes saved.", success=True)

            if action == "decide":
                raw_questions: List[Dict[str, Any]] = params.get("questions") or []
                questions = [
                    Question(
                        name=str(q.get("name") or ""),
                        kind=str(q.get("kind") or "predicate"),
                        instructions=str(q.get("instructions") or ""),
                        options=tuple(q.get("options") or ()),
                        levels=q.get("levels"),
                    )
                    for q in raw_questions
                ]
                answers = _AGENT.decide(questions, text=str(params.get("text") or ""))
                payload = [
                    {
                        "name": a.name,
                        "kind": a.kind,
                        "probability": a.probability,
                        "choice": a.choice,
                        "score": a.score,
                    }
                    for a in answers
                ]
                return ToolResult(tool_name="screen_agent", content=str(payload), success=True, metadata={"answers": payload})

            if action == "find":
                data = _AGENT.find(str(params.get("text") or ""))
                return ToolResult(
                    tool_name="screen_agent",
                    content=str(data),
                    success=bool(data.get("ok")),
                    metadata=data,
                )

            if action == "speak":
                data = _AGENT.speak(str(params.get("text") or ""))
                return ToolResult(
                    tool_name="screen_agent",
                    content=str(data),
                    success=bool(data.get("ok")),
                    metadata=data,
                )

            if action == "live_start":
                from myjarvis.screen.live import get_live_session

                data = get_live_session().start()
                return ToolResult(tool_name="screen_agent", content=str(data), success=bool(data.get("ok")), metadata=data)

            if action == "live_stop":
                from myjarvis.screen.live import get_live_session

                data = get_live_session().stop()
                return ToolResult(tool_name="screen_agent", content=str(data), success=True, metadata=data)

            if action == "live_status":
                from myjarvis.screen.live import get_live_session

                data = get_live_session().status()
                return ToolResult(tool_name="screen_agent", content=str(data), success=True, metadata=data)

            if action == "live_tool":
                from myjarvis.screen.live import get_live_session

                tool_name = str(params.get("tool") or "")
                args = params.get("live_args") or {}
                if not isinstance(args, dict):
                    args = {}
                data = get_live_session().call_tool(tool_name, args)
                return ToolResult(tool_name="screen_agent", content=str(data), success=bool(data.get("ok", True)), metadata=data)

            return ToolResult(tool_name="screen_agent", content=f"Unknown action: {action}", success=False)
        except Exception as exc:  # noqa: BLE001
            return ToolResult(tool_name="screen_agent", content=f"screen_agent failed: {exc}", success=False)


__all__ = ["ScreenAgentTool"]
