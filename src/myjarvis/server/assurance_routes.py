"""Routes for undo, platform honesty, audio devices and the wake word."""

from __future__ import annotations

import logging
from typing import Any, Dict, Optional

try:
    from fastapi import APIRouter, HTTPException, Request
    from pydantic import BaseModel
except ImportError:  # pragma: no cover - server extra not installed
    raise ImportError("fastapi is required for assurance routes")

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1", tags=["assurance"])

_wake_monitor: Any = None


# ---------------------------------------------------------------------------
# Undo
# ---------------------------------------------------------------------------


@router.get("/undo/recent")
async def undo_recent(limit: int = 20) -> Dict[str, Any]:
    from myjarvis.tools.undo import get_journal

    return {"entries": get_journal().recent(limit)}


@router.post("/undo/last")
async def undo_last() -> Dict[str, Any]:
    from myjarvis.tools.undo import get_journal

    return get_journal().undo_last()


# ---------------------------------------------------------------------------
# Platform honesty
# ---------------------------------------------------------------------------


@router.get("/system/capabilities")
async def system_capabilities() -> Dict[str, Any]:
    from myjarvis.core.platform_support import platform_report

    return platform_report()


# ---------------------------------------------------------------------------
# Audio devices
# ---------------------------------------------------------------------------


class AudioTestRequest(BaseModel):
    device: Optional[int] = None


@router.get("/speech/audio/devices")
async def audio_devices() -> Dict[str, Any]:
    from myjarvis.speech.audio_devices import list_audio_devices

    try:
        return list_audio_devices()
    except RuntimeError as exc:
        raise HTTPException(status_code=501, detail=str(exc)) from exc


@router.post("/speech/audio/test")
async def audio_test(req: AudioTestRequest) -> Dict[str, Any]:
    import asyncio

    from myjarvis.speech.audio_devices import play_test_tone

    try:
        return await asyncio.to_thread(play_test_tone, req.device)
    except RuntimeError as exc:
        raise HTTPException(status_code=501, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 - device errors are user-visible
        raise HTTPException(status_code=500, detail=f"Test tone failed: {exc}") from exc


# ---------------------------------------------------------------------------
# Wake word
# ---------------------------------------------------------------------------


def _on_wake(phrase: str) -> None:
    """Mark the HUD as listening so the user sees the wake-up."""
    try:
        from myjarvis.core.config import load_config
        from myjarvis.speech.signals import get_signal_bus

        bus = get_signal_bus(load_config())
        if bus is not None:
            bus.set_state("listening")
            bus.alert(f"Wake word heard: {phrase}", level="info")
    except Exception as exc:  # noqa: BLE001 - never break the listener
        logger.debug("Wake word signal failed: %s", exc)


def _build_monitor(request: Request) -> Any:
    from myjarvis.core.config import load_config
    from myjarvis.speech.wake_word import WakeWordMonitor

    config = load_config()
    phrase = getattr(config.speech, "wake_word", "") or ""
    backend = getattr(request.app.state, "speech_backend", None)
    transcribe = getattr(backend, "transcribe", None) if backend is not None else None
    threshold = int(getattr(config.speech, "wake_word_threshold", 700))
    device = getattr(config.speech, "input_device", -1)
    return WakeWordMonitor(
        phrase=phrase,
        transcribe=transcribe,
        on_wake=_on_wake,
        threshold=threshold,
        device=None if device in (None, -1, "") else int(device),
        verify_owner=bool(getattr(config.speech, "voice_id_enabled", False)),
        voice_id_threshold=float(getattr(config.speech, "voice_id_threshold", 0.3)),
    )


@router.get("/speech/wake")
async def wake_status() -> Dict[str, Any]:
    global _wake_monitor
    if _wake_monitor is None:
        from myjarvis.core.config import load_config

        phrase = getattr(load_config().speech, "wake_word", "") or ""
        return {"running": False, "phrase": phrase, "hits": 0, "error": ""}
    return _wake_monitor.status()


@router.post("/speech/wake/start")
async def wake_start(request: Request) -> Dict[str, Any]:
    global _wake_monitor
    monitor = _build_monitor(request)
    if not monitor.phrase:
        raise HTTPException(
            status_code=400,
            detail="No wake word is set. Set speech.wake_word in the config first.",
        )
    if getattr(request.app.state, "speech_backend", None) is None:
        raise HTTPException(status_code=501, detail="Speech backend not configured")
    try:
        monitor.start()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    _wake_monitor = monitor
    return monitor.status()


@router.post("/speech/wake/stop")
async def wake_stop() -> Dict[str, Any]:
    global _wake_monitor
    if _wake_monitor is not None:
        _wake_monitor.stop()
        status = _wake_monitor.status()
        _wake_monitor = None
        return status
    return {"running": False, "phrase": "", "hits": 0, "error": ""}


__all__ = ["router"]
