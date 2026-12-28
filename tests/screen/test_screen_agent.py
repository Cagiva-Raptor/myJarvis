"""Tests for the screen agent modules (instant commands, safety, capture, etc.)."""

from __future__ import annotations

import io
import json
import sys
import time

import pytest

from myjarvis.screen import app_notes, desktop, telemetry
from myjarvis.screen.agent import ScreenAgent
from myjarvis.screen.capture import Frame, ScreenCapture, _mean_diff
from myjarvis.screen.commands import Command, LineStream, Rejected, parse_line
from myjarvis.screen.decisions import (
    HeuristicDecider,
    Question,
    StructuredDecider,
)
from myjarvis.screen.instant import InstantError, match, plan
from myjarvis.screen.safety import Mode, SafetyGate

# ---------------------------------------------------------------------------
# Instant commands
# ---------------------------------------------------------------------------

def test_instant_scroll_english_and_dutch():
    assert match("scroll down").dy == 360
    assert match("scroll up 2").dy == -240
    assert match("scroll omhoog").dy == -360
    assert match("scroll omlaag 5").dy == 600
    assert match("scroll down a page").pages == 1.0
    assert match("scroll omhoog 2 pagina's").pages == -2.0
    assert match("halve pagina omlaag") is None  # not a supported phrase
    assert match("page down").pages == 1.0
    assert match("pagina omhoog").pages == -1.0


def test_instant_open_click_type_press():
    assert match("open Safari").kind == "open"
    assert match("open Safari").text == "Safari"
    assert match("open de mail app").text == "mail app"
    assert match("open https://example.com").text == "https://example.com"
    assert match("open the settings and turn on dark mode") is None

    assert match("klik").kind == "click"
    assert match("dubbelklik").count == 2
    assert match("rechtsklik").button == "right"
    assert match("right click").button == "right"

    assert match('typ "hallo wereld"').text == "hallo wereld"
    assert match("type hello").text == "hello"
    assert match("type a reply to Anna") is None

    assert match("druk op cmd+t").keys == ("cmd", "t")
    assert match("press cmd+shift+t").keys == ("cmd", "shift", "t")


def test_instant_shortcuts_and_browser_guard():
    assert match("volgende tab").keys == ("control", "tab")
    assert match("vorige tab").keys == ("control", "shift", "tab")
    assert match("inzoomen").keys == ("cmd", "=")
    assert match("uitzoomen").keys == ("cmd", "-")
    assert match("zoek", app="Safari").keys == ("cmd", "f")
    assert match("zoek", app="Notes") is None
    assert match("ongedaan maken").keys == ("cmd", "z")


def test_instant_repeat_within_window():
    now = time.time()
    intent = match("opnieuw", last_scroll=(now - 2, 0, 360), now=now)
    assert intent is not None and intent.kind == "repeat" and intent.dy == 360
    assert match("opnieuw", last_scroll=(now - 30, 0, 360), now=now) is None
    half = match("iets meer", last_scroll=(now - 2, 0, 360), now=now)
    assert half is not None and half.scale == 0.5


def test_instant_plan():
    intent = match("scroll down")
    assert plan(intent, 1000, 800, (100, 100)) == ["scroll 100 100 0 360"]
    assert plan(match("klik"), 1000, 800, (10, 20)) == ["click 10 20"]
    assert plan(match("dubbelklik"), 1000, 800, (10, 20)) == ["double 10 20"]
    assert plan(match("rechtsklik"), 1000, 800, (10, 20)) == ["click 10 20 right"]
    with pytest.raises(InstantError):
        plan(match("klik"), 1000, 800, None)
    assert plan(match("open Safari"), 1000, 800) == ['open "Safari"']
    assert plan(match("druk op cmd+t"), 1000, 800) == ["press cmd+t"]


# ---------------------------------------------------------------------------
# Command grammar
# ---------------------------------------------------------------------------

def test_parse_line_verbs():
    c = parse_line("click 10 20 right x2")
    assert isinstance(c, Command) and c.verb == "click"
    assert c.args == {"x": 10, "y": 20, "button": "right", "count": 2}

    c = parse_line("scroll 100 200 0 360")
    assert c.verb == "scroll" and c.args["dy"] == 360

    c = parse_line('type "hello world"')
    assert c.verb == "type" and c.args["text"] == "hello world"

    c = parse_line("press cmd+shift+t")
    assert c.verb == "press" and c.args["keys"] == ["cmd", "shift", "t"]

    c = parse_line('open "Safari"')
    assert c.verb == "open" and c.args["text"] == "Safari"

    c = parse_line("drag 1 2 30 40")
    assert c.verb == "drag" and c.args["x2"] == 30

    assert parse_line("") is None
    assert parse_line("This is prose.") is None
    assert isinstance(parse_line("click nope"), Rejected)
    assert isinstance(parse_line("press notakey"), Rejected)


# ---------------------------------------------------------------------------
# Safety gate
# ---------------------------------------------------------------------------

def test_safety_modes_and_risk():
    gate = SafetyGate(Mode.DRY_RUN)
    assert gate.check("click 10 10").action == "dry_run"
    assert gate.check("say hello").action == "allow"

    gate.set_mode(Mode.GUIDE)
    assert gate.check("click 10 10").action == "deny"
    assert gate.check("say hello").action == "allow"

    gate.set_mode(Mode.DRIVE)
    assert gate.check("click 10 10").action == "allow"
    assert gate.check('type "delete this file"').action == "confirm"
    assert gate.check('type "delete this file"', confirmed=True).action == "allow"
    assert gate.check('type "verwijder dit"').action == "confirm"

    gate.stop()
    assert gate.check("click 10 10").action == "deny"
    gate.reset()
    assert gate.check("click 10 10").action == "allow"


# ---------------------------------------------------------------------------
# Structured decisions
# ---------------------------------------------------------------------------

def test_structured_decider_parses_answers():
    def complete(system: str, user: str) -> str:
        assert "Evaluate each question" in system
        return json.dumps(
            {
                "answers": [
                    {"name": "is_for_me", "type": "predicate", "probability": 0.9},
                    {"name": "next", "type": "choice", "choice": "click"},
                    {"name": "risk", "type": "score", "score": 2},
                ]
            }
        )

    questions = [
        Question("is_for_me", "predicate"),
        Question("next", "choice", options=["click", "scroll"]),
        Question("risk", "score", levels=5),
    ]
    answers = StructuredDecider(complete).decide(questions, text="click the button")
    assert answers[0].probability == 0.9
    assert answers[1].choice == "click"
    assert answers[2].score == 2


def test_structured_decider_rejects_bad_json():
    decider = StructuredDecider(lambda s, u: "not json")
    with pytest.raises(ValueError):
        decider.decide([Question("q", "predicate")])


def test_heuristic_decider():
    answers = HeuristicDecider().decide(
        [Question("q", "predicate"), Question("c", "choice", options=["a", "b"])],
        text="ja graag",
    )
    assert answers[0].probability > 0.5
    assert answers[1].choice == "a"


# ---------------------------------------------------------------------------
# App notes and telemetry
# ---------------------------------------------------------------------------

def test_app_notes_roundtrip(tmp_path, monkeypatch):
    monkeypatch.setenv("MYJARVIS_APP_NOTES_FILE", str(tmp_path / "notes.json"))
    app_notes.set_notes("Safari", "Use the address bar first.")
    assert app_notes.get_notes("safari") == "Use the address bar first."
    app_notes.delete_notes("Safari")
    assert app_notes.get_notes("Safari") == ""


def test_telemetry_log_and_summary(tmp_path, monkeypatch):
    monkeypatch.setenv("MYJARVIS_SCREEN_TELEMETRY_FILE", str(tmp_path / "t.jsonl"))
    telemetry.log_turn({"mode": "drive", "text": "scroll down", "dispatch_ms": 12})
    telemetry.log_turn({"mode": "drive", "text": "click", "dispatch_ms": 8})
    entries = telemetry.read_entries(10)
    assert len(entries) == 2
    summary = telemetry.summarize(entries)
    assert summary["turns"] == 2
    assert summary["averages_ms"]["dispatch_ms"] == 10.0


# ---------------------------------------------------------------------------
# Capture change detection and private mode
# ---------------------------------------------------------------------------

def _jpeg(color: tuple[int, int, int]) -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (64, 36), color).save(buf, format="JPEG")
    return buf.getvalue()


def test_capture_change_detection(monkeypatch):
    frames = [_jpeg((0, 0, 0)), _jpeg((0, 0, 0)), _jpeg((255, 255, 255))]
    calls = {"n": 0}

    def fake_shot(region=None, cursor=False):
        data = frames[min(calls["n"], len(frames) - 1)]
        calls["n"] += 1
        return data

    monkeypatch.setattr(desktop, "screenshot_bytes", fake_shot)
    cap = ScreenCapture(change_threshold=2.0)
    first = cap.capture()
    assert first is not None and first.changed
    assert cap.capture() is None  # same frame skipped
    third = cap.capture()
    assert third is not None and third.changed


def test_capture_private_mode_uses_front_window(monkeypatch):
    seen = {}

    def fake_shot(region=None, cursor=False):
        seen["region"] = region
        return _jpeg((10, 20, 30))

    monkeypatch.setattr(desktop, "screenshot_bytes", fake_shot)
    monkeypatch.setattr(desktop, "front_window_bounds", lambda: (100, 200, 800, 600))
    cap = ScreenCapture(private=True)
    frame = cap.capture(force=True)
    assert frame is not None and frame.region == (100, 200, 800, 600)
    assert seen["region"] == (100, 200, 800, 600)


def test_mean_diff():
    assert _mean_diff([0, 0], [0, 0]) == 0
    assert _mean_diff([0, 0], [10, 10]) == 10
    assert _mean_diff(None, [1]) == 255.0


# ---------------------------------------------------------------------------
# Agent orchestration (dry-run, no real input)
# ---------------------------------------------------------------------------

def test_agent_dry_run_and_instant(monkeypatch):
    monkeypatch.setattr(desktop, "pointer_position", lambda: (50, 60))
    monkeypatch.setattr(desktop, "front_app", lambda: "Safari")

    class FakeCapture:
        def capture(self, force=False):
            return Frame(
                jpeg=b"x",
                width=1000,
                height=800,
                ts=time.time(),
                changed=True,
                region=None,
            )

    agent = ScreenAgent(gate=SafetyGate(Mode.DRY_RUN), capture=FakeCapture())
    result = agent.run_lines(["click 10 10", "say hello"], log=False)
    assert result["executed"] == 1  # only the read-only say runs
    statuses = [r["status"] for r in result["results"]]
    assert statuses == ["dry_run", "done"]

    instant = agent.run_instant("scroll down", mode="dry_run")
    assert instant["matched"] is True
    assert instant["lines"] == ["scroll 50 60 0 360"]
    assert instant["results"][0]["status"] == "dry_run"

    assert agent.run_instant("this is a normal question")["matched"] is False


def test_line_stream_and_run_stream(monkeypatch):
    stream = LineStream()
    assert stream.feed("click 10 ") == []
    parsed = stream.feed("20\nscroll 1 2 0 360\n")
    assert [p.verb for p in parsed] == ["click", "scroll"]
    assert [p.verb for p in stream.flush()] == []

    monkeypatch.setattr(desktop, "pointer_position", lambda: (50, 60))
    monkeypatch.setattr(desktop, "front_app", lambda: "Safari")
    agent = ScreenAgent(gate=SafetyGate(Mode.DRY_RUN))
    result = agent.run_stream(["click 10 ", "20\nscroll 1 2 0 360\n"], mode="dry_run")
    assert result["executed"] == 0
    assert [r["status"] for r in result["results"]] == ["dry_run", "dry_run"]


def test_agent_observe(monkeypatch):
    monkeypatch.setattr(desktop, "pointer_position", lambda: (1, 2))
    monkeypatch.setattr(desktop, "front_app", lambda: "Notes")

    class FakeCapture:
        def capture(self, force=True):
            return Frame(
                jpeg=b"abc",
                width=800,
                height=600,
                ts=1.0,
                changed=True,
                region=None,
            )

    agent = ScreenAgent(gate=SafetyGate(Mode.DRIVE), capture=FakeCapture())
    data = agent.observe(include_image=True)
    assert data["ok"] is True
    assert data["frame"]["width"] == 800
    assert data["frame"]["image_base64"]
    assert data["front_app"] == "Notes"


# ---------------------------------------------------------------------------
# Live read-only checks (macOS only)
# ---------------------------------------------------------------------------

@pytest.mark.skipif(sys.platform != "darwin", reason="macOS only")
def test_macos_read_only_desktop():
    x, y = desktop.pointer_position()
    assert isinstance(x, int) and isinstance(y, int)
    try:
        data = desktop.screenshot_bytes()
    except RuntimeError as exc:
        pytest.skip(f"Screen Recording permission not granted: {exc}")
    assert len(data) > 1000
    assert isinstance(desktop.front_app(), str)


# ---------------------------------------------------------------------------
# Tool and route registration
# ---------------------------------------------------------------------------

def test_tool_and_route_registration():
    import importlib

    import myjarvis.tools.desktop_control
    import myjarvis.tools.screen_agent
    from myjarvis.core.registry import ToolRegistry
    from myjarvis.server.screen_routes import router

    # The per-test registry cleanup removes entries; reload re-registers them.
    importlib.reload(myjarvis.tools.desktop_control)
    importlib.reload(myjarvis.tools.screen_agent)

    assert "screen_agent" in ToolRegistry.keys()
    assert "desktop_control" in ToolRegistry.keys()
    paths = {getattr(r, "path", "") for r in router.routes}
    assert "/v1/screen/instant" in paths
    assert "/v1/screen/observe" in paths
    assert "/v1/screen/act" in paths
    assert "/v1/screen/stream" in paths
    assert "/v1/screen/live/start" in paths
    assert "/v1/screen/audio/{token}" in paths


# ---------------------------------------------------------------------------
# Live session
# ---------------------------------------------------------------------------

def test_live_session_tools_and_routes(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from myjarvis.screen.live import LiveSession, LiveState
    from myjarvis.server import screen_routes

    class FakeAgent:
        def __init__(self):
            self.spoken = []

        def speak(self, text, **kwargs):
            self.spoken.append(text)
            return {"ok": True, "spoken": True, "via": "callback"}

    agent = FakeAgent()
    session = LiveSession(agent=agent)
    assert session.state is LiveState.IDLE
    assert session.start()["state"] == "running"
    assert session.status()["tool_calls"] == 0
    assert session.call_tool("say", {"text": "hello"})["ok"] is True
    assert agent.spoken == ["hello"]
    assert session.call_tool("unknown")["ok"] is False
    assert session.status()["tool_calls"] == 1
    assert session.stop()["state"] == "stopped"

    app = FastAPI()
    app.include_router(screen_routes.router)
    client = TestClient(app, base_url="http://127.0.0.1:8000")
    assert client.post("/v1/screen/live/start", json={}).json()["state"] == "running"
    monkeypatch.setattr(
        screen_routes._AGENT,
        "speak",
        lambda text, **kwargs: {"ok": True, "spoken": True, "via": "tts"},
    )
    assert client.post(
        "/v1/screen/live/tool", json={"tool": "say", "args": {"text": "hi"}}
    ).json()["ok"] is True
    assert client.post("/v1/screen/live/stop").json()["state"] == "stopped"


def test_speak_returns_playable_audio_url():
    from types import SimpleNamespace

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from myjarvis.server.screen_routes import router

    class FakeTts:
        def synthesize(self, text, **kwargs):
            return SimpleNamespace(audio=b"RIFF-test-wav", format="wav")

    agent = ScreenAgent(gate=SafetyGate(Mode.DRY_RUN))
    agent.tts = FakeTts()
    data = agent.speak("hello")
    assert data["ok"] is True
    assert data["audio_bytes"] == len(b"RIFF-test-wav")
    assert data["audio_url"].startswith("/v1/screen/audio/")

    app = FastAPI()
    app.include_router(router)
    client = TestClient(app, base_url="http://127.0.0.1:8000")
    audio = client.get(data["audio_url"])
    assert audio.status_code == 200
    assert audio.content == b"RIFF-test-wav"
