"""In-flight chat request cancellation registry.

The desktop UI sends a ``request_id`` with every chat completion and calls
``POST /v1/chat/cancel`` when the user presses Stop (or Escape). The streaming
handler and the agent worker share the same ``threading.Event``.
"""

from __future__ import annotations

import threading
from typing import Optional

_active: dict[str, threading.Event] = {}
_lock = threading.Lock()


def register_request(request_id: Optional[str], event: threading.Event) -> None:
    if not request_id:
        return
    with _lock:
        _active[request_id] = event


def release_request(request_id: Optional[str]) -> None:
    if not request_id:
        return
    with _lock:
        _active.pop(request_id, None)


def cancel_request(request_id: Optional[str]) -> bool:
    if not request_id:
        return False
    with _lock:
        event = _active.get(request_id)
    if event is None:
        return False
    event.set()
    return True


def active_request_count() -> int:
    with _lock:
        return len(_active)
