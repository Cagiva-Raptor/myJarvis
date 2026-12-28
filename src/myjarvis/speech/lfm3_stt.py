"""LFM3-Omni speech-to-text backend (MLX, Apple Silicon, lokaal).

Het model draait in-process via mlx-vlm en blijft na de eerste opname in het
geheugen. De taal wordt via de system-prompt gekozen ("Perform ASR in Dutch."),
zoals in de MLX-VLM CLI. Hotwords worden niet ondersteund.
"""

from __future__ import annotations

import io
import logging
import os
import tempfile
import threading
import wave
from pathlib import Path
from typing import List, Optional

from myjarvis.core.registry import SpeechRegistry
from myjarvis.speech._stubs import SpeechBackend, TranscriptionResult

logger = logging.getLogger(__name__)

_MODEL_DIR = Path.home() / ".myjarvis/models/LFM3-Omni-2B-MLX-8bit"
_MIN_SECONDS = 0.3
_MAX_TOKENS = 256
_INSTRUCTION = {
    "nl": "Perform ASR in Dutch.",
    "en": "Perform ASR in English.",
    "de": "Perform ASR in German.",
    "fr": "Perform ASR in French.",
    "es": "Perform ASR in Spanish.",
}
_DEFAULT_INSTRUCTION = "Perform ASR."


def _to_wav16k(audio: bytes, format: str) -> tuple[Path, float]:
    """Decode any input (WAV, webm, mp4) to a 16 kHz mono WAV file."""
    import av

    out = io.BytesIO()
    with av.open(io.BytesIO(audio), mode="r") as container:
        stream = container.streams.audio[0]
        resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
        frames = []
        for frame in container.decode(stream):
            for resampled in resampler.resample(frame):
                frames.append(resampled.to_ndarray().tobytes())
        for resampled in resampler.resample(None) or []:
            frames.append(resampled.to_ndarray().tobytes())
    pcm = b"".join(frames)
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(pcm)
    fd, path = tempfile.mkstemp(prefix="lfm3-stt-", suffix=".wav")
    with os.fdopen(fd, "wb") as fh:
        fh.write(out.getvalue())
    return Path(path), len(pcm) / 2 / 16000


@SpeechRegistry.register("lfm3")
class LFM3SpeechBackend(SpeechBackend):
    """LFM3-Omni-2B (8-bit MLX) als spraakherkenning."""

    backend_id = "lfm3"
    supports_hotwords = False

    def __init__(self, *, model_dir: Optional[str] = None) -> None:
        self._model_dir = Path(model_dir) if model_dir else _MODEL_DIR
        self._model = None
        self._processor = None
        self._config = None
        self._lock = threading.Lock()
        self._last_error: Optional[str] = None

    def _ensure_model(self):
        if self._model is None:
            from mlx_vlm.utils import load

            self._model, self._processor = load(str(self._model_dir))
            self._config = self._model.config
        return self._model, self._processor

    def transcribe(
        self,
        audio: bytes,
        *,
        format: str = "wav",
        language: Optional[str] = None,
    ) -> TranscriptionResult:
        from mlx_vlm.generate import generate
        from mlx_vlm.prompt_utils import apply_chat_template

        path, seconds = _to_wav16k(audio, format)
        try:
            if seconds < _MIN_SECONDS:
                return TranscriptionResult(
                    text="", language=language or None, duration_seconds=seconds
                )
            instruction = _INSTRUCTION.get(
                (language or "").lower()[:2], _DEFAULT_INSTRUCTION
            )
            with self._lock:
                model, processor = self._ensure_model()
                messages = [
                    {"role": "system", "content": instruction},
                    {"role": "user", "content": ""},
                ]
                prompt = apply_chat_template(
                    processor, self._config, messages, num_audios=1
                )
                result = generate(
                    model,
                    processor,
                    prompt,
                    audio=str(path),
                    temperature=0.0,
                    max_tokens=_MAX_TOKENS,
                    verbose=False,
                )
            text = (getattr(result, "text", None) or str(result)).strip()
        except Exception as exc:
            self._last_error = str(exc)
            raise
        finally:
            try:
                path.unlink()
            except OSError:
                pass
        self._last_error = None
        return TranscriptionResult(
            text=text,
            language=language or None,
            confidence=None,
            duration_seconds=seconds,
            segments=[],
        )

    def health(self) -> bool:
        if not (self._model_dir / "config.json").exists():
            self._last_error = f"LFM3-model niet gevonden in {self._model_dir}"
            return False
        try:
            import mlx_vlm  # noqa: F401
        except ImportError as exc:
            self._last_error = str(exc)
            return False
        return True

    def last_error(self) -> Optional[str]:
        return self._last_error

    def supported_formats(self) -> List[str]:
        return ["wav", "webm", "mp4", "m4a", "ogg"]
