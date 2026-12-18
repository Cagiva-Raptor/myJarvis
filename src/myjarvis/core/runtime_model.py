"""Runtime model override for the running server process.

The model_set tool changes the configured model and records an override so the
running server uses the new model for the next chat requests without a restart.
The override maps the previously active model id to the new model id, so a
request that explicitly selects another model still uses that other model.
"""

from __future__ import annotations

import threading
from typing import Optional, Tuple

_lock = threading.Lock()
_override: Optional[Tuple[str, str]] = None


def set_override(old_model: str, new_model: str) -> None:
    """Use *new_model* for requests that ask for *old_model*."""
    global _override
    with _lock:
        _override = (old_model or "", new_model or "")


def get_override() -> Optional[Tuple[str, str]]:
    """Return the (old_model, new_model) override pair, if any."""
    with _lock:
        return _override


def clear_override() -> None:
    """Remove the runtime override."""
    global _override
    with _lock:
        _override = None


def resolve_model(requested: str) -> str:
    """Map a requested model id through the runtime override."""
    with _lock:
        if _override is not None and requested == _override[0]:
            return _override[1]
    return requested


def active_model(configured: str) -> str:
    """Return the overridden model, else the configured/default model."""
    with _lock:
        if _override is not None and _override[1]:
            return _override[1]
    return configured
