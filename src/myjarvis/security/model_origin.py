"""Which model asked for the current tool call, and whether it is a cloud model.

Set per chat request in the server, read by the shell gate. Local models are
Ollama-style names (containing ':') or the known local engines. Anything else is
treated as cloud, so an unknown model gets the stricter rules.
"""

from __future__ import annotations

import contextvars

_current_model: contextvars.ContextVar[str] = contextvars.ContextVar("current_model", default="")

LOCAL_PREFIXES = ("openjarvis", "strata", "inkling", "phonon", "qwen", "deepseek-local")


def set_model(name: str) -> None:
    _current_model.set(name or "")


def current_model() -> str:
    return _current_model.get()


def is_cloud(name: str | None = None) -> bool:
    model = (name if name is not None else current_model()).strip().lower()
    if not model:
        return True
    if ":" in model:
        return False
    return not model.startswith(LOCAL_PREFIXES)
