"""Undo journal for changes Jarvis makes to files.

Every recorded change stores the inverse action, so ``undo_last`` can put the
file back the way it was. The journal is a small SQLite database next to the
other Jarvis data.
"""

from __future__ import annotations

import base64
import json
import os
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

__all__ = [
    "UndoJournal",
    "get_journal",
    "record_file_write",
]

# A snapshot larger than this is not kept: the journal is for text edits, not
# for moving gigabytes around.
_MAX_SNAPSHOT_BYTES = 2_000_000


def _default_db_path() -> Path:
    override = os.environ.get("MYJARVIS_UNDO_DB")
    if override:
        return Path(override).expanduser()
    from myjarvis.core.paths import get_config_dir

    return get_config_dir() / "undo.db"


class UndoJournal:
    """SQLite journal of reversible actions, newest last."""

    def __init__(self, db_path: Optional[str | Path] = None) -> None:
        self._path = Path(db_path).expanduser() if db_path else _default_db_path()
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._init()

    @property
    def path(self) -> Path:
        return self._path

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self._path), timeout=5.0)
        conn.row_factory = sqlite3.Row
        return conn

    def _init(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS undo_entries (
                    id TEXT PRIMARY KEY,
                    created_at REAL NOT NULL,
                    kind TEXT NOT NULL,
                    description TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    undone INTEGER NOT NULL DEFAULT 0
                )
                """
            )

    def record(self, kind: str, description: str, payload: Dict[str, Any]) -> str:
        entry_id = uuid.uuid4().hex
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO undo_entries (id, created_at, kind, description, payload)"
                " VALUES (?, ?, ?, ?, ?)",
                (entry_id, time.time(), kind, description, json.dumps(payload)),
            )
        return entry_id

    def _row_to_dict(self, row: sqlite3.Row) -> Dict[str, Any]:
        return {
            "id": row["id"],
            "created_at": row["created_at"],
            "kind": row["kind"],
            "description": row["description"],
            "undone": bool(row["undone"]),
        }

    def recent(self, limit: int = 20) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM undo_entries ORDER BY created_at DESC LIMIT ?",
                (max(1, int(limit)),),
            ).fetchall()
        return [self._row_to_dict(r) for r in rows]

    def undo_last(self) -> Dict[str, Any]:
        """Revert the newest change that has not been undone yet."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM undo_entries WHERE undone = 0"
                " ORDER BY created_at DESC LIMIT 1"
            ).fetchone()
        if row is None:
            return {"ok": False, "reason": "Nothing to undo."}

        payload = json.loads(row["payload"])
        try:
            message = self._apply(row["kind"], payload)
        except Exception as exc:  # noqa: BLE001 - report, do not crash a tool call
            return {"ok": False, "reason": f"Undo failed: {exc}", "id": row["id"]}

        with self._connect() as conn:
            conn.execute(
                "UPDATE undo_entries SET undone = 1 WHERE id = ?", (row["id"],)
            )
        return {
            "ok": True,
            "id": row["id"],
            "kind": row["kind"],
            "description": row["description"],
            "message": message,
        }

    def _apply(self, kind: str, payload: Dict[str, Any]) -> str:
        if kind == "file_write":
            return self._undo_file_write(payload)
        raise ValueError(f"Unknown undo kind: {kind}")

    def _undo_file_write(self, payload: Dict[str, Any]) -> str:
        path = Path(payload["path"])
        if "truncate_to" in payload:
            with open(path, "r+b") as handle:
                handle.truncate(int(payload["truncate_to"]))
            return f"Removed the appended text from {path}."
        if payload.get("existed"):
            previous = base64.b64decode(payload["previous_b64"])
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(previous)
            return f"Restored the previous content of {path}."
        if path.exists():
            path.unlink()
            return f"Removed {path}, which did not exist before."
        return f"{path} was already gone."


_JOURNAL: Optional[UndoJournal] = None


def get_journal() -> UndoJournal:
    global _JOURNAL
    if _JOURNAL is None:
        _JOURNAL = UndoJournal()
    return _JOURNAL


def record_file_write(
    path: Path,
    previous: Optional[bytes],
    mode: str = "write",
    *,
    before_size: Optional[int] = None,
) -> None:
    """Record how to undo a write. Never raises: undo must not break a write."""
    try:
        if mode == "append":
            size = before_size if before_size is not None else 0
            get_journal().record(
                "file_write",
                f"Appended to {path}",
                {"path": str(path), "existed": True, "truncate_to": size},
            )
            return
        existed = previous is not None
        if existed and len(previous or b"") > _MAX_SNAPSHOT_BYTES:
            return
        payload: Dict[str, Any] = {"path": str(path), "existed": existed}
        if existed:
            payload["previous_b64"] = base64.b64encode(previous or b"").decode("ascii")
        get_journal().record("file_write", f"Wrote {path}", payload)
    except Exception:
        return
