"""Action log: a redacted record of every tool call, stored in SQLite.

Every tool result is written with secrets hidden. The newest ``MAX_ROWS``
rows are kept. The server exposes the log on ``GET /v1/actions`` so the user
can see that a task really started and what came back.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import threading
import time
from typing import Any, Dict, List

from myjarvis.core.paths import get_config_dir

logger = logging.getLogger(__name__)

MAX_ROWS = 5000
DEFAULT_LIMIT = 100
MAX_LIMIT = 500
_lock = threading.Lock()


def db_path():
    return get_config_dir() / "action_log.db"


def _connect() -> sqlite3.Connection:
    path = db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(path), timeout=10)
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS actions (
            id INTEGER PRIMARY KEY,
            ts REAL,
            channel TEXT,
            tool TEXT,
            args TEXT,
            result TEXT,
            success INTEGER,
            latency_ms REAL
        )
        """
    )
    return con


def _redact(value: str) -> str:
    try:
        from myjarvis.security.credential_stripper import redact

        return redact(value)
    except Exception:  # noqa: BLE001 - logging must never fail a tool call
        return value


def log_action(
    tool: str,
    args: Any = None,
    result: Any = "",
    *,
    success: bool = True,
    channel: str = "",
    latency_ms: float | None = None,
) -> None:
    """Store one tool call with its arguments and result (both redacted)."""
    try:
        try:
            args_text = json.dumps(args, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            args_text = str(args)
        row = (
            time.time(),
            str(channel or ""),
            str(tool or ""),
            _redact(args_text)[:500],
            _redact(str(result))[:500],
            1 if success else 0,
            float(latency_ms) if latency_ms is not None else None,
        )
        with _lock:
            con = _connect()
            try:
                with con:
                    con.execute(
                        "INSERT INTO actions (ts, channel, tool, args, result, "
                        "success, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
                        row,
                    )
                    con.execute(
                        "DELETE FROM actions WHERE id <= "
                        "(SELECT MAX(id) - ? FROM actions)",
                        (MAX_ROWS,),
                    )
            finally:
                con.close()
    except Exception as exc:  # noqa: BLE001 - never break the tool loop
        logger.debug("Action log write failed for %s: %s", tool, exc)


def recent_actions(limit: int = DEFAULT_LIMIT) -> List[Dict[str, Any]]:
    """Return the newest actions first."""
    capped = max(1, min(int(limit or DEFAULT_LIMIT), MAX_LIMIT))
    try:
        with _lock:
            con = _connect()
            try:
                rows = con.execute(
                    "SELECT ts, channel, tool, args, result, success, latency_ms "
                    "FROM actions ORDER BY id DESC LIMIT ?",
                    (capped,),
                ).fetchall()
            finally:
                con.close()
    except Exception as exc:  # noqa: BLE001
        logger.debug("Action log read failed: %s", exc)
        return []
    keys = ("ts", "channel", "tool", "args", "result", "success", "latency_ms")
    return [{**dict(zip(keys, row)), "success": bool(row[5])} for row in rows]


def clear_actions() -> int:
    """Delete every stored action. Returns the number of deleted rows."""
    try:
        with _lock:
            con = _connect()
            try:
                with con:
                    count = con.execute("SELECT COUNT(*) FROM actions").fetchone()[0]
                    con.execute("DELETE FROM actions")
            finally:
                con.close()
        return int(count)
    except Exception as exc:  # noqa: BLE001
        logger.debug("Action log clear failed: %s", exc)
        return 0


__all__ = ["log_action", "recent_actions", "clear_actions", "db_path", "MAX_ROWS"]
