"""Cooperative cancellation for a running agent request.

The HTTP layer creates one ``threading.Event`` per chat request and installs it
in the worker thread through ``set_cancel_event``. Long-running agent loops and
the tool executor check ``is_cancelled()`` between turns and before every tool
call, so stopping a prompt releases the shared agent instead of letting the
whole tool loop keep running in the background.
"""

from __future__ import annotations

import threading
from contextvars import ContextVar, Token
from typing import Optional

_cancel_event: ContextVar[Optional[threading.Event]] = ContextVar(
    "myjarvis_agent_cancel", default=None
)


def set_cancel_event(event: Optional[threading.Event]) -> Token:
    return _cancel_event.set(event)


def reset_cancel_event(token: Token) -> None:
    _cancel_event.reset(token)


def current_cancel_event() -> Optional[threading.Event]:
    return _cancel_event.get()


def is_cancelled() -> bool:
    event = _cancel_event.get()
    return bool(event is not None and event.is_set())
