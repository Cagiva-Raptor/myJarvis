"""Tests for the redacted action log and its HTTP route."""

from __future__ import annotations

import pytest

from myjarvis.security import action_log


@pytest.fixture(autouse=True)
def _clean_log():
    action_log.clear_actions()
    yield
    action_log.clear_actions()


def test_log_redacts_and_returns_newest_first():
    action_log.log_action(
        "shell_exec",
        {"cmd": "echo sk-ant-1234567890abcdefghij"},
        "token=sk-ant-1234567890abcdefghij",
        success=True,
        channel="agent-1",
        latency_ms=12.5,
    )
    action_log.log_action("web_search", {"q": "weather"}, "It is sunny", success=False)
    rows = action_log.recent_actions(10)
    assert [r["tool"] for r in rows] == ["web_search", "shell_exec"]
    shell = rows[1]
    assert (
        shell["success"] is True
        and shell["channel"] == "agent-1"
        and shell["latency_ms"] == 12.5
    )
    assert "sk-ant-1234567890abcdefghij" not in shell["args"]
    assert "sk-ant-1234567890abcdefghij" not in shell["result"]
    assert action_log.recent_actions(1)[0]["tool"] == "web_search"
    assert action_log.clear_actions() == 2
    assert action_log.recent_actions() == []


def test_action_routes_list_and_clear(monkeypatch):
    fastapi = pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient

    from myjarvis.server import action_routes

    action_log.log_action("calculator", {"expression": "2+2"}, "4")
    app = fastapi.FastAPI()
    app.include_router(action_routes.router)
    client = TestClient(app)

    data = client.get("/v1/actions?limit=5").json()
    assert data["count"] == 1 and data["actions"][0]["tool"] == "calculator"

    monkeypatch.setattr(action_routes, "is_local_request", lambda request: False)
    assert client.delete("/v1/actions").status_code == 403

    monkeypatch.setattr(action_routes, "is_local_request", lambda request: True)
    assert client.delete("/v1/actions").json() == {"deleted": 1}
    assert client.get("/v1/actions").json()["count"] == 0
