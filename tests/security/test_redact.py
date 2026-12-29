"""Tests for secret redaction before text reaches a model or a log."""

from __future__ import annotations

from myjarvis.security.credential_stripper import HIDDEN, looks_secret, redact


def test_secrets_are_hidden(monkeypatch):
    monkeypatch.setenv("MYJARVIS_DEMO_API_KEY", "zzzz-my-own-key-value-123")
    cases = {
        "key sk-or-v1-abcdefghijklmnopqrstuvwx end": "sk-or",
        "nvapi-AbCdEfGhIjKlMnOpQrStUvWx12": "nvapi",
        "bot 1234567890:AAHabcdefghijklmnopqrstuvwxyz0123456": "AAH",
        "Your OTP is 482913, valid 10 minutes": "482913",
        "verification code: 5521": "5521",
        "my password: hunter2!": "hunter2",
        "card 4111 1111 1111 1111 exp": "4111",
        "env zzzz-my-own-key-value-123 here": "zzzz",
        '{"api_key": "abcd1234efgh5678"}': "abcd1234efgh5678",
        "Authorization: Bearer abc123def456ghi789": "abc123def456ghi789",
        "https://x.test/cb?access_token=abc123def456&x=1": "abc123def456",
        "OPENAI_API_KEY=abcd1234efgh5678": "abcd1234efgh5678",
    }
    for raw, gone in cases.items():
        out = redact(raw)
        assert gone not in out and HIDDEN in out, (raw, out)
        assert looks_secret(raw) is True


def test_safe_text_is_unchanged():
    for safe in (
        "Meeting at 10:30 on 12 March 2026",
        "Order 1234567812345678 shipped",
        "It's 24 degrees in Pune",
        "author=Monkey keyboard primary_key=5",
        "s = 5 and xs = [1,2,3]",
    ):
        assert redact(safe) == safe, (safe, redact(safe))
        assert looks_secret(safe) is False
    assert redact("") == ""
