"""Tests for the Pilot safety rules on desktop actions."""

from __future__ import annotations

from myjarvis.screen import pilot_rules as pr


def test_parse_command_line_one_action_per_line():
    assert pr.parse_command_line('open "Calculator"') == (
        "open",
        {"text": "Calculator"},
    )
    verb, args = pr.parse_command_line('click "Clear (Button)"')
    assert verb == "click" and args["name"] == "Clear" and args["double"] is False
    assert pr.parse_command_line('type "2+3="')[0] == "type"
    assert pr.parse_command_line("press ctrl+t") == ("press", {"keys": "ctrl+t"})
    assert pr.parse_command_line("scroll up") == ("scroll", {"keys": "pageup"})
    assert pr.parse_command_line("wait 99999") == ("wait", {"ms": pr.MAX_WAIT_MS})
    assert pr.parse_command_line("something random") is None
    assert pr.parse_command_line("") is None
    assert pr.parse_command_line("click 10 10\nclick 20 20") is None
    assert pr.parse_command_line("x" * (pr.MAX_LINE_CHARS + 1)) is None


def test_blocked_apps_and_sites():
    for name in (
        "Rabobank",
        "ING",
        "1Password",
        "PayPal",
        "bitwarden",
        "Bankieren",
        "paypal.com",
        "https://www.rabobank.nl/inloggen",
        "Wallet",
        "DigiD",
    ):
        assert pr.is_blocked_target(name), name
    for name in (
        "Safari",
        "Calculator",
        "Notes",
        "https://example.com",
        "Slack",
        "Finder",
    ):
        assert not pr.is_blocked_target(name), name


def test_password_field_and_blocked_app_deny_commands():
    deny = pr.check_command("type", {"text": "secret"}, password_field=True)
    assert deny.action == "deny" and "password" in deny.reason.lower()

    allow = pr.check_command("type", {"text": "hello"}, password_field=False)
    assert allow.allowed

    blocked = pr.check_command("type", {"text": "hello"}, app="Rabobank")
    assert blocked.action == "deny"

    opened = pr.check_command("open", {"text": "1Password"})
    assert opened.action == "deny"
    assert pr.check_command("open", {"text": "Safari"}).allowed


def test_risky_click_or_typing_needs_confirmation():
    for name in (
        "Send",
        "Delete",
        "Buy now",
        "Verstuur",
        "Verwijder",
        "Betaal",
        "Post",
    ):
        decision = pr.check_command("click", {"name": name})
        assert decision.action == "confirm", name
        assert pr.check_command("click", {"name": name}, confirmed=True).allowed

    assert pr.check_command("type", {"text": "please send this"}).action == "confirm"
    assert pr.check_command("type", {"text": "hello world"}).allowed
    assert pr.check_command("click", {"name": "Cancel"}).allowed
    for verb in ("say", "done", "wait"):
        assert pr.check_command(verb, {"text": "delete", "ms": 10}).allowed


def test_pilot_run_stops_after_eight_screens(monkeypatch):
    run = pr.PilotRun()
    mon = iter(range(1000))
    monkeypatch.setattr(pr.time, "time", lambda: next(mon))
    run.begin(100, 100)
    for _ in range(pr.ROUNDS):
        assert run.next_round() is True
    assert run.next_round() is False
    assert run.stopped and "screens" in run.reason
    run.begin(100, 100)
    assert run.stopped is False and run.next_round() is True


def test_pilot_run_stops_on_double_escape_or_mouse_move():
    run = pr.PilotRun()
    run.begin(100, 100)
    assert run.note_escape(now=10.0) is False
    assert run.note_escape(now=10.4) is True
    assert run.stopped and "Escape" in run.reason

    run.begin(100, 100)
    assert run.note_escape(now=10.0) is False
    assert run.note_escape(now=20.0) is False  # too late: not a double press
    assert run.stopped is False

    run.begin(100, 100)
    assert run.note_pointer(110, 110) is False  # small move: still our own run
    assert run.note_pointer(100 + pr.MOVE_STOP_PX + 5, 100) is True
    assert run.stopped and "mouse" in run.reason
