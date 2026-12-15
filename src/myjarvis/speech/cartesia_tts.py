"""Cartesia text-to-speech backend.

Uses the Cartesia REST API for high-quality, low-latency voice synthesis.
Requires CARTESIA_API_KEY environment variable or config.
"""

from __future__ import annotations

import os
from typing import Dict, List

import httpx

from myjarvis.core.registry import TTSRegistry
from myjarvis.speech.tts import TTSBackend, TTSResult

_CARTESIA_API_BASE = "https://api.cartesia.ai"


def _cartesia_synthesize(
    api_key: str,
    text: str,
    voice_id: str,
    # "sonic" and "sonic-2" are sunsetted by Cartesia; the alias always points
    # at the current model.
    model: str = "sonic-latest",
    output_format: str = "mp3",
    speed: float = 1.0,
    language: str = "en",
) -> bytes:
    """Call the Cartesia TTS API and return raw audio bytes."""
    resp = httpx.post(
        f"{_CARTESIA_API_BASE}/tts/bytes",
        headers={
            "X-API-Key": api_key,
            "Cartesia-Version": "2024-06-10",
        },
        json={
            "model_id": model,
            "transcript": text,
            "voice": {"mode": "id", "id": voice_id},
            "output_format": {
                "container": output_format,
                "sample_rate": 24000,
                "encoding": "mp3" if output_format == "mp3" else "pcm_f32le",
            },
            "language": language,
            **({"speed": speed} if speed != 1.0 else {}),
        },
        timeout=120.0,
    )
    if resp.status_code >= 400:
        # httpx drops the body; Cartesia's reason ("Model sunsetted", ...) is the
        # only useful part, so pass it on to the caller and the settings page.
        raise RuntimeError(f"Cartesia error {resp.status_code}: {resp.text[:300]}")
    return resp.content


@TTSRegistry.register("cartesia")
class CartesiaTTSBackend(TTSBackend):
    """Cartesia TTS backend — fast, high-quality synthesis."""

    backend_id = "cartesia"

    def __init__(
        self, *, api_key: str = "", model: str = "sonic-latest", language: str = "en"
    ) -> None:
        self._api_key = api_key or os.environ.get("CARTESIA_API_KEY", "")
        self._model = model
        self._language = language or os.environ.get("CARTESIA_LANGUAGE", "en")

    def synthesize(
        self,
        text: str,
        *,
        voice_id: str = "",
        speed: float = 1.0,
        output_format: str = "mp3",
        language: str = "",
    ) -> TTSResult:
        if not self._api_key:
            raise RuntimeError("CARTESIA_API_KEY not set")

        # Default to "British Butler" voice — warm, authoritative, Jarvis-like
        if not voice_id:
            voice_id = "a0e99841-438c-4a64-b679-ae501e7d6091"

        audio = _cartesia_synthesize(
            self._api_key,
            text,
            voice_id=voice_id,
            model=self._model,
            output_format=output_format,
            speed=speed,
            language=language or self._language,
        )

        return TTSResult(
            audio=audio,
            format=output_format,
            voice_id=voice_id,
            metadata={"backend": "cartesia", "model": self._model},
        )

    def _list_voices(self) -> List[dict]:
        """Fetch the account's voices (id, name, ...) from Cartesia."""
        if not self._api_key:
            return []
        resp = httpx.get(
            f"{_CARTESIA_API_BASE}/voices",
            headers={
                "X-API-Key": self._api_key,
                "Cartesia-Version": "2024-06-10",
            },
            timeout=30.0,
        )
        resp.raise_for_status()
        return list(resp.json())

    def available_voices(self) -> List[str]:
        """Voice IDs grouped by language; the backend's own language comes first."""
        preferred = (self._language or "").lower()

        def order(voice: dict) -> tuple:
            language = (voice.get("language") or "").lower()
            return (
                language != preferred,  # own language on top
                language,  # then one block per language, A-Z
                (voice.get("name") or "").lower(),
            )

        return [v["id"] for v in sorted(self._list_voices(), key=order)]

    def available_voice_names(self) -> Dict[str, str]:
        """Cartesia voices carry a name and a language; show both in the UI.

        The language comes first, because the catalog mixes 30+ languages and
        the name alone does not tell which one a voice speaks.
        """
        names: Dict[str, str] = {}
        for voice in self._list_voices():
            voice_id = voice.get("id")
            name = (voice.get("name") or "").strip()
            language = (voice.get("language") or "").strip().upper()
            if not (voice_id and name):
                continue
            names[voice_id] = f"{language} · {name}" if language else name
        return names

    def health(self) -> bool:
        return bool(self._api_key)
