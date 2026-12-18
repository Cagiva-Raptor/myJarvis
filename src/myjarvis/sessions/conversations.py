"""Cross-device web-chat history.

The web UI keeps conversations in the browser, which made them invisible on
other devices.  This store is the server-side copy: one row per conversation
with the device that last wrote it, and a per-conversation retention window
that defaults to :data:`DEFAULT_RETENTION_DAYS` days.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from myjarvis.core.paths import get_config_dir

logger = logging.getLogger(__name__)

# Conversations expire after a week unless a user picks another window.
DEFAULT_RETENTION_DAYS = 7
# 0 means "keep forever"; anything above this is rejected as a typo.
MAX_RETENTION_DAYS = 3650


def _now_ms() -> int:
    return int(time.time() * 1000)


class ConversationStore:
    """SQLite-backed cross-device conversation history."""

    def __init__(self, db_path: Optional[str] = None) -> None:
        path = Path(db_path) if db_path else get_config_dir() / "conversations.db"
        if str(path) != ":memory:":
            from myjarvis.security.file_utils import secure_create

            secure_create(path)
        self._lock = threading.RLock()
        self._db = sqlite3.connect(str(path), check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._create_tables()

    # -- schema ---------------------------------------------------------------

    def _create_tables(self) -> None:
        with self._lock:
            self._db.executescript(
                """
                CREATE TABLE IF NOT EXISTS conversations (
                    id             TEXT PRIMARY KEY,
                    device_id      TEXT NOT NULL DEFAULT '',
                    device_name    TEXT NOT NULL DEFAULT '',
                    title          TEXT NOT NULL DEFAULT '',
                    model          TEXT NOT NULL DEFAULT '',
                    created_at     INTEGER NOT NULL DEFAULT 0,
                    updated_at     INTEGER NOT NULL DEFAULT 0,
                    retention_days INTEGER,
                    messages       TEXT NOT NULL DEFAULT '[]',
                    synced_at      INTEGER NOT NULL DEFAULT 0,
                    language       TEXT NOT NULL DEFAULT ''
                );
                CREATE INDEX IF NOT EXISTS idx_conversations_updated_at
                    ON conversations (updated_at);
                """
            )
            columns = {
                row["name"]
                for row in self._db.execute("PRAGMA table_info(conversations)")
            }
            if "language" not in columns:
                self._db.execute(
                    "ALTER TABLE conversations ADD COLUMN "
                    "language TEXT NOT NULL DEFAULT ''"
                )
            self._db.commit()

    # -- public API -----------------------------------------------------------

    def upsert(self, record: Dict[str, Any]) -> Dict[str, Any]:
        """Insert or update a conversation (last writer wins on ``updated_at``)."""
        conversation_id = str(record.get("id") or "").strip()
        if not conversation_id:
            raise ValueError("A conversation id is required")

        updated_at = int(record.get("updated_at") or 0) or _now_ms()
        created_at = int(record.get("created_at") or 0) or updated_at
        messages = record.get("messages")
        if not isinstance(messages, list):
            messages = []

        retention = record.get("retention_days")
        if retention is not None:
            retention = _validate_retention(retention)
        language = str(record.get("language") or "").strip().lower()[:8]

        with self._lock:
            self._db.execute(
                """
                INSERT INTO conversations (
                    id, device_id, device_name, title, model,
                    created_at, updated_at, retention_days, messages, synced_at,
                    language
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    device_id = excluded.device_id,
                    device_name = excluded.device_name,
                    title = excluded.title,
                    model = excluded.model,
                    created_at = MIN(conversations.created_at, excluded.created_at),
                    updated_at = excluded.updated_at,
                    retention_days = COALESCE(
                        excluded.retention_days, conversations.retention_days
                    ),
                    messages = excluded.messages,
                    synced_at = excluded.synced_at,
                    language = excluded.language
                WHERE excluded.updated_at >= conversations.updated_at
                """,
                (
                    conversation_id,
                    str(record.get("device_id") or ""),
                    str(record.get("device_name") or ""),
                    str(record.get("title") or ""),
                    str(record.get("model") or ""),
                    created_at,
                    updated_at,
                    retention,
                    json.dumps(messages),
                    _now_ms(),
                    language,
                ),
            )
            self._db.commit()
            row = self._db.execute(
                "SELECT * FROM conversations WHERE id = ?", (conversation_id,)
            ).fetchone()
        return _to_dict(row) if row else {}

    def list(
        self,
        *,
        limit: int = 200,
        device_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """Return stored conversations, newest first (expired ones removed)."""
        self.purge_expired()
        query = "SELECT * FROM conversations"
        params: List[Any] = []
        if device_id:
            query += " WHERE device_id = ?"
            params.append(device_id)
        query += " ORDER BY updated_at DESC LIMIT ?"
        params.append(max(1, min(int(limit), 1000)))
        with self._lock:
            rows = self._db.execute(query, params).fetchall()
        return [_to_dict(row) for row in rows]

    def get(self, conversation_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM conversations WHERE id = ?", (conversation_id,)
            ).fetchone()
        return _to_dict(row) if row else None

    def set_retention(
        self, conversation_id: str, retention_days: Optional[int]
    ) -> Optional[Dict[str, Any]]:
        """Set the retention window (``None`` restores the 7-day default)."""
        retention = None if retention_days is None else _validate_retention(retention_days)
        with self._lock:
            cur = self._db.execute(
                "UPDATE conversations SET retention_days = ?, synced_at = ?"
                " WHERE id = ?",
                (retention, _now_ms(), conversation_id),
            )
            self._db.commit()
            if cur.rowcount == 0:
                return None
            row = self._db.execute(
                "SELECT * FROM conversations WHERE id = ?", (conversation_id,)
            ).fetchone()
        return _to_dict(row) if row else None

    def delete(self, conversation_id: str) -> bool:
        with self._lock:
            cur = self._db.execute(
                "DELETE FROM conversations WHERE id = ?", (conversation_id,)
            )
            self._db.commit()
        return cur.rowcount > 0

    def purge_expired(self) -> int:
        """Delete conversations whose retention window has passed."""
        cutoff_id = "updated_at < ? - COALESCE(retention_days, ?) * 86400000"
        now = _now_ms()
        with self._lock:
            cur = self._db.execute(
                f"DELETE FROM conversations WHERE COALESCE(retention_days, ?) > 0"
                f" AND {cutoff_id}",
                (DEFAULT_RETENTION_DAYS, now, DEFAULT_RETENTION_DAYS),
            )
            self._db.commit()
        if cur.rowcount:
            logger.info("Purged %d expired conversation(s)", cur.rowcount)
        return int(cur.rowcount or 0)

    def devices(self) -> List[Dict[str, Any]]:
        """Aggregate device labels so the UI can show what synced in."""
        with self._lock:
            rows = self._db.execute(
                "SELECT device_id, device_name, COUNT(*) AS conversations,"
                " MAX(updated_at) AS last_updated"
                " FROM conversations GROUP BY device_id, device_name"
                " ORDER BY last_updated DESC"
            ).fetchall()
        return [
            {
                "device_id": row["device_id"],
                "device_name": row["device_name"],
                "conversations": row["conversations"],
                "last_updated": row["last_updated"],
            }
            for row in rows
        ]


def _validate_retention(value: Any) -> int:
    try:
        days = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError("retention_days must be an integer") from exc
    if days < 0 or days > MAX_RETENTION_DAYS:
        raise ValueError(
            f"retention_days must be between 0 and {MAX_RETENTION_DAYS} "
            "(0 keeps the conversation forever)"
        )
    return days


def _to_dict(row: sqlite3.Row) -> Dict[str, Any]:
    data = dict(row)
    try:
        data["messages"] = json.loads(data.get("messages") or "[]")
    except json.JSONDecodeError:
        data["messages"] = []
    retention = data.get("retention_days")
    effective = DEFAULT_RETENTION_DAYS if retention is None else int(retention)
    data["retention_days"] = effective
    data["retention_is_default"] = retention is None
    data["expires_at"] = (
        None
        if effective == 0
        else int(data.get("updated_at") or 0) + effective * 86400000
    )
    return data


__all__ = [
    "ConversationStore",
    "DEFAULT_RETENTION_DAYS",
    "MAX_RETENTION_DAYS",
]
