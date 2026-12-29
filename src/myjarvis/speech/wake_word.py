"""Local wake-word monitor.

It listens on the microphone, and when the audio level rises it asks the
configured speech backend to transcribe a short clip. If the wake phrase is in
that text, the callback fires. Nothing is sent anywhere: the transcription
backend is whatever Jarvis already uses for voice input.
"""

from __future__ import annotations

import re
import threading
import time
from typing import Any, Callable, Dict, Optional

__all__ = ["WakeWordMonitor", "normalize_text"]

_SAMPLE_RATE = 16000
_CHUNK = 1024


def normalize_text(text: str) -> str:
    return re.sub(r"[^a-z0-9 ]+", " ", (text or "").lower()).strip()


def _frames_to_wav(frames: list[bytes], sample_rate: int) -> bytes:
    from myjarvis.speech.voice_io import _frames_to_wav as convert

    return convert(frames, sample_rate)


class WakeWordMonitor:
    """Background listener that fires ``on_wake`` when the phrase is heard."""

    def __init__(
        self,
        phrase: str = "hey jarvis",
        transcribe: Optional[Callable[..., Any]] = None,
        on_wake: Optional[Callable[[str], None]] = None,
        *,
        threshold: int = 700,
        clip_seconds: float = 1.6,
        cooldown_seconds: float = 2.5,
        device: Optional[int] = None,
        verify_owner: bool = False,
        voice_id_threshold: Optional[float] = None,
    ) -> None:
        self.phrase = (phrase or "").strip()
        self._transcribe = transcribe
        self._on_wake = on_wake
        self._threshold = max(1, int(threshold))
        self._clip_seconds = max(0.5, float(clip_seconds))
        self._cooldown = max(0.0, float(cooldown_seconds))
        self._device = device
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._last_wake = 0.0
        self._last_error = ""
        self._hits = 0
        self._rejected = 0
        self._verify_owner = bool(verify_owner)
        self._voice_id_threshold = voice_id_threshold

    # -- lifecycle ---------------------------------------------------------
    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        if not self.phrase:
            raise ValueError("Wake phrase is empty.")
        if self._transcribe is None:
            raise RuntimeError("No speech backend available for the wake word.")
        self._stop.clear()
        self._thread = threading.Thread(
            target=self._run, name="myjarvis-wake-word", daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        thread = self._thread
        if thread is not None:
            thread.join(timeout=3.0)
        self._thread = None

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def status(self) -> Dict[str, Any]:
        return {
            "running": self.running,
            "phrase": self.phrase,
            "hits": self._hits,
            "rejected": self._rejected,
            "error": self._last_error,
        }

    # -- worker ------------------------------------------------------------
    def _run(self) -> None:
        try:
            import sounddevice as sd
        except ImportError:
            self._last_error = "sounddevice is not installed."
            return

        frames_per_clip = int(self._clip_seconds * _SAMPLE_RATE)
        chunks = max(1, frames_per_clip // _CHUNK)
        try:
            with sd.RawInputStream(
                samplerate=_SAMPLE_RATE,
                channels=1,
                dtype="int16",
                blocksize=_CHUNK,
                device=self._device,
            ) as stream:
                while not self._stop.is_set():
                    frames: list[bytes] = []
                    loud = False
                    for _ in range(chunks):
                        if self._stop.is_set():
                            return
                        raw, _ = stream.read(_CHUNK)
                        data = bytes(raw)
                        frames.append(data)
                        if self._level(data) >= self._threshold:
                            loud = True
                    if not loud or time.time() - self._last_wake < self._cooldown:
                        continue
                    self._check(frames)
        except Exception as exc:  # noqa: BLE001 - reported through status()
            self._last_error = str(exc)

    @staticmethod
    def _level(data: bytes) -> float:
        import struct

        count = len(data) // 2
        if count == 0:
            return 0.0
        values = struct.unpack(f"{count}h", data[: count * 2])
        return (sum(v * v for v in values) / count) ** 0.5

    def _check(self, frames: list[bytes]) -> None:
        if self._transcribe is None:
            return
        try:
            wav = _frames_to_wav(frames, _SAMPLE_RATE)
            result = self._transcribe(wav, format="wav")
            text = normalize_text(getattr(result, "text", "") or "")
        except Exception as exc:  # noqa: BLE001
            self._last_error = str(exc)
            return

        words = [w for w in normalize_text(self.phrase).split() if w]
        if not words or not all(w in text.split() for w in words):
            return

        # Voice ID: drop the wake phrase when a stranger says it. A broken or
        # missing model never makes the listener deaf (is_owner returns True).
        if self._verify_owner:
            try:
                import numpy as np

                from myjarvis.speech import voice_id

                pcm = b"".join(frames)
                usable = len(pcm) - (len(pcm) % 2)
                samples = np.frombuffer(pcm[:usable], dtype=np.int16)
                audio = samples.astype(np.float32) / 32768.0
                if not voice_id.is_owner(audio, threshold=self._voice_id_threshold):
                    self._rejected += 1
                    return
            except Exception as exc:  # noqa: BLE001 - let the wake phrase through
                self._last_error = str(exc)

        self._last_wake = time.time()
        self._hits += 1
        if self._on_wake is not None:
            try:
                self._on_wake(self.phrase)
            except Exception as exc:  # noqa: BLE001
                self._last_error = str(exc)
