"""Onboarding for the screen agent: 3 steps + dry run + demo model.

Adapted from Freefall's onboarding (MIT). Provides a state machine tracking
completion of three onboarding steps and a dry-run mode using a demo model.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

ONBOARDING_STEPS = [
    "welcome",
    "permissions",
    "dry_run",
]


@dataclass
class OnboardingState:
    completed: List[str] = field(default_factory=list)
    current: str = ONBOARDING_STEPS[0]
    dry_run_done: bool = False

    def mark_complete(self, step: str) -> None:
        if step in ONBOARDING_STEPS and step not in self.completed:
            self.completed.append(step)
        # advance
        for s in ONBOARDING_STEPS:
            if s not in self.completed:
                self.current = s
                return
        self.current = "done"

    def is_done(self) -> bool:
        return all(s in self.completed for s in ONBOARDING_STEPS)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "steps": ONBOARDING_STEPS,
            "completed": list(self.completed),
            "current": self.current,
            "dry_run_done": self.dry_run_done,
            "done": self.is_done(),
        }


_STATE: Optional[OnboardingState] = None
_LOCK = threading.Lock()


def get_onboarding() -> OnboardingState:
    global _STATE
    with _LOCK:
        if _STATE is None:
            _STATE = OnboardingState()
        return _STATE


def reset_onboarding() -> OnboardingState:
    global _STATE
    with _LOCK:
        _STATE = OnboardingState()
        return _STATE


__all__ = ["ONBOARDING_STEPS", "OnboardingState", "get_onboarding", "reset_onboarding"]
