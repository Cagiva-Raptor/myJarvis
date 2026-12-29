"""HTTP routes for Voice ID: teach Jarvis the owner's voice and check clips."""

from __future__ import annotations

import io
import wave
from typing import Any, Dict, List

from fastapi import APIRouter, HTTPException, Request

from myjarvis.server.local_request import LOCAL_ONLY_MESSAGE, is_local_request
from myjarvis.speech import voice_id

router = APIRouter(prefix="/v1/voice", tags=["voice"])

MAX_CHECK_SECONDS = 30


def _wav_to_audio(data: bytes) -> tuple[Any, float, int]:
    """Decode a WAV upload into mono float32 audio, its duration and rate."""
    import numpy as np

    try:
        with wave.open(io.BytesIO(data), "rb") as handle:
            channels = handle.getnchannels()
            width = handle.getsampwidth()
            rate = handle.getframerate()
            frames = handle.readframes(handle.getnframes())
    except (wave.Error, EOFError) as exc:
        raise HTTPException(
            status_code=400, detail="Clip must be a valid WAV file."
        ) from exc
    if width != 2 or channels < 1 or rate <= 0:
        raise HTTPException(
            status_code=400, detail="Clip must be 16-bit PCM WAV audio."
        )
    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1)
    duration = len(audio) / float(rate)
    if rate != voice_id.SR and len(audio):
        count = max(1, int(round(len(audio) * voice_id.SR / float(rate))))
        source = np.linspace(0, len(audio) - 1, num=count)
        audio = np.interp(source, np.arange(len(audio)), audio).astype(np.float32)
    return audio.astype(np.float32), duration, rate


def _require_local(request: Request) -> None:
    if not is_local_request(request):
        raise HTTPException(status_code=403, detail=LOCAL_ONLY_MESSAGE)


@router.get("/me")
async def voice_me() -> Dict[str, Any]:
    status = voice_id.status()
    try:
        from myjarvis.core.config import load_config

        status["enabled"] = bool(getattr(load_config().speech, "voice_id_enabled", False))
    except Exception:  # noqa: BLE001 - status must still load
        status["enabled"] = False
    return status


@router.post("/me")
async def voice_enroll(request: Request) -> Dict[str, Any]:
    _require_local(request)
    form = await request.form()
    clips: List[Any] = []
    for key in sorted(form.keys()):
        item = form[key]
        data = await item.read() if hasattr(item, "read") else bytes(item)
        audio, duration, _rate = _wav_to_audio(data)
        if duration < voice_id.MIN_CLIP_SECONDS:
            raise HTTPException(
                status_code=400,
                detail=(
                    "Each clip must be at least "
                    f"{voice_id.MIN_CLIP_SECONDS:.1f} seconds long."
                ),
            )
        clips.append(audio)
    if not clips:
        raise HTTPException(status_code=400, detail="No voice clips were uploaded.")
    if not voice_id.ensure_model():
        raise HTTPException(
            status_code=503,
            detail="Voice model is unavailable; check the network and try again.",
        )
    try:
        voice_id.enroll(clips)
    except Exception as exc:  # noqa: BLE001 - reported to the caller
        raise HTTPException(
            status_code=503, detail=f"Voice enrollment failed: {exc}"
        ) from exc
    return {"enrolled": True}


@router.delete("/me")
async def voice_forget(request: Request) -> Dict[str, Any]:
    _require_local(request)
    return {"forgotten": voice_id.forget()}


@router.post("/me/check")
async def voice_check(request: Request, rate: int = voice_id.SR) -> Dict[str, Any]:
    _require_local(request)
    rate = max(8000, min(int(rate), 48000))
    limit = rate * 2 * MAX_CHECK_SECONDS
    chunks: List[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > limit:
            raise HTTPException(status_code=413, detail="Audio clip is too long.")
        chunks.append(chunk)
    return voice_id.is_owner_pcm16(b"".join(chunks), rate)
