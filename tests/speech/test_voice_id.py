"""Tests for local Voice ID (speaker verification)."""

from __future__ import annotations

import hashlib
import io
import wave

import numpy as np
import pytest

from myjarvis.speech import voice_id


def _wav(seconds: float, rate: int = 16000, value: bytes = b"\x01\x00") -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes(value * int(rate * seconds))
    return buf.getvalue()


@pytest.fixture
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(voice_id, "DIR", tmp_path)
    monkeypatch.setattr(voice_id, "MODEL", tmp_path / "voxceleb_resnet34_LM.onnx")
    monkeypatch.setattr(voice_id, "PRINT", tmp_path / "owner.npy")
    voice_id._owner.cache_clear()
    yield tmp_path
    voice_id._owner.cache_clear()


def test_fbank_shape_and_pass_through_when_off(isolated):
    one_second = np.random.default_rng(0).normal(0, 0.1, 16000).astype(np.float32)
    assert voice_id.fbank(one_second).shape == (98, 80)
    assert voice_id.is_owner(one_second)  # nobody enrolled: everyone gets through
    assert voice_id.status()["active"] is False


def test_short_clip_cannot_be_judged(isolated):
    isolated.joinpath("model.onnx").write_bytes(b"x")
    np.save(voice_id.PRINT, np.ones(256, dtype=np.float32) / 16.0)
    voice_id._owner.cache_clear()
    short = np.full(8000, 0.1, dtype=np.float32)  # 0.5 s
    assert voice_id.score(short) is None
    assert voice_id.is_owner(short) is True


def test_model_download_rejects_wrong_file(isolated, monkeypatch):
    junk = type("R", (), {"content": b"junk", "raise_for_status": lambda self: None})
    monkeypatch.setattr("httpx.get", lambda *a, **k: junk())
    assert not voice_id.ensure_model()
    assert not voice_id.MODEL.exists()
    assert not list(isolated.iterdir())


def test_cached_model_checksum(isolated, monkeypatch):
    payload = b"valid model bytes"
    monkeypatch.setattr(voice_id, "SHA256", hashlib.sha256(payload).hexdigest())
    response = type(
        "R", (), {"content": payload, "raise_for_status": lambda self: None}
    )()

    # Corrupt cache is replaced.
    voice_id.MODEL.write_bytes(b"corrupt")
    calls = []

    def fake_get(*args, **kwargs):
        calls.append((args, kwargs))
        return response

    monkeypatch.setattr("httpx.get", fake_get)
    assert voice_id.ensure_model()
    assert voice_id.MODEL.read_bytes() == payload
    assert len(calls) == 1

    # Valid cache is reused without a download.
    def unexpected(*_a, **_k):
        raise AssertionError("valid cache must not download again")

    monkeypatch.setattr("httpx.get", unexpected)
    assert voice_id.ensure_model()


def test_enroll_owner_check_and_forget(isolated, monkeypatch):
    voice_id.MODEL.write_bytes(b"model")
    owner_vec = np.zeros(256, dtype=np.float32)
    owner_vec[0] = 1.0
    other_vec = np.zeros(256, dtype=np.float32)
    other_vec[1] = 1.0
    loud = np.random.default_rng(1).normal(0, 0.2, 16000).astype(np.float32)
    monkeypatch.setattr(voice_id, "embed", lambda audio: owner_vec)
    voice_id.enroll([loud])
    assert voice_id.PRINT.exists()
    assert voice_id.active()
    assert voice_id.is_owner(loud) is True

    loud = np.random.default_rng(1).normal(0, 0.2, 16000).astype(np.float32)
    monkeypatch.setattr(voice_id, "embed", lambda audio: other_vec)
    assert voice_id.is_owner(loud) is False

    assert voice_id.forget() is True
    assert not voice_id.PRINT.exists()
    assert voice_id.is_owner(loud) is True  # off again


def test_routes_status_enroll_forget_and_check(isolated, monkeypatch):
    fastapi = pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient

    from myjarvis.server import voice_id_routes

    app = fastapi.FastAPI()
    app.include_router(voice_id_routes.router)
    client = TestClient(app)

    monkeypatch.setattr(voice_id_routes, "is_local_request", lambda request: True)
    monkeypatch.setattr(voice_id, "ensure_model", lambda: True)
    enrolled = []
    monkeypatch.setattr(voice_id, "enroll", lambda clips: enrolled.append(len(clips)))
    monkeypatch.setattr(voice_id, "active", lambda: True)
    monkeypatch.setattr(voice_id, "score", lambda clip: 0.1)

    status = client.get("/v1/voice/me").json()
    assert "lines" in status and "enrolled" in status

    short = {f"clip{i}": (f"{i}.wav", _wav(0.5)) for i in range(3)}
    assert client.post("/v1/voice/me", files=short).status_code == 400

    good = {f"clip{i}": (f"{i}.wav", _wav(2.0)) for i in range(3)}
    assert client.post("/v1/voice/me", files=good).json() == {"enrolled": True}
    assert enrolled == [3]

    pcm = np.zeros(16000, np.int16).tobytes()
    result = client.post("/v1/voice/me/check?rate=16000", content=pcm).json()
    assert result["owner"] is False and result["score"] == 0.1

    assert "forgotten" in client.delete("/v1/voice/me").json()

    # A HUD on another device may not enroll or forget a voice.
    monkeypatch.setattr(voice_id_routes, "is_local_request", lambda request: False)
    assert client.post("/v1/voice/me", files=good).status_code == 403
    assert client.delete("/v1/voice/me").status_code == 403


def test_voice_check_resamples_to_16k_and_caps_length(isolated, monkeypatch):
    monkeypatch.setattr(voice_id, "active", lambda: True)
    got = []
    monkeypatch.setattr(voice_id, "score", lambda clip: got.append(len(clip)) or 0.1)
    pcm = np.zeros(48000 * 2, np.int16).tobytes()  # 2 s at 48 kHz
    assert voice_id.is_owner_pcm16(pcm, 48000)["owner"] is False
    assert got == [32000]
    assert voice_id.is_owner_pcm16(b"", 16000)["owner"] is False


def test_wake_word_ignores_a_stranger_when_voice_id_is_on(monkeypatch):
    from types import SimpleNamespace

    from myjarvis.speech import wake_word

    woke = []
    monitor = wake_word.WakeWordMonitor(
        phrase="hey jarvis",
        transcribe=lambda wav, format="wav": SimpleNamespace(text="hey jarvis"),
        on_wake=lambda phrase: woke.append(phrase),
        verify_owner=True,
    )
    owner = {"value": False}
    monkeypatch.setattr(
        voice_id, "is_owner", lambda audio, threshold=None: owner["value"]
    )
    frames = [b"\x01\x00" * 1024] * 4

    monitor._check(frames)
    assert (
        woke == []
        and monitor.status()["rejected"] == 1
        and monitor.status()["hits"] == 0
    )

    owner["value"] = True
    monitor._check(frames)
    assert woke == ["hey jarvis"] and monitor.status()["hits"] == 1
