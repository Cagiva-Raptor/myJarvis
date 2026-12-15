"""Kyutai Pocket TTS backend (local, CPU, Dutch voice ``daan``).

The model loads on first synthesis; ``health()`` only checks that the package
is importable, so startup stays fast.
"""

from __future__ import annotations

import io
import logging
import threading
from typing import List

from myjarvis.core.registry import TTSRegistry
from myjarvis.speech.tts import TTSBackend, TTSResult

logger = logging.getLogger(__name__)

_DEFAULT_VOICE = "daan"
_VOICES = ["daan"]


@TTSRegistry.register("pocket_tts")
class PocketTTSBackend(TTSBackend):
    """Pocket TTS, loaded in-process with the Dutch config."""

    backend_id = "pocket_tts"

    def __init__(self, *, language: str = "dutch") -> None:
        self._language = language
        self._model = None
        self._states: dict = {}
        self._lock = threading.Lock()

    def _ensure_model(self):
        if self._model is None:
            from pocket_tts import TTSModel

            self._model = TTSModel.load_model(language=self._language)
        return self._model

    def _state(self, voice: str):
        if voice not in self._states:
            self._states[voice] = self._ensure_model().get_state_for_audio_prompt(voice)
        return self._states[voice]

    def synthesize(
        self,
        text: str,
        *,
        voice_id: str = "",
        speed: float = 1.0,
        output_format: str = "wav",
        language: str = "",
    ) -> TTSResult:
        import scipy.io.wavfile as wavfile

        voice = voice_id if voice_id in _VOICES else _DEFAULT_VOICE
        with self._lock:
            model = self._ensure_model()
            audio = model.generate_audio(self._state(voice), text)
        samples = audio.numpy()

        buf = io.BytesIO()
        wavfile.write(buf, model.sample_rate, samples)
        return TTSResult(
            audio=buf.getvalue(),
            format="wav",
            duration_seconds=len(samples) / float(model.sample_rate),
            voice_id=voice,
            sample_rate=model.sample_rate,
            metadata={"backend": "pocket_tts", "language": self._language},
        )

    def available_voices(self) -> List[str]:
        return list(_VOICES)

    def health(self) -> bool:
        try:
            import pocket_tts  # noqa: F401
        except ImportError:
            logger.debug("pocket_tts not installed", exc_info=True)
            return False
        return True

    def close(self) -> None:
        self._model = None
        self._states.clear()
