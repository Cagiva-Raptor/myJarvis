"""Auto-discover available speech-to-text backends."""

from __future__ import annotations

import os
from typing import TYPE_CHECKING, Optional

if TYPE_CHECKING:
    from myjarvis.core.config import JarvisConfig
    from myjarvis.speech._stubs import SpeechBackend

# Only Parakeet is supported.
DISCOVERY_ORDER = [
    "parakeet",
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

        if key == "parakeet":
            return backend_cls(
                preferred_language=getattr(config.speech, "preferred_language", ""),
            )
        else:
            return backend_cls()
    except Exception:
        return None


def get_speech_backend(config: "JarvisConfig") -> Optional["SpeechBackend"]:
    """Resolve the speech backend from config.

    Only Parakeet is supported.
    """
    # Trigger registration of built-in backends
    import myjarvis.speech  # noqa: F401

    backend_key = config.speech.backend

    if backend_key != "parakeet":
        backend_key = "parakeet"

    backend = _create_backend(backend_key, config)
    try:
        if backend is not None and backend.health():
            return backend
    except Exception:
        backend = None

    return backend