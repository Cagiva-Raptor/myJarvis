"""LFM3-Omni TTS backend (MLX, Apple Silicon, lokaal).

Het model wordt bij de eerste aanvraag geladen en blijft daarna in het geheugen
van de server. Stemmen zijn de vrouwelijke en mannelijke stemmen van het model;
de taal gaat via de systeem-prompt.
"""

from __future__ import annotations

import io
import logging
import threading
from pathlib import Path
from typing import List, Optional

from myjarvis.core.registry import TTSRegistry
from myjarvis.speech.tts import TTSBackend, TTSResult

logger = logging.getLogger(__name__)

_MODEL_DIR = Path.home() / ".myjarvis/models/LFM3-Omni-2B-MLX-8bit"
_SAMPLE_RATE = 24000
_VOICES = ["female", "male"]
_DEFAULT_VOICE = "female"
_LANG_NAMES = {
    "nl": "Dutch",
    "en": "English",
    "de": "German",
    "fr": "French",
    "es": "Spanish",
    "it": "Italian",
    "pt": "Portuguese",
}


@TTSRegistry.register("lfm3_tts")
class LFM3TTSBackend(TTSBackend):
    """LFM3-Omni als spraakuitvoer."""

    backend_id = "lfm3_tts"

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

    def synthesize(
        self,
        text: str,
        *,
        voice_id: str = "",
        speed: float = 1.0,
        output_format: str = "wav",
        language: Optional[str] = None,
    ) -> TTSResult:
        import soundfile as sf
        from mlx_vlm.generate import generate_audio
        from mlx_vlm.prompt_utils import apply_chat_template

        text = text.strip()
        if not text:
            raise ValueError("Lege tekst")
        voice = voice_id.lower() if voice_id.lower() in _VOICES else _DEFAULT_VOICE
        lang = _LANG_NAMES.get((language or "nl").lower()[:2], "Dutch")
        instruction = f"Perform TTS in {lang} using a {voice} voice."
        try:
            with self._lock:
                model, processor = self._ensure_model()
                messages = [
                    {"role": "system", "content": instruction},
                    {"role": "user", "content": text},
                ]
                prompt = apply_chat_template(
                    processor, self._config, messages, use_tts_template=True
                )
                result = generate_audio(
                    model, processor, prompt, temperature=0.0, verbose=False
                )
        except Exception as exc:
            self._last_error = str(exc)
            raise
        self._last_error = None
        import numpy as np

        audio = np.asarray(
            result.audio if hasattr(result, "audio") else result
        ).squeeze()
        buf = io.BytesIO()
        sf.write(buf, audio, _SAMPLE_RATE, format="WAV")
        return TTSResult(
            audio=buf.getvalue(),
            format="wav",
            duration_seconds=len(audio) / float(_SAMPLE_RATE),
            voice_id=voice,
            sample_rate=_SAMPLE_RATE,
            metadata={"backend": "lfm3_tts", "language": lang},
        )

    def available_voices(self) -> List[str]:
        return list(_VOICES)

    def available_voice_names(self) -> dict:
        return {"female": "Vrouw (LFM3)", "male": "Man (LFM3)"}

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

    def close(self) -> None:
        self._model = None
        self._processor = None
        self._config = None
