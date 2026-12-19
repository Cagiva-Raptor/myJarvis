"""Scheduled batches use a separate model and fall back on a 429."""

from __future__ import annotations

import io
import json
import urllib.error

import pytest

from myjarvis.server import routines_router


class _FakeResponse:
    def __init__(self, model: str) -> None:
        self._payload = json.dumps(
            {"choices": [{"message": {"content": f"ok from {model}"}}]}
        ).encode()

    def read(self) -> bytes:
        return self._payload

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def test_batch_falls_back_to_next_model_on_429(monkeypatch):
    seen = []

    def fake_urlopen(request, timeout=0):
        model = json.loads(request.data.decode())["model"]
        seen.append(model)
        if model == "gpt-4o":
            raise urllib.error.HTTPError(
                request.full_url,
                429,
                "Too Many Requests",
                {},
                io.BytesIO(b'{"detail": "HTTP 429 rate limit"}'),
            )
        return _FakeResponse(model)

    monkeypatch.setattr(routines_router.urllib.request, "urlopen", fake_urlopen)

    out = routines_router.ask_local_server(
        "hi", 8000, "gpt-4o", fallbacks=("qwen3-vl:4b-instruct",)
    )
    assert out == "ok from qwen3-vl:4b-instruct"
    assert seen == ["gpt-4o", "qwen3-vl:4b-instruct"]


def test_batch_does_not_retry_non_rate_limit_errors(monkeypatch):
    seen = []

    def fake_urlopen(request, timeout=0):
        model = json.loads(request.data.decode())["model"]
        seen.append(model)
        raise urllib.error.HTTPError(
            request.full_url, 500, "Server Error", {}, io.BytesIO(b"boom")
        )

    monkeypatch.setattr(routines_router.urllib.request, "urlopen", fake_urlopen)

    with pytest.raises(RuntimeError):
        routines_router.ask_local_server(
            "hi", 8000, "gpt-4o", fallbacks=("qwen3-vl:4b-instruct",)
        )
    assert seen == ["gpt-4o"]
