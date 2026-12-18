"""Auto-discover available speech-to-text backends."""

from __future__ import annotations

import os
from typing import TYPE_CHECKING, Optional

if TYPE_CHECKING:
    from myjarvis.core.config import JarvisConfig
    from myjarvis.speech._stubs import SpeechBackend

# Priority order: local first, then cloud
DISCOVERY_ORDER = [
    "parakeet",
    "faster-whisper",
    "whisper-cpp",
    "openai",
    "deepgram",
]


def _create_backend(
    key: str,
    config: "JarvisConfig",
) -> Optional["SpeechBackend"]:
    """Try to instantiate a speech backend by registry key."""
    from myjarvis.core.registry import SpeechRegistry

    if not SpeechRegistry.contains(key):
        return None

    try:
        backend_cls = SpeechRegistry.get(key)

        if key == "faster-whisper":
            return backend_cls(
                model_size=config.speech.model,
                device=config.speech.device,
                compute_type=config.speech.compute_type,
            )
        elif key == "whisper-cpp":
            return backend_cls(
                model_size=config.speech.model,
                preferred_language=getattr(config.speech, "preferred_language", ""),
            )
        elif key == "openai":
            api_key = os.environ.get("OPENAI_API_KEY", "")
            if not api_key:
                return None
            return backend_cls(api_key=api_key)
        elif key == "deepgram":
            api_key = os.environ.get("DEEPGRAM_API_KEY", "")
            if not api_key:
                return None
            return backend_cls(api_key=api_key)
        else:
            return backend_cls()
    except Exception:
        return None


def get_speech_backend(config: "JarvisConfig") -> Optional["SpeechBackend"]:
    """Resolve the speech backend from config.

    If ``config.speech.backend`` is ``"auto"``, tries backends in
    priority order and returns the first healthy one.
    """
    # Trigger registration of built-in backends
    import myjarvis.speech  # noqa: F401

    backend_key = config.speech.backend

    if backend_key != "auto":
        backend = _create_backend(backend_key, config)
        try:
            if backend is not None and backend.health():
                return backend
        except Exception:
            backend = None
        # The chosen backend is not ready (e.g. Parakeet engine or model is
        # missing): fall back to the next local backend, Whisper first.
        for key in DISCOVERY_ORDER:
            if key == backend_key:
                continue
            fallback = _create_backend(key, config)
            if fallback is None:
                continue
            try:
                if fallback.health():
                    return fallback
            except Exception:
                continue
        return None

    # Auto-discovery: try each in priority order
    for key in DISCOVERY_ORDER:
        backend = _create_backend(key, config)
        if backend is None:
            continue
        try:
            if backend.health():
                return backend
        except Exception:
            continue

    return None
