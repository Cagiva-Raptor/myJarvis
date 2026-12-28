"""Whisper speech-to-text backend (faster-whisper, lokaal, CPU).

Ondersteunt de taalhint: de app stuurt de taal van het gesprek mee, zodat
Nederlands niet als Russisch of Engels wordt gehoord. Zonder hint detecteert
Whisper de taal zelf.
"""

from __future__ import annotations

import glob
import io
import logging
import threading
from pathlib import Path
from typing import List, Optional

from myjarvis.core.registry import SpeechRegistry
from myjarvis.speech._stubs import SpeechBackend, TranscriptionResult

logger = logging.getLogger(__name__)

_MODEL_GLOB = str(
    Path.home()
    / ".cache/huggingface/hub/models--Systran--faster-whisper-small/snapshots/*"
)
_MIN_SECONDS = 0.3


@SpeechRegistry.register("whisper")
class WhisperSpeechBackend(SpeechBackend):
    """faster-whisper-small, geladen bij de eerste opname."""

    backend_id = "whisper"
    supports_hotwords = True

    def __init__(self, *, model_dir: Optional[str] = None, hotwords: str = "") -> None:
        self._model_dir = model_dir
        self._hotwords = hotwords.strip()[:200]
        self._model = None
        self._lock = threading.Lock()
        self._last_error: Optional[str] = None

    def _resolve_model_dir(self) -> Optional[str]:
        if self._model_dir:
            return self._model_dir
        matches = sorted(glob.glob(_MODEL_GLOB))
        return matches[-1] if matches else None

    def _ensure_model(self):
        if self._model is None:
            from faster_whisper import WhisperModel

            model_dir = self._resolve_model_dir()
            if not model_dir:
                raise RuntimeError(
                    "Whisper-model niet gevonden in de Hugging Face-cache"
                )
            self._model = WhisperModel(model_dir, device="cpu", compute_type="int8")
        return self._model

    def transcribe(
        self,
        audio: bytes,
        *,
        format: str = "wav",
        language: Optional[str] = None,
        hotwords: Optional[str] = None,
    ) -> TranscriptionResult:
        words = (hotwords if hotwords is not None else self._hotwords).strip()[:200]
        with self._lock:
            model = self._ensure_model()
            try:
                segments, info = model.transcribe(
                    io.BytesIO(audio),
                    language=(language or None),
                    beam_size=5,
                    vad_filter=True,
                    hotwords=words or None,
                )
                parts = [seg for seg in segments]
            except Exception as exc:
                self._last_error = str(exc)
                raise
        self._last_error = None
        text = " ".join(seg.text.strip() for seg in parts).strip()
        if info.duration < _MIN_SECONDS:
            text = ""
        return TranscriptionResult(
            text=text,
            language=info.language,
            confidence=info.language_probability,
            duration_seconds=float(info.duration),
            segments=[],
        )

    def health(self) -> bool:
        if self._resolve_model_dir() is None:
            self._last_error = "Whisper-model niet gevonden"
            return False
        try:
            import faster_whisper  # noqa: F401
        except ImportError as exc:
            self._last_error = str(exc)
            return False
        return True

    def last_error(self) -> Optional[str]:
        return self._last_error

    def supported_formats(self) -> List[str]:
        return ["wav", "webm", "mp4", "m4a", "ogg"]
