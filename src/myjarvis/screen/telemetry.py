"""Screen agent timing logs ("six clocks") to local JSONL.

Adapted from Freefall's telemetry idea (MIT). Each turn logs: observation,
transport, inference, dispatch, app response and feedback time in ms.
Stored in ``~/.myjarvis/screen_telemetry.jsonl`` (override with
``MYJARVIS_SCREEN_TELEMETRY_FILE``).
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path
from typing import Any, Dict, Iterable, List

CLOCKS = ("observation_ms", "transport_ms", "inference_ms", "dispatch_ms", "app_response_ms", "feedback_ms")
_LOCK = threading.Lock()


def telemetry_path() -> Path:
    override = os.environ.get("MYJARVIS_SCREEN_TELEMETRY_FILE")
    if override:
        return Path(override)
    return Path.home() / ".myjarvis" / "screen_telemetry.jsonl"


def log_turn(record: Dict[str, Any]) -> Dict[str, Any]:
    entry: Dict[str, Any] = {"ts": time.time()}
    for clock in CLOCKS:
        value = record.get(clock, 0)
        try:
            entry[clock] = round(float(value), 2)
        except (TypeError, ValueError):
            entry[clock] = 0.0
    for key in ("mode", "text", "lines", "ok", "error"):
        if key in record:
            entry[key] = record[key]
    path = telemetry_path()
    with _LOCK:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
    return entry


def read_entries(limit: int = 50) -> List[Dict[str, Any]]:
    path = telemetry_path()
    if not path.exists():
        return []
    try:
        lines = path.read_text(encoding="utf-8").splitlines()[-max(1, limit):]
    except OSError:
        return []
    out: List[Dict[str, Any]] = []
    for line in lines:
        try:
            item = json.loads(line)
            if isinstance(item, dict):
                out.append(item)
        except ValueError:
            continue
    return out


def summarize(entries: Iterable[Dict[str, Any]]) -> Dict[str, Any]:
    rows = list(entries)
    totals = {clock: 0.0 for clock in CLOCKS}
    for row in rows:
        for clock in CLOCKS:
            try:
                totals[clock] += float(row.get(clock, 0) or 0)
            except (TypeError, ValueError):
                pass
    n = max(1, len(rows))
    return {
        "turns": len(rows),
        "averages_ms": {clock: round(totals[clock] / n, 2) for clock in CLOCKS},
    }


__all__ = ["CLOCKS", "telemetry_path", "log_turn", "read_entries", "summarize"]
