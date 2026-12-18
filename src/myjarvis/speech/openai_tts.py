"""OpenAI TTS backend — cloud-based voice synthesis via OpenAI API."""

from __future__ import annotations

import os
import time
from typing import List, Optional

import httpx

from myjarvis.core.registry import TTSRegistry
from myjarvis.speech.tts import TTSBackend, TTSResult

_OPENAI_TTS_URL = "https://api.openai.com/v1/audio/speech"


def _openai_tts_request(
    api_key: str,
    text: str,
    voice: str,
    model: str = "tts-1",
    speed: float = 1.0,
    response_format: str = "mp3",
    max_retries: int = 3,
) -> bytes:
    """Call the OpenAI TTS API and return raw audio bytes.

    Retries on HTTP 429 (rate limit) using the server's Retry-After hint
    when present, falling back to exponential backoff. The response body is
    included in the raised error so callers see OpenAI's real reason (e.g.
    insufficient_quota vs. rate_limit_exceeded).
    """
    last_exc: Optional[Exception] = None
    for attempt in range(max_retries + 1):
        try:
            resp = httpx.post(
                _OPENAI_TTS_URL,
                headers={"Authorization": f"Bearer {api_key}"},
                json={
                    "model": model,
                    "input": text,
                    "voice": voice,
                    "speed": speed,
                    "response_format": response_format,
                },
                timeout=120.0,
            )
        except httpx.HTTPError as exc:
            last_exc = exc
            if attempt < max_retries:
                time.sleep(2 ** attempt)
                continue
            raise

        if resp.status_code == 429 and attempt < max_retries:
            retry_after = resp.headers.get("Retry-After")
            try:
                wait = float(retry_after) if retry_after else (2 ** attempt)
            except (TypeError, ValueError):
                wait = float(2 ** attempt)
            wait = min(max(wait, 1.0), 30.0)
            time.sleep(wait)
            continue

        if resp.status_code >= 400:
            body = resp.text.strip()
            detail = body if body else resp.reason_phrase
            raise RuntimeError(
                f"OpenAI TTS failed: HTTP {resp.status_code} {detail}"
            )
        return resp.content

    if last_exc is not None:
        raise last_exc
    raise RuntimeError("OpenAI TTS failed: too many retries")


@TTSRegistry.register("openai_tts")
class OpenAITTSBackend(TTSBackend):
    """OpenAI TTS backend — cloud synthesis."""

    backend_id = "openai_tts"

    def __init__(self, *, api_key: str = "", model: str = "tts-1") -> None:
        self._api_key = api_key or os.environ.get("OPENAI_API_KEY", "")
        self._model = model

    def synthesize(
        self,
        text: str,
        *,
        voice_id: str = "nova",
        speed: float = 1.0,
        output_format: str = "mp3",
        language: Optional[str] = None,
    ) -> TTSResult:
        if not self._api_key:
            raise RuntimeError("OPENAI_API_KEY not set")

        audio = _openai_tts_request(
            self._api_key,
            text,
            voice=voice_id,
            model=self._model,
            speed=speed,
            response_format=output_format,
        )

        return TTSResult(
            audio=audio,
            format=output_format,
            voice_id=voice_id,
            metadata={"backend": "openai_tts", "model": self._model},
        )

    def available_voices(self) -> List[str]:
        return ["alloy", "echo", "fable", "onyx", "nova", "shimmer"]

    def health(self) -> bool:
        return bool(self._api_key)
