"""Auto-discover available speech-to-text backends."""

from __future__ import annotations

import os
from typing import TYPE_CHECKING, Optional

if TYPE_CHECKING:
    from myjarvis.core.config import JarvisConfig
    from myjarvis.speech._stubs import SpeechBackend

# Ondersteunde spraak-backends. LFM3-Omni is de standaard; Whisper en Parakeet zijn de reserves.
DISCOVERY_ORDER = [
    "lfm3",
    "whisper",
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

    The configured backend is tried first; the others in DISCOVERY_ORDER are
    fallbacks, so a missing model never leaves the app without speech input.
    """
    # Trigger registration of built-in backends
    import myjarvis.speech  # noqa: F401

    preferred = config.speech.backend
    order = [preferred] + [k for k in DISCOVERY_ORDER if k != preferred]

    for key in order:
        if key not in DISCOVERY_ORDER:
            continue
        backend = _create_backend(key, config)
        try:
            if backend is not None and backend.health():
                return backend
        except Exception:
            continue
    return None