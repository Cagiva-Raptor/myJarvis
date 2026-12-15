"""Piper TTS backend — local, offline neural voices (ONNX, CPU).

Voices are Piper ONNX models stored in ``~/.myjarvis/voice/piper``. The default
is the Flemish voice ``nl_BE-nathalie-medium``; other voices are picked up when
their ``<id>.onnx`` and ``<id>.onnx.json`` pair is in the same folder.
"""

from __future__ import annotations

import io
import logging
import wave
from pathlib import Path
from typing import List, Optional

from myjarvis.core.registry import TTSRegistry
from myjarvis.speech.tts import TTSBackend, TTSResult

logger = logging.getLogger(__name__)

PIPER_DIR = Path.home() / ".myjarvis" / "voice" / "piper"
DEFAULT_VOICE = "nl_BE-nathalie-medium"


def _installed_voices() -> List[str]:
    if not PIPER_DIR.is_dir():
        return []
    return sorted(
        p.name[: -len(".onnx")]
        for p in PIPER_DIR.glob("*.onnx")
        if (PIPER_DIR / f"{p.name}.json").is_file()
    )


@TTSRegistry.register("piper")
class PiperTTSBackend(TTSBackend):
    """Piper neural TTS — fully local, no API key."""

    backend_id = "piper"

    def __init__(self) -> None:
        self._voices: dict[str, object] = {}

    def _load(self, voice_id: str):
        if voice_id not in self._voices:
            from piper import PiperVoice

            model = PIPER_DIR / f"{voice_id}.onnx"
            self._voices[voice_id] = PiperVoice.load(str(model), config_path=str(model) + ".json")
        return self._voices[voice_id]

    def synthesize(
        self,
        text: str,
        *,
        voice_id: str = DEFAULT_VOICE,
        speed: float = 1.0,
        output_format: str = "wav",
        language: Optional[str] = None,
    ) -> TTSResult:
        voice_id = voice_id or DEFAULT_VOICE
        if voice_id not in _installed_voices():
            raise RuntimeError(f"Piper voice {voice_id!r} is not installed in {PIPER_DIR}")
        voice = self._load(voice_id)
        length_scale = 1.0 / speed if speed else 1.0

        from piper import SynthesisConfig

        buf = io.BytesIO()
        with wave.open(buf, "wb") as wav:
            voice.synthesize_wav(text, wav, syn_config=SynthesisConfig(length_scale=length_scale))
        return TTSResult(
            audio=buf.getvalue(),
            format="wav",
            voice_id=voice_id,
            sample_rate=voice.config.sample_rate,
            metadata={"backend": "piper"},
        )

    def available_voices(self) -> List[str]:
        return _installed_voices()

    def health(self) -> bool:
        try:
            import piper  # noqa: F401
        except ImportError:
            logger.debug("piper-tts not installed", exc_info=True)
            return False
        return bool(_installed_voices())

    def close(self) -> None:
        self._voices.clear()
