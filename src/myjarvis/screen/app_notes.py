"""Per-app notes: short instructions the model follows in one app only.

Stored as JSON under ``~/.myjarvis/app_notes.json`` (override with
``MYJARVIS_APP_NOTES_FILE`` for tests).
"""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Dict

_LOCK = threading.Lock()
_MAX_NOTES = 20_000


def _path() -> Path:
    override = os.environ.get("MYJARVIS_APP_NOTES_FILE")
    if override:
        return Path(override)
    return Path.home() / ".myjarvis" / "app_notes.json"


def load_notes() -> Dict[str, str]:
    try:
        raw = _path().read_text(encoding="utf-8")
        data = json.loads(raw)
        if isinstance(data, dict):
            return {str(k): str(v) for k, v in data.items() if isinstance(v, str)}
    except (OSError, ValueError):
        pass
    return {}


def _save(notes: Dict[str, str]) -> None:
    path = _path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(notes, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def get_notes(app: str) -> str:
    key = (app or "").strip().lower()
    if not key:
        return ""
    with _LOCK:
        return load_notes().get(key, "")


def set_notes(app: str, text: str) -> None:
    key = (app or "").strip().lower()
    if not key:
        raise ValueError("app name is required")
    value = (text or "").strip()[:_MAX_NOTES]
    with _LOCK:
        notes = load_notes()
        if value:
            notes[key] = value
        else:
            notes.pop(key, None)
        _save(notes)


def delete_notes(app: str) -> None:
    set_notes(app, "")


def all_notes() -> Dict[str, str]:
    with _LOCK:
        return load_notes()


__all__ = ["load_notes", "get_notes", "set_notes", "delete_notes", "all_notes"]
