"""Tests for instant commands without a model call."""

from __future__ import annotations

from datetime import datetime

import pytest

from myjarvis.core import instant_commands as ic


def test_match_english_and_dutch():
    assert ic.match("what time is it")["kind"] == "time"
    assert ic.match("Hoe laat is het?")["kind"] == "time"
    assert ic.match("Jarvis, volume up please")["kind"] == "volume_up"
    assert ic.match("geluid harder")["kind"] == "volume_up"
    assert ic.match("volgende nummer")["kind"] == "media_next"
    assert ic.match("vergrendel het scherm")["kind"] == "lock"
    assert ic.match("volume 200")["value"] == 100
    assert ic.match("geluid 40")["value"] == 40


def test_normal_requests_are_left_to_the_model():
    for text in (
        "what is the weather in Paris",
        "open Safari",
        "can you set a timer for 10 minutes",
        "scroll down",
        "what time is it in Tokyo",
        "x" * 200,
        "line one\nline two",
    ):
        assert ic.match(text) is None, text


def test_time_and_date_answers_need_no_system_call(monkeypatch):
    called = []
    monkeypatch.setattr(
        ic, "_run_system", lambda intent: called.append(intent) or (True, "")
    )
    now = datetime(2026, 12, 29, 14, 5)
    out = ic.run_instant_command("hoe laat is het", now=now)
    assert out == {
        "matched": True,
        "ok": True,
        "kind": "time",
        "text": "hoe laat is het",
        "reply": "14:05",
    }
    nl = ic.run_instant_command("welke dag is het", now=now)["reply"]
    assert nl == "dinsdag 29 december 2026"
    en = ic.run_instant_command("what's the date", now=now)["reply"]
    assert en == "Tuesday December 29, 2026"
    assert called == []


def test_volume_set_runs_osascript_within_bounds(monkeypatch):
    scripts = []
    monkeypatch.setattr(ic.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(ic, "_osascript", lambda script: scripts.append(script))
    out = ic.run_instant_command("zet volume op 35" if False else "volume 35")
    assert out["ok"] is True and out["matched"] is True
    assert scripts == ["set volume output volume 35"]
    assert ic.run_instant_command("volume 200")["ok"] is True
    assert scripts[-1] == "set volume output volume 100"


def test_system_commands_fail_cleanly_off_macos(monkeypatch):
    monkeypatch.setattr(ic.platform, "system", lambda: "Linux")
    out = ic.run_instant_command("mute")
    assert out["matched"] is True and out["ok"] is False
    assert "macOS" in out["error"]


def test_instant_route(monkeypatch):
    fastapi = pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient

    from myjarvis.server import instant_routes

    app = fastapi.FastAPI()
    app.include_router(instant_routes.router)
    client = TestClient(app)
    monkeypatch.setattr(instant_routes, "is_local_request", lambda request: True)
    data = client.post("/v1/instant", json={"text": "hoe laat is het"}).json()
    assert data["matched"] is True and data["ok"] is True and len(data["reply"]) == 5

    monkeypatch.setattr(instant_routes, "is_local_request", lambda request: False)
    assert (
        client.post("/v1/instant", json={"text": "hoe laat is het"}).json()["matched"]
        is False
    )


def test_remote_time_is_answered_but_mac_volume_stays_local(monkeypatch):
    fastapi = pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient

    from myjarvis.server import screen_routes

    app = fastapi.FastAPI()
    app.include_router(screen_routes.router)
    client = TestClient(app)
    monkeypatch.setattr(screen_routes, "is_local_request", lambda request: False)

    answer = client.post("/v1/screen/instant", json={"text": "hoe laat is het"}).json()
    assert answer["matched"] is True and answer["ok"] is True and len(answer["reply"]) == 5

    volume = client.post("/v1/screen/instant", json={"text": "volume up"}).json()
    assert volume["matched"] is False
