"""NeuTTS Mini backend (local, Neuphonic) via the neutts-gui studio server.

De studio draait als eigen proces op 127.0.0.1:7869 (map
~/.myjarvis/engines/neutts-gui). Het model is gated op Hugging Face: de
gebruiker moet de voorwaarden accepteren en ./setup.sh draaien. Is de studio
niet bereikbaar, dan meldt health() False en neemt de standaard-TTS het over.
"""

from __future__ import annotations

import base64
import io
import json
import logging
import re
import urllib.error
import urllib.request
import wave
from typing import List

from myjarvis.core.registry import TTSRegistry
from myjarvis.speech.tts import TTSBackend, TTSResult

logger = logging.getLogger(__name__)

_URL = "http://127.0.0.1:7869"
_HOST = "127.0.0.1:7869"
_MAX_CHARS = 240

# Ingebouwde stemmen per taal, zoals neutts-gui ze aanbiedt (eerste = standaard).
_VOICES = {
    "en": ["amelia", "oscar"],
    "es": ["lucia", "carmen", "diego"],
    "fr": ["camille", "chloe", "louis"],
    "de": ["jonas", "lena", "felix"],
    "it": ["giulia", "marco"],
    "pt": ["rafael", "beatriz"],
    "ja": ["haruka", "kenji"],
    "ko": ["minji", "junho"],
    "zh": ["wei", "mei", "hao"],
}
_VOICE_LANG = {voice: lang for lang, voices in _VOICES.items() for voice in voices}

_LANG_NAMES = {
    "en": "EN",
    "es": "ES",
    "fr": "FR",
    "de": "DE",
    "it": "IT",
    "pt": "PT",
    "ja": "JA",
    "ko": "KO",
    "zh": "ZH",
}


def _chunks(text: str) -> List[str]:
    """Split text on sentence ends so every part fits the studio's limit."""
    parts: List[str] = []
    current = ""
    for sentence in re.split(r"(?<=[.!?])\s+", text.strip()):
        while len(sentence) > _MAX_CHARS:
            cut = sentence.rfind(" ", 0, _MAX_CHARS)
            cut = cut if cut > 0 else _MAX_CHARS
            if current:
                parts.append(current)
                current = ""
            parts.append(sentence[:cut].strip())
            sentence = sentence[cut:].strip()
        if current and len(current) + 1 + len(sentence) > _MAX_CHARS:
            parts.append(current)
            current = sentence
        else:
            current = f"{current} {sentence}".strip()
    if current:
        parts.append(current)
    return [p for p in parts if p]


@TTSRegistry.register("neutts")
class NeuTTSBackend(TTSBackend):
    """NeuTTS Mini via the local studio server. Ondersteunt geen Nederlands."""

    backend_id = "neutts"

    def __init__(self, *, url: str = _URL, timeout: float = 120.0) -> None:
        self._url = url
        self._timeout = timeout

    def _post(self, payload: dict) -> dict:
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            f"{self._url}/speech",
            data=data,
            method="POST",
            headers={
                "Content-Type": "application/json",
                # De studio weigert verzoeken die niet van zijn eigen origin komen.
                "Origin": self._url,
                "Host": _HOST,
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=self._timeout) as resp:
                return json.loads(resp.read())
        except urllib.error.HTTPError as exc:
            try:
                detail = json.loads(exc.read()).get("error", "")
            except Exception:
                detail = ""
            raise RuntimeError(f"NeuTTS: {detail or exc.reason}") from exc

    def synthesize(
        self,
        text: str,
        *,
        voice_id: str = "",
        speed: float = 1.0,
        output_format: str = "wav",
        language: str | None = None,
    ) -> TTSResult:
        requested = (voice_id or "").lower()
        if requested in _VOICE_LANG:
            # Een bekende stem bepaalt zelf zijn taal; anders vielen alle stemmen
            # buiten het Engels terug op Amelia.
            lang = _VOICE_LANG[requested]
            voice = requested
        else:
            lang = (language or "en").lower()[:2]
            if lang not in _VOICES:
                raise ValueError(f"NeuTTS ondersteunt de taal '{lang}' niet")
            voice = _VOICES[lang][0]

        frames: list[bytes] = []
        params = None
        duration = 0.0
        for chunk in _chunks(text):
            result = self._post(
                {"mode": "cpu", "voice": voice, "lang": lang, "text": chunk}
            )
            with wave.open(io.BytesIO(base64.b64decode(result["audio"])), "rb") as wav:
                if params is None:
                    params = wav.getparams()
                frames.append(wav.readframes(wav.getnframes()))
            duration += float(result.get("duration", 0.0))
        if params is None:
            raise ValueError("Lege tekst")

        buf = io.BytesIO()
        with wave.open(buf, "wb") as out:
            out.setparams(params)
            out.writeframes(b"".join(frames))
        return TTSResult(
            audio=buf.getvalue(),
            format="wav",
            duration_seconds=duration,
            voice_id=voice,
            sample_rate=params.framerate,
            metadata={"backend": "neutts", "language": lang},
        )

    def available_voices(self) -> List[str]:
        return [v for names in _VOICES.values() for v in names]

    def available_voice_names(self) -> dict:
        return {
            v: f"{v.capitalize()} ({_LANG_NAMES[_VOICE_LANG[v]]})"
            for v in self.available_voices()
        }

    def health(self) -> bool:
        try:
            with urllib.request.urlopen(f"{self._url}/engines", timeout=1.5) as resp:
                return resp.status == 200
        except Exception:
            logger.debug("NeuTTS studio niet bereikbaar", exc_info=True)
            return False

    def close(self) -> None:
        return None
