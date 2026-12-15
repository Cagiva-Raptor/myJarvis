"""Reminders and scheduled batches.

Two small stores that share one SQLite file:

* ``reminders`` — action items taken from a conversation (or typed by hand),
  with an optional due time.
* ``batches`` — named prompts that run on a cron schedule ("batches").  A batch
  runs the normal agent, so it can use tools, and keeps its last result.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from myjarvis.core.paths import get_config_dir


def _now_ms() -> int:
    return int(time.time() * 1000)


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _row_to_dict(row: sqlite3.Row) -> Dict[str, Any]:
    return {key: row[key] for key in row.keys()}


def next_run(cron: str, after: Optional[str] = None) -> Optional[str]:
    """Return the next ISO timestamp for *cron*, or None when it is invalid."""
    try:
        from croniter import croniter
    except ImportError:
        return None

    base = datetime.now(timezone.utc)
    if after:
        try:
            base = datetime.fromisoformat(after)
            if base.tzinfo is None:
                base = base.replace(tzinfo=timezone.utc)
        except ValueError:
            pass
    try:
        nxt = croniter(cron, base).get_next(datetime)
    except Exception:  # noqa: BLE001 - a bad expression must not break the loop
        return None
    if nxt.tzinfo is None:
        nxt = nxt.replace(tzinfo=timezone.utc)
    return nxt.isoformat(timespec="seconds")


class RoutineStore:
    """SQLite store for reminders and scheduled batches."""

    def __init__(self, db_path: Optional[str] = None) -> None:
        path = Path(db_path) if db_path else get_config_dir() / "routines.db"
        if str(path) != ":memory:":
            from myjarvis.security.file_utils import secure_create

            secure_create(path)
        self._lock = threading.RLock()
        self._db = sqlite3.connect(str(path), check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._create_tables()

    def _create_tables(self) -> None:
        with self._lock:
            self._db.executescript(
                """
                CREATE TABLE IF NOT EXISTS reminders (
                    id              TEXT PRIMARY KEY,
                    text            TEXT NOT NULL,
                    due_at          TEXT,
                    status          TEXT NOT NULL DEFAULT 'open',
                    source          TEXT NOT NULL DEFAULT 'manual',
                    conversation_id TEXT NOT NULL DEFAULT '',
                    created_at      INTEGER NOT NULL DEFAULT 0,
                    done_at         INTEGER
                );
                CREATE TABLE IF NOT EXISTS batches (
                    id          TEXT PRIMARY KEY,
                    name        TEXT NOT NULL,
                    prompt      TEXT NOT NULL,
                    cron        TEXT NOT NULL,
                    enabled     INTEGER NOT NULL DEFAULT 1,
                    next_run    TEXT,
                    last_run    TEXT,
                    last_status TEXT NOT NULL DEFAULT '',
                    last_result TEXT NOT NULL DEFAULT '',
                    run_count   INTEGER NOT NULL DEFAULT 0,
                    created_at  INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS batch_runs (
                    id          INTEGER PRIMARY KEY AUTOINCREMENT,
                    batch_id    TEXT NOT NULL,
                    started_at  TEXT NOT NULL,
                    finished_at TEXT,
                    success     INTEGER NOT NULL DEFAULT 0,
                    result      TEXT NOT NULL DEFAULT '',
                    error       TEXT NOT NULL DEFAULT ''
                );
                """
            )
            self._db.commit()

    # -- reminders ------------------------------------------------------------

    def list_reminders(self, include_done: bool = False) -> List[Dict[str, Any]]:
        with self._lock:
            sql = "SELECT * FROM reminders"
            if not include_done:
                sql += " WHERE status = 'open'"
            sql += (
                " ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END,"
                " due_at ASC, created_at DESC"
            )
            return [_row_to_dict(r) for r in self._db.execute(sql)]

    def add_reminder(
        self,
        text: str,
        due_at: Optional[str] = None,
        source: str = "manual",
        conversation_id: str = "",
    ) -> Dict[str, Any]:
        text = text.strip()
        if not text:
            raise ValueError("A reminder needs text")
        record = {
            "id": uuid.uuid4().hex[:12],
            "text": text,
            "due_at": due_at or None,
            "status": "open",
            "source": source,
            "conversation_id": conversation_id,
            "created_at": _now_ms(),
            "done_at": None,
        }
        with self._lock:
            self._db.execute(
                "INSERT INTO reminders (id, text, due_at, status, source,"
                " conversation_id, created_at, done_at)"
                " VALUES (:id, :text, :due_at, :status, :source,"
                " :conversation_id, :created_at, :done_at)",
                record,
            )
            self._db.commit()
        return record

    def update_reminder(self, reminder_id: str, status: Optional[str] = None,
                        text: Optional[str] = None, due_at: Optional[str] = None
                        ) -> Optional[Dict[str, Any]]:
        fields: Dict[str, Any] = {}
        if status in ("open", "done"):
            fields["status"] = status
            fields["done_at"] = _now_ms() if status == "done" else None
        if text is not None:
            fields["text"] = text.strip()
        if due_at is not None:
            fields["due_at"] = due_at or None
        if not fields:
            return self.get_reminder(reminder_id)
        assignments = ", ".join(f"{key} = ?" for key in fields)
        with self._lock:
            self._db.execute(
                f"UPDATE reminders SET {assignments} WHERE id = ?",  # nosec B608
                (*fields.values(), reminder_id),
            )
            self._db.commit()
        return self.get_reminder(reminder_id)

    def get_reminder(self, reminder_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM reminders WHERE id = ?", (reminder_id,)
            ).fetchone()
        return _row_to_dict(row) if row else None

    def delete_reminder(self, reminder_id: str) -> bool:
        with self._lock:
            cur = self._db.execute("DELETE FROM reminders WHERE id = ?", (reminder_id,))
            self._db.commit()
        return cur.rowcount > 0

    # -- batches --------------------------------------------------------------

    def list_batches(self) -> List[Dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM batches ORDER BY created_at ASC"
            ).fetchall()
        return [_row_to_dict(r) for r in rows]

    def get_batch(self, batch_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM batches WHERE id = ?", (batch_id,)
            ).fetchone()
        return _row_to_dict(row) if row else None

    def create_batch(
        self,
        name: str,
        prompt: str,
        cron: str,
        enabled: bool = True,
    ) -> Dict[str, Any]:
        name = name.strip()
        prompt = prompt.strip()
        cron = cron.strip()
        if not name or not prompt or not cron:
            raise ValueError("A batch needs a name, a prompt and a cron schedule")
        nxt = next_run(cron)
        if nxt is None:
            raise ValueError(f"Invalid cron expression: {cron}")
        record = {
            "id": uuid.uuid4().hex[:12],
            "name": name,
            "prompt": prompt,
            "cron": cron,
            "enabled": 1 if enabled else 0,
            "next_run": nxt if enabled else None,
            "last_run": None,
            "last_status": "",
            "last_result": "",
            "run_count": 0,
            "created_at": _now_ms(),
        }
        with self._lock:
            self._db.execute(
                "INSERT INTO batches (id, name, prompt, cron, enabled, next_run,"
                " last_run, last_status, last_result, run_count, created_at)"
                " VALUES (:id, :name, :prompt, :cron, :enabled, :next_run,"
                " :last_run, :last_status, :last_result, :run_count, :created_at)",
                record,
            )
            self._db.commit()
        return record

    def update_batch(self, batch_id: str, **fields: Any) -> Optional[Dict[str, Any]]:
        current = self.get_batch(batch_id)
        if current is None:
            return None

        updates: Dict[str, Any] = {}
        if "name" in fields and fields["name"] is not None:
            updates["name"] = str(fields["name"]).strip()
        if "prompt" in fields and fields["prompt"] is not None:
            updates["prompt"] = str(fields["prompt"]).strip()
        if fields.get("cron"):
            cron = str(fields["cron"]).strip()
            nxt = next_run(cron)
            if nxt is None:
                raise ValueError(f"Invalid cron expression: {cron}")
            updates["cron"] = cron
            updates["next_run"] = nxt if fields.get("enabled", current["enabled"]) else None
        if "enabled" in fields and fields["enabled"] is not None:
            enabled = bool(fields["enabled"])
            updates["enabled"] = 1 if enabled else 0
            updates["next_run"] = (
                next_run(updates.get("cron", current["cron"])) if enabled else None
            )
        if not updates:
            return current
        assignments = ", ".join(f"{key} = ?" for key in updates)
        with self._lock:
            self._db.execute(
                f"UPDATE batches SET {assignments} WHERE id = ?",  # nosec B608
                (*updates.values(), batch_id),
            )
            self._db.commit()
        return self.get_batch(batch_id)

    def delete_batch(self, batch_id: str) -> bool:
        with self._lock:
            cur = self._db.execute("DELETE FROM batches WHERE id = ?", (batch_id,))
            self._db.execute("DELETE FROM batch_runs WHERE batch_id = ?", (batch_id,))
            self._db.commit()
        return cur.rowcount > 0

    def due_batches(self, now: Optional[datetime] = None) -> List[Dict[str, Any]]:
        """Batches that are enabled and whose next run has passed."""
        moment = now or datetime.now(timezone.utc)
        stamp = moment.isoformat(timespec="seconds")
        return [
            batch
            for batch in self.list_batches()
            if batch["enabled"] and (batch["next_run"] or "") <= stamp
        ]

    def record_run(
        self,
        batch_id: str,
        result: str,
        success: bool,
        error: str = "",
        started_at: str = "",
    ) -> None:
        finished = _iso_now()
        batch = self.get_batch(batch_id)
        cron = (batch or {}).get("cron", "")
        nxt = next_run(cron, finished) if cron else None
        with self._lock:
            self._db.execute(
                "INSERT INTO batch_runs (batch_id, started_at, finished_at,"
                " success, result, error) VALUES (?, ?, ?, ?, ?, ?)",
                (batch_id, started_at or finished, finished,
                 1 if success else 0, result[:20000], error[:2000]),
            )
            self._db.execute(
                "UPDATE batches SET last_run = ?, last_status = ?,"
                " last_result = ?, run_count = run_count + 1, next_run = ?"
                " WHERE id = ?",
                (finished, "ok" if success else "error", result[:20000], nxt, batch_id),
            )
            self._db.commit()

    def seed_defaults(self) -> int:
        """Create the starter batches on a fresh install.

        Only runs when no batch exists yet, so a deleted batch is never
        resurrected by the next server start.
        """
        if self.list_batches():
            return 0
        defaults = [
            (
                "Morning briefing",
                "0 7 * * *",
                "Give me my morning briefing: unread mail that needs a reply, "
                "Proxmox health, and today's agenda. Keep it short.",
            ),
            (
                "System check",
                "0 20 * * *",
                "Check Proxmox health and disk usage across nodes. Report only "
                "problems; say 'all clear' when there are none.",
            ),
            (
                "Newsletter cleanup",
                "0 8 * * 1",
                "Find newsletters in my Gmail inbox from the last 7 days "
                "(List-Unsubscribe or Precedence: bulk), mark them read and "
                "archive them with gmail_archive. Skip security alerts, "
                "invoices and account notices. Report how many were archived.",
            ),
        ]
        created = 0
        for name, cron, prompt in defaults:
            try:
                self.create_batch(name, prompt, cron)
                created += 1
            except ValueError:
                continue
        return created

    def list_runs(self, batch_id: str, limit: int = 20) -> List[Dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM batch_runs WHERE batch_id = ?"
                " ORDER BY id DESC LIMIT ?",
                (batch_id, limit),
            ).fetchall()
        return [_row_to_dict(r) for r in rows]


def parse_reminder_json(raw: str) -> List[Dict[str, Any]]:
    """Pull a JSON array of reminders out of a model reply."""
    start = raw.find("[")
    end = raw.rfind("]")
    if start < 0 or end <= start:
        return []
    try:
        data = json.loads(raw[start : end + 1])
    except json.JSONDecodeError:
        return []
    if not isinstance(data, list):
        return []
    reminders: List[Dict[str, Any]] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        text = str(item.get("text") or "").strip()
        if not text:
            continue
        due = item.get("due_at")
        reminders.append(
            {"text": text, "due_at": str(due) if due else None}
        )
    return reminders
