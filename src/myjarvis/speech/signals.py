"""Filesystem signal bus for voice state, shared with external HUD clients.

The bus is a directory of small files that any local process can poll without a
socket:

    .voice_state      one word: idle, listening, thinking or speaking
    .voice_waveform   {"ts": <unix time>, "samples": [floats between 0 and 1]}
    .voice_alert      {"ts": <unix time>, "level": ..., "text": ...}

Writes go to a temporary file in the same directory and then replace the
target, so a reader never sees a half-written document. This module uses the
standard library only: importing it never loads the speech stack.
"""

from __future__ import annotations

import io
import json
import os
import struct
import tempfile
import time
import wave
from pathlib import Path
from typing import Iterable, List, Optional

STATES = ("idle", "listening", "thinking", "speaking")
WAVEFORM_SAMPLES = 64
_MAX_SAMPLES = 256

STATE_FILE = ".voice_state"
WAVEFORM_FILE = ".voice_waveform"
ALERT_FILE = ".voice_alert"


def _default_dir() -> Path:
    override = os.environ.get("MYJARVIS_VOICE_SIGNALS_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    from myjarvis.core.paths import get_config_dir

    return get_config_dir() / "voice"


def signal_bus_dir(config: object | None = None) -> Path:
    """Return the configured signal directory.

    ``speech.signals_dir`` wins; an empty value or a missing config falls back
    to ``<config-dir>/voice``. The environment variable is for tests and one-off
    runs.
    """
    override = os.environ.get("MYJARVIS_VOICE_SIGNALS_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    speech = getattr(config, "speech", None)
    configured = str(getattr(speech, "signals_dir", "") or "").strip()
    if configured:
        return Path(configured).expanduser()
    return _default_dir()


def _clamp_samples(samples: Iterable[float]) -> List[float]:
    clean: List[float] = []
    for value in samples:
        try:
            number = float(value)
        except (TypeError, ValueError):
            continue
        if number != number:  # NaN
            number = 0.0
        clean.append(min(1.0, max(0.0, number)))
        if len(clean) >= _MAX_SAMPLES:
            break
    while len(clean) < WAVEFORM_SAMPLES:
        clean.append(0.0)
    return clean


def waveform_from_wav(audio: bytes, buckets: int = WAVEFORM_SAMPLES) -> List[float]:
    """Turn 16-bit PCM WAV bytes into ``buckets`` peak amplitudes (0..1)."""
    if not audio:
        return [0.0] * buckets
    try:
        with wave.open(io.BytesIO(audio), "rb") as handle:
            frames = handle.readframes(handle.getnframes())
            width = handle.getsampwidth()
    except (wave.Error, EOFError):
        return [0.0] * buckets

    if width != 2:
        # Only 16-bit PCM is produced by the local backends; leave the rest
        # silent instead of guessing at a byte layout.
        return [0.0] * buckets

    count = len(frames) // 2
    if count == 0:
        return [0.0] * buckets
    shorts = struct.unpack(f"{count}h", frames[: count * 2])

    per_bucket = max(1, count // buckets)
    peaks: List[float] = []
    for index in range(buckets):
        start = index * per_bucket
        chunk = shorts[start : start + per_bucket]
        if not chunk:
            peaks.append(0.0)
            continue
        peaks.append(min(1.0, max(abs(value) for value in chunk) / 32768.0))
    return peaks


class VoiceSignalBus:
    """Write voice state, waveform and alerts to one directory."""

    def __init__(self, directory: Path | str | None = None) -> None:
        self.directory = Path(directory).expanduser() if directory else _default_dir()

    def _write(self, name: str, text: str) -> None:
        self.directory.mkdir(parents=True, exist_ok=True)
        target = self.directory / name
        handle = tempfile.NamedTemporaryFile(
            "w",
            encoding="utf-8",
            dir=self.directory,
            prefix=f"{name}.",
            delete=False,
        )
        try:
            with handle:
                handle.write(text)
            os.replace(handle.name, target)
        except Exception:
            try:
                os.unlink(handle.name)
            except OSError:
                pass
            raise

    def set_state(self, state: str) -> str:
        """Store one of :data:`STATES`. Raises ``ValueError`` for anything else."""
        clean = str(state or "").strip().lower()
        if clean not in STATES:
            raise ValueError(f"Unknown voice state: {state!r}")
        self._write(STATE_FILE, clean + "\n")
        return clean

    def state(self) -> str:
        try:
            value = (self.directory / STATE_FILE).read_text(encoding="utf-8").strip()
        except OSError:
            return "idle"
        return value if value in STATES else "idle"

    def set_waveform(self, samples: Iterable[float]) -> List[float]:
        """Store a waveform snapshot and return the values that were written."""
        clean = _clamp_samples(samples)
        payload = {"ts": time.time(), "samples": clean}
        self._write(WAVEFORM_FILE, json.dumps(payload, separators=(",", ":")))
        return clean

    def set_waveform_from_wav(self, audio: bytes) -> List[float]:
        return self.set_waveform(waveform_from_wav(audio))

    def waveform(self) -> dict:
        try:
            data = json.loads(
                (self.directory / WAVEFORM_FILE).read_text(encoding="utf-8")
            )
        except (OSError, ValueError):
            return {"ts": 0.0, "samples": [0.0] * WAVEFORM_SAMPLES}
        samples = data.get("samples") if isinstance(data, dict) else None
        if not isinstance(samples, list):
            samples = []
        return {"ts": float(data.get("ts") or 0.0), "samples": _clamp_samples(samples)}

    def alert(self, text: str, level: str = "warning") -> None:
        """Publish a short message for the HUD. The file is not removed later."""
        payload = {
            "ts": time.time(),
            "level": str(level or "warning"),
            "text": str(text or "")[:500],
        }
        self._write(ALERT_FILE, json.dumps(payload, separators=(",", ":")))

    def clear_alert(self) -> None:
        try:
            (self.directory / ALERT_FILE).unlink()
        except OSError:
            pass

    def snapshot(self) -> dict:
        """Return the current state, waveform and alert for a reader."""
        result: dict = {"state": self.state(), "waveform": self.waveform()}
        try:
            alert = json.loads(
                (self.directory / ALERT_FILE).read_text(encoding="utf-8")
            )
        except (OSError, ValueError):
            alert = None
        result["alert"] = alert if isinstance(alert, dict) else None
        result["directory"] = str(self.directory)
        return result


_default_bus: Optional[VoiceSignalBus] = None
_default_bus_key: Optional[str] = None


def get_signal_bus(config: object | None = None) -> VoiceSignalBus:
    """Return the process-wide bus for the configured directory."""
    global _default_bus, _default_bus_key
    directory = signal_bus_dir(config)
    key = str(directory)
    if _default_bus is None or _default_bus_key != key:
        _default_bus = VoiceSignalBus(directory)
        _default_bus_key = key
    return _default_bus


__all__ = [
    "STATES",
    "WAVEFORM_SAMPLES",
    "VoiceSignalBus",
    "get_signal_bus",
    "signal_bus_dir",
    "waveform_from_wav",
]
