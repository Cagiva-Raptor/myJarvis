"""Acknowledgements for data-source alerts ("I already saw this one").

The Data Sources view paints a connector red while its sync reports an error.
After the user has looked at the problem — by clicking "Mark as seen" or by
telling Jarvis in chat — the alert is acknowledged and the card turns orange
instead of red.

The record is keyed by the exact error text. A different error on the same
connector shows up red again, so nothing new gets hidden.
"""

from __future__ import annotations

import json
import logging
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional

logger = logging.getLogger(__name__)

_LOCK = threading.Lock()


def _store_path() -> Path:
    from myjarvis.core.config import DEFAULT_CONFIG_DIR

    return DEFAULT_CONFIG_DIR / "connector_alert_acks.json"


def _read() -> Dict[str, Dict[str, Any]]:
    """Return the stored acknowledgements, keyed by connector id."""
    path = _store_path()
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}
    except OSError as exc:  # noqa: BLE001
        logger.debug("cannot read alert acknowledgements: %s", exc)
        return {}
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        logger.warning("ignoring corrupt alert acknowledgement file %s", path)
        return {}
    acks = data.get("acks") if isinstance(data, dict) else None
    return acks if isinstance(acks, dict) else {}


def _write(acks: Dict[str, Dict[str, Any]]) -> None:
    path = _store_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(
            json.dumps({"acks": acks}, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
        tmp.replace(path)
    except OSError as exc:  # noqa: BLE001
        logger.warning("cannot save alert acknowledgements: %s", exc)


def acknowledge(connector_id: str, error: str) -> bool:
    """Mark *error* on *connector_id* as seen.

    Returns False when there is nothing to mark (no connector id or no error
    text), so callers can report that instead of pretending it worked.
    """
    cid = (connector_id or "").strip()
    text = (error or "").strip()
    if not cid or not text:
        return False
    with _LOCK:
        acks = _read()
        acks[cid] = {
            "error": text,
            "acknowledged_at": datetime.now(timezone.utc).isoformat(),
        }
        _write(acks)
    return True


def is_acknowledged(connector_id: str, error: Optional[str]) -> bool:
    """True when this exact error was acknowledged before."""
    text = (error or "").strip()
    if not text:
        return False
    entry = _read().get((connector_id or "").strip())
    return bool(entry) and entry.get("error") == text


def clear(connector_id: str) -> None:
    """Drop the acknowledgement for *connector_id* ("mark as unseen")."""
    cid = (connector_id or "").strip()
    if not cid:
        return
    with _LOCK:
        acks = _read()
        if acks.pop(cid, None) is not None:
            _write(acks)


def list_acks() -> Dict[str, Dict[str, Any]]:
    """Return every stored acknowledgement (used by status views)."""
    return _read()


__all__ = ["acknowledge", "clear", "is_acknowledged", "list_acks"]
