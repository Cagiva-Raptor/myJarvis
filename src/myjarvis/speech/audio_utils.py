"""Shared audio helpers for the speech backends."""

from __future__ import annotations

import logging
import os
import shutil
import subprocess
import sys
import tempfile
import wave
from array import array
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)

_FFMPEG_CANDIDATES = (
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
)


def _resolve_ffmpeg() -> Optional[str]:
    """Find ffmpeg even when the server started without Homebrew on PATH."""
    override = os.environ.get("MYJARVIS_FFMPEG", "").strip()
    if override:
        return override
    found = shutil.which("ffmpeg")
    if found:
        return found
    return next((path for path in _FFMPEG_CANDIDATES if os.access(path, os.X_OK)), None)


_MIN_SPEECH_DURATION_SECONDS = 0.25
_MIN_AUDIO_PEAK = 0.001


def _analyze_wav(wav_path: Path) -> tuple[float, float]:
    """Return (duration seconds, peak amplitude 0..1) for a 16-bit WAV."""
    try:
        with wave.open(str(wav_path), "rb") as wf:
            rate = wf.getframerate() or 16000
            frames = wf.getnframes()
            width = wf.getsampwidth()
            raw = wf.readframes(frames)
        duration = frames / float(rate) if rate > 0 else 0.0
        if width != 2 or not raw:
            return duration, 0.0
        samples = array("h")
        samples.frombytes(raw)
        if sys.byteorder != "little":
            samples.byteswap()
        if not samples:
            return duration, 0.0
        peak = max(abs(min(samples)), abs(max(samples))) / 32768.0
        return duration, peak
    except (OSError, wave.Error, ValueError):
        return 0.0, 0.0


def _to_wav(source: Path, target: Path) -> Path:
    """Normalise any recorded format to 16 kHz mono PCM."""
    ffmpeg = _resolve_ffmpeg()
    if ffmpeg is None:
        if source.suffix.lower() == ".wav":
            return source
        raise RuntimeError("ffmpeg is required to transcribe non-WAV audio")

    proc = subprocess.run(
        [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            str(source),
            "-ar",
            "16000",
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            str(target),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0 or not target.is_file():
        raise RuntimeError(f"ffmpeg could not decode audio: {proc.stderr.strip()}")
    return target