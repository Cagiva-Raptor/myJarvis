"""Voice ID: answer only the owner's voice.

Adapted from OpenUltron ``voice_id.py`` (Apache-2.0, codeWithNitish01/OpenUltron).

On first start (or "learn my voice") the owner records a few clips; Jarvis keeps
a voiceprint (the average speaker embedding) in ``<config-dir>/voiceid/``. After
that every utterance is compared with it, and other voices are ignored. Short
clips ("yes", "stop") cannot be judged and pass through.

Model: WeSpeaker ResNet34 trained on VoxCeleb (CC BY 4.0), run with onnxruntime.
Input is 80-band Kaldi-style log-mel filterbanks, computed with numpy.
Without the model or a voiceprint, everyone is let through (the feature is off).
"""

from __future__ import annotations

import logging
import os
from functools import lru_cache
from typing import Any, Dict, List, Optional

from myjarvis.core.paths import get_config_dir

log = logging.getLogger("myjarvis.voice_id")

DIR = get_config_dir() / "voiceid"
MODEL = DIR / "voxceleb_resnet34_LM.onnx"
PRINT = DIR / "owner.npy"

# Owner scores about 0.36-0.54 live; other voices about 0.1.
THRESHOLD = float(os.environ.get("MYJARVIS_VOICE_ID", "0.3"))
MIN_SECONDS = 0.8  # shorter clips cannot be judged: let them through
SR = 16000
MIN_CLIP_SECONDS = 1.0  # enrollment clips must be long enough for a voiceprint

# Read-aloud lines for learning a voice.
LINES = [
    "Jarvis, wat is het weer vandaag?",
    "Jarvis, open mijn e-mail en lees het laatste bericht voor.",
    "Jarvis, zet een timer voor tien minuten en herinner me eraan te strekken.",
]

URL = (
    "https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM"
    "/resolve/main/voxceleb_resnet34_LM.onnx"
)
SHA256 = "7bb2f06e9df17cdf1ef14ee8a15ab08ed28e8d0ef5054ee135741560df2ec068"


def _np():
    import numpy as np

    return np


@lru_cache(maxsize=1)
def _mel_bank():
    """Kaldi's 80 triangular mel filters over 256 FFT bins (20 Hz to 8 kHz)."""
    np = _np()

    def mel(f):
        return 1127.0 * np.log(1.0 + np.asarray(f) / 700.0)

    edges = np.linspace(mel(20.0), mel(SR / 2), 82)
    bins = mel(np.arange(256) * SR / 512)
    lo, mid, hi = edges[:-2, None], edges[1:-1, None], edges[2:, None]
    up = (bins - lo) / (mid - lo)
    down = (hi - bins) / (hi - mid)
    return np.maximum(0.0, np.minimum(up, down))  # (80, 256)


def fbank(audio):
    """(frames, 80) log-mel features, mean-normalized, like Kaldi/WeSpeaker."""
    np = _np()
    x = audio.astype(np.float64) * 32768.0
    n = 1 + (len(x) - 400) // 160
    if n <= 0:
        return np.zeros((0, 80), dtype=np.float32)
    frames = x[np.arange(400)[None, :] + 160 * np.arange(n)[:, None]]
    frames -= frames.mean(axis=1, keepdims=True)
    frames[:, 1:] -= 0.97 * frames[:, :-1].copy()
    frames[:, 0] *= 0.03
    window = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(400) / 399)) ** 0.85
    power = np.abs(np.fft.rfft(frames * window, 512)) ** 2
    feats = np.log(np.maximum(power[:, :256] @ _mel_bank().T, 1.19e-7))
    return (feats - feats.mean(axis=0)).astype(np.float32)


def ensure_model() -> bool:
    """Ensure the cached model matches its pinned checksum, downloading if needed."""
    import hashlib

    import httpx

    try:
        if MODEL.exists():
            if hashlib.sha256(MODEL.read_bytes()).hexdigest() == SHA256:
                return True
            log.warning(
                "Cached voice model did not match its checksum; downloading again"
            )
            MODEL.unlink()

        DIR.mkdir(parents=True, exist_ok=True)
        tmp = MODEL.with_suffix(".part")
        response = httpx.get(URL, follow_redirects=True, timeout=120)
        response.raise_for_status()
        tmp.write_bytes(response.content)
        if hashlib.sha256(tmp.read_bytes()).hexdigest() != SHA256:
            tmp.unlink()
            log.warning("Voice model download did not match its checksum")
            return False
        tmp.replace(MODEL)
        return True
    except Exception as exc:  # noqa: BLE001 - keep the feature optional
        log.warning("Voice model download failed: %s", exc)
        return False


@lru_cache(maxsize=1)
def _session():
    if not MODEL.exists():
        raise RuntimeError("Voice model is not downloaded yet.")
    import onnxruntime as ort

    return ort.InferenceSession(str(MODEL), providers=["CPUExecutionProvider"])


def embed(audio):
    """Unit-length 256-number voiceprint of one clip (16 kHz float audio)."""
    np = _np()
    feats = fbank(audio)
    if len(feats) == 0:
        raise ValueError("Audio clip is too short for Voice ID.")
    out = _session().run(None, {"feats": feats[None]})[0][0]
    return out / np.linalg.norm(out)


def enroll(clips: List[Any]) -> None:
    """Save the owner's voiceprint: the average of a few clips of them talking."""
    np = _np()
    mean = np.mean([embed(clip) for clip in clips], axis=0)
    DIR.mkdir(parents=True, exist_ok=True)
    np.save(PRINT, mean / np.linalg.norm(mean))
    _owner.cache_clear()


def forget() -> bool:
    """Delete the voiceprint (everyone is heard again). True if there was one."""
    had = PRINT.exists()
    PRINT.unlink(missing_ok=True)
    _owner.cache_clear()
    return had


@lru_cache(maxsize=1)
def _owner():
    np = _np()
    return np.load(PRINT) if PRINT.exists() else None


def active() -> bool:
    return MODEL.exists() and _owner() is not None


def _speech_seconds(audio) -> float:
    """Seconds of actual voice in 20 ms frames above 15% of the loudest frame."""
    np = _np()
    frames = audio[: len(audio) // 320 * 320].reshape(-1, 320)
    if not len(frames):
        return 0.0
    rms = np.sqrt((frames.astype(np.float64) ** 2).mean(axis=1))
    return float((rms > 0.15 * rms.max()).sum() * 0.02) if rms.max() > 0 else 0.0


def score(audio, *, threshold: Optional[float] = None) -> Optional[float]:
    """Similarity to the owner (about -1..1), or None when it cannot be judged."""
    del threshold
    if not active() or _speech_seconds(audio) < MIN_SECONDS:
        return None
    return float(embed(audio) @ _owner())


def is_owner(audio, *, threshold: Optional[float] = None) -> bool:
    """True unless Voice ID is on and this is clearly not the owner speaking."""
    limit = THRESHOLD if threshold is None else float(threshold)
    try:
        value = score(audio)
    except Exception as exc:  # a broken model must never make Jarvis deaf
        log.warning("Voice ID failed: %s", exc)
        return True
    if value is not None:
        log.info("Voice ID score %.2f (threshold %.2f)", value, limit)
    return value is None or value >= limit


def is_owner_pcm16(
    pcm: bytes, rate: int = SR, *, threshold: Optional[float] = None
) -> Dict[str, Any]:
    """Check raw 16-bit mono PCM (any sample rate). Returns owner/score/too_short."""
    np = _np()
    if not pcm or len(pcm) < 2:
        return {"owner": False, "score": None}
    usable = len(pcm) - (len(pcm) % 2)
    audio = np.frombuffer(pcm[:usable], dtype=np.int16).astype(np.float32) / 32768.0
    if rate and int(rate) != SR and len(audio):
        count = max(1, int(round(len(audio) * SR / float(rate))))
        source = np.linspace(0, len(audio) - 1, num=count)
        audio = np.interp(source, np.arange(len(audio)), audio).astype(np.float32)
    if not active():
        return {"owner": True, "score": None}
    try:
        value = score(audio)
    except Exception as exc:  # noqa: BLE001
        log.warning("Voice ID failed: %s", exc)
        return {"owner": True, "score": None}
    if value is None:
        return {"owner": True, "score": None, "too_short": True}
    limit = THRESHOLD if threshold is None else float(threshold)
    return {"owner": value >= limit, "score": round(value, 4)}


def status() -> Dict[str, Any]:
    return {
        "active": active(),
        "enrolled": PRINT.exists(),
        "model": MODEL.exists(),
        "lines": LINES,
        "threshold": THRESHOLD,
    }


__all__ = [
    "DIR",
    "MODEL",
    "PRINT",
    "THRESHOLD",
    "MIN_SECONDS",
    "MIN_CLIP_SECONDS",
    "LINES",
    "fbank",
    "ensure_model",
    "embed",
    "enroll",
    "forget",
    "active",
    "score",
    "is_owner",
    "is_owner_pcm16",
    "status",
]
