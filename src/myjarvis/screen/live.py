"""EXPERIMENTAL: Live mode scaffold.

The session container and tools (act, find, check, say, task) work. Realtime
streaming providers are not implemented. Adapted from Freefall's Live mode (MIT).
"""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Dict, List, Optional

from myjarvis.screen.agent import ScreenAgent, get_default_agent

EXPERIMENTAL = True


class LiveState(str, Enum):
    IDLE = "idle"
    RUNNING = "running"
    STOPPED = "stopped"


@dataclass
class LiveToolCall:
    name: str
    args: Dict[str, Any] = field(default_factory=dict)
    ts: float = field(default_factory=time.time)


class LiveSession:
    def __init__(self, agent: Optional[ScreenAgent] = None) -> None:
        self.agent = agent or get_default_agent()
        self.state = LiveState.IDLE
        self.history: List[LiveToolCall] = []
        self._lock = threading.Lock()
        self._started_at: Optional[float] = None

    def tool_act(self, lines: List[str], *, confirmed: bool = False, mode: Optional[str] = None) -> Dict[str, Any]:
        self.history.append(LiveToolCall("act", {"lines": lines}))
        return self.agent.run_lines(lines, confirmed=confirmed, mode=mode)

    def tool_find(self, description: str) -> Dict[str, Any]:
        self.history.append(LiveToolCall("find", {"description": description}))
        return self.agent.find(description)

    def tool_check(self, question: str = "") -> Dict[str, Any]:
        self.history.append(LiveToolCall("check", {"question": question}))
        obs = self.agent.observe(include_image=True)
        return {"question": question, "observation": obs}

    def tool_say(self, text: str) -> Dict[str, Any]:
        self.history.append(LiveToolCall("say", {"text": text}))
        return self.agent.speak(text)

    def tool_task(self, goal: str) -> Dict[str, Any]:
        self.history.append(LiveToolCall("task", {"goal": goal}))
        return {"goal": goal, "status": "queued"}

    TOOL_DISPATCH = {
        "act": lambda s, a: s.tool_act(a.get("lines", []), confirmed=a.get("confirmed", False), mode=a.get("mode")),
        "find": lambda s, a: s.tool_find(a.get("description", "")),
        "check": lambda s, a: s.tool_check(a.get("question", "")),
        "say": lambda s, a: s.tool_say(a.get("text", "")),
        "task": lambda s, a: s.tool_task(a.get("goal", "")),
    }

    def call_tool(self, name: str, args: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        fn = self.TOOL_DISPATCH.get(name)
        if fn is None:
            return {"ok": False, "error": f"unknown tool {name}"}
        try:
            return fn(self, args or {})
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": str(exc)}

    def start(self) -> Dict[str, Any]:
        with self._lock:
            if self.state is LiveState.RUNNING:
                return {"ok": True, "state": self.state.value}
            self.state = LiveState.RUNNING
            self._started_at = time.time()
            self.history.clear()
        return {"ok": True, "state": self.state.value}

    def stop(self) -> Dict[str, Any]:
        with self._lock:
            if self.state is not LiveState.RUNNING:
                return {"ok": True, "state": self.state.value}
            self.state = LiveState.STOPPED
        return {"ok": True, "state": self.state.value}

    def status(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "state": self.state.value,
                "started_at": self._started_at,
                "tool_calls": len(self.history),
                "experimental": EXPERIMENTAL,
            }


_SESSION: Optional[LiveSession] = None
_SESSION_LOCK = threading.Lock()


def get_live_session() -> LiveSession:
    global _SESSION
    with _SESSION_LOCK:
        if _SESSION is None:
            _SESSION = LiveSession(agent=get_default_agent())
        return _SESSION


__all__ = ["LiveState", "LiveSession", "get_live_session", "EXPERIMENTAL"]
