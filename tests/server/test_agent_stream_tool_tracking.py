"""Two chat requests on one agent must not swap each other's tool hook."""

from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace

from myjarvis.server import routes


class _Executor:
    def execute(self, tool_call):
        return SimpleNamespace(content=f"result-{tool_call.name}", success=True)


class _Agent:
    def __init__(self) -> None:
        self._model = "test-model"
        self._executor = _Executor()

    def run(self, input_text, context=None):
        # Let the other request start and try to install its own wrapper.
        time.sleep(0.05)
        self._executor.execute(SimpleNamespace(name=input_text, arguments="{}"))
        return SimpleNamespace(content=f"answer-{input_text}", metadata={})


def _request(text: str):
    return SimpleNamespace(
        messages=[SimpleNamespace(role="user", content=text, images=None)]
    )


async def _collect(agent, text: str) -> str:
    response = await routes._handle_agent_stream(agent, "test-model", _request(text))
    parts = []
    async for part in response.body_iterator:
        parts.append(part.decode() if isinstance(part, bytes) else part)
    return "".join(parts)


def test_concurrent_requests_keep_their_own_tool_events():
    agent = _Agent()

    async def run_both():
        return await asyncio.gather(
            _collect(agent, "tool_a"),
            _collect(agent, "tool_b"),
        )

    out_a, out_b = asyncio.run(run_both())

    assert "tool_call_start" in out_a
    assert "tool_call_start" in out_b
    assert "tool_a" in out_a
    assert "tool_b" in out_b
    # No cross-talk: each stream carries only its own call.
    assert "tool_b" not in out_a
    assert "tool_a" not in out_b
    # The wrapper is removed again, so the executor keeps its own method.
    assert agent._executor.execute.__func__ is _Executor.execute
