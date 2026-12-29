"""Screen control must only act on the Mac that runs the server.

A HUD on another device (laptop over the LAN or Tailscale) must never open
apps, click or type on this Mac.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from myjarvis.server import local_request, screen_routes
from myjarvis.server.local_request import (
    LOCAL_ONLY_MESSAGE,
    LocalClientMiddleware,
    is_local_client,
    is_local_request,
    reset_local_client,
    set_local_client,
)


def _request(host: str, client_host: str, **headers: str):
    all_headers = {"host": host, **headers}
    return SimpleNamespace(headers=all_headers, client=SimpleNamespace(host=client_host))


@pytest.mark.parametrize(
    "req",
    [
        _request("127.0.0.1:8000", "127.0.0.1"),
        _request("localhost:8000", "127.0.0.1"),
        _request("[::1]:8000", "::1"),
        _request("localhost", "::1"),
    ],
)
def test_local_requests_are_local(req):
    assert is_local_request(req) is True


@pytest.mark.parametrize(
    "req",
    [
        # HUD on another device through Tailscale serve: loopback peer, proxy headers.
        _request(
            "mini-van-jurgen.tail3d6a66.ts.net:8000",
            "127.0.0.1",
            **{"x-forwarded-for": "100.64.0.8"},
        ),
        # Tailscale serve keeping Host localhost would still carry X-Forwarded-*.
        _request(
            "localhost:8000",
            "127.0.0.1",
            **{"x-forwarded-for": "100.64.0.8"},
        ),
        # Direct LAN request from a laptop.
        _request("192.168.1.40:8000", "192.168.1.40"),
        # Host is localhost but the peer is not loopback.
        _request("localhost:8000", "192.168.1.40"),
        # Public tunnel hostname.
        _request("jarvis.example.com", "127.0.0.1", forwarded="for=100.64.0.8"),
    ],
)
def test_remote_requests_are_not_local(req):
    assert is_local_request(req) is False


def test_context_defaults_to_local_and_can_be_marked_remote():
    # Outside an HTTP request (CLI, MCP, tests) actions stay allowed.
    assert is_local_client() is True
    token = set_local_client(False)
    try:
        assert is_local_client() is False
    finally:
        reset_local_client(token)
    assert is_local_client() is True


def test_screen_tools_are_blocked_for_remote_requests(monkeypatch):
    from myjarvis.tools.desktop_control import DesktopControlTool
    from myjarvis.tools.screen_agent import ScreenAgentTool
    import myjarvis.tools.desktop_control as desktop_control_module
    import myjarvis.tools.screen_agent as screen_agent_module

    called = []
    monkeypatch.setattr(
        desktop_control_module.desktop,
        "open_target",
        lambda target: called.append(target),
    )
    monkeypatch.setattr(
        screen_agent_module._AGENT,
        "run_instant",
        lambda *a, **k: called.append("instant") or {"matched": True, "ok": True},
    )

    token = set_local_client(False)
    try:
        opened = DesktopControlTool().execute(action="open", text="camera view")
        instant = ScreenAgentTool().execute(action="instant", text="open camera view")
    finally:
        reset_local_client(token)

    assert opened.success is False
    assert opened.content == LOCAL_ONLY_MESSAGE
    assert instant.success is False
    assert instant.content == LOCAL_ONLY_MESSAGE
    assert called == []


def test_screen_tools_still_run_for_local_requests(monkeypatch):
    from myjarvis.tools.desktop_control import DesktopControlTool
    from myjarvis.tools.screen_agent import ScreenAgentTool
    import myjarvis.tools.desktop_control as desktop_control_module
    import myjarvis.tools.screen_agent as screen_agent_module

    called = []
    monkeypatch.setattr(
        desktop_control_module.desktop,
        "open_target",
        lambda target: called.append(("open", target)),
    )
    monkeypatch.setattr(
        screen_agent_module._AGENT,
        "run_instant",
        lambda text, **kwargs: (
            called.append(("instant", text))
            or {"matched": True, "ok": True, "lines": ["scroll 0 0 0 360"]}
        ),
    )

    # A real emergency stop flag on the developer's Mac must not leak into this test.
    import myjarvis.tools.desktop_safe as desktop_safe_module

    monkeypatch.setattr(desktop_safe_module, "is_stopped", lambda: False)

    token = set_local_client(True)
    try:
        opened = DesktopControlTool().execute(action="open", text="Safari")
        instant = ScreenAgentTool().execute(action="instant", text="scroll down")
    finally:
        reset_local_client(token)

    assert opened.success is True
    assert instant.success is True
    assert called == [("open", "Safari"), ("instant", "scroll down")]


def _screen_app() -> FastAPI:
    app = FastAPI()
    app.add_middleware(LocalClientMiddleware)
    app.include_router(screen_routes.router)
    return app


def test_instant_route_refuses_remote_client(monkeypatch):
    called = []
    monkeypatch.setattr(
        screen_routes._AGENT,
        "run_instant",
        lambda *a, **k: called.append("run") or {"matched": True, "ok": True},
    )
    client = TestClient(_screen_app(), base_url="http://mini-van-jurgen.ts.net:8000")

    res = client.post("/v1/screen/instant", json={"text": "open camera view"})

    assert res.status_code == 200
    data = res.json()
    assert data["matched"] is True
    assert data["ok"] is False
    assert data["error"] == LOCAL_ONLY_MESSAGE
    assert called == []


def test_act_route_refuses_remote_client(monkeypatch):
    called = []
    monkeypatch.setattr(
        screen_routes._AGENT,
        "run_lines",
        lambda *a, **k: called.append("run") or {"ok": True},
    )
    client = TestClient(_screen_app(), base_url="http://192.168.1.20:8000")

    res = client.post("/v1/screen/act", json={"lines": ['open "Safari"']})

    assert res.status_code == 403
    assert res.json()["detail"] == LOCAL_ONLY_MESSAGE
    assert called == []


def test_middleware_marks_matching_requests_local(monkeypatch):
    app = FastAPI()
    app.add_middleware(LocalClientMiddleware)

    @app.get("/local")
    def local() -> dict:
        return {"local": is_local_client()}

    monkeypatch.setattr(local_request, "is_local_request", lambda request: True)
    client = TestClient(app, base_url="http://127.0.0.1:8000")
    assert client.get("/local").json() == {"local": True}

    monkeypatch.setattr(local_request, "is_local_request", lambda request: False)
    assert client.get("/local").json() == {"local": False}
