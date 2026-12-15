"""The model ladder: the models to try, in order, when one fails."""

from __future__ import annotations

from typing import Any, List

__all__ = ["model_ladder"]


def model_ladder(config: Any, primary: str) -> List[str]:
    """Return ``primary`` followed by the configured fallbacks, without doubles."""
    candidates: List[str] = []

    def add(name: Any) -> None:
        clean = str(name or "").strip()
        if clean and clean not in candidates:
            candidates.append(clean)

    add(primary)
    intelligence = getattr(config, "intelligence", None)
    if intelligence is not None:
        add(getattr(intelligence, "fallback_model", ""))
        for part in str(getattr(intelligence, "model_ladder", "") or "").split(","):
            add(part)
    return candidates
