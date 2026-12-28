"""Experimental behavioral analysis API.

This feature records observable measurements, not lies or truth judgments.
It never labels a person deceptive; the UI uses inconclusive/consistent/inconsistent.
"""

from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any, Dict, List

from fastapi import APIRouter
from pydantic import BaseModel, Field

router = APIRouter(prefix="/v1/behavior-analysis", tags=["behavior-analysis"])

DB_PATH = Path.home() / ".myjarvis" / "behavior_analysis.db"


class ScanRequest(BaseModel):
    source: str = Field(default="live", max_length=80)
    filename: str = Field(default="", max_length=255)
    duration_seconds: float = Field(default=0, ge=0)
    claim: str = Field(default="", max_length=2000)
    status: str = Field(default="inconclusive", max_length=40)
    frame_count: int = Field(default=0, ge=0)
    landmark_count: int = Field(default=478, ge=0)
    metrics: Dict[str, Any] = Field(default_factory=dict)
    disclaimer: str = "Experimental measurement, not a lie detector"


def _conn() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.execute(
        """CREATE TABLE IF NOT EXISTS scans (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at TEXT DEFAULT (datetime('now')),
            source TEXT NOT NULL,
            filename TEXT NOT NULL,
            duration_seconds REAL NOT NULL,
            claim TEXT NOT NULL,
            status TEXT NOT NULL,
            frame_count INTEGER NOT NULL,
            landmark_count INTEGER NOT NULL,
            metrics_json TEXT NOT NULL,
            disclaimer TEXT NOT NULL
        )"""
    )
    return conn


@router.post("/scans")
async def save_scan(body: ScanRequest) -> Dict[str, Any]:
    import json

    with _conn() as conn:
        cur = conn.execute(
            "INSERT INTO scans (source, filename, duration_seconds, claim, status, "
            "frame_count, landmark_count, metrics_json, disclaimer) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                body.source,
                body.filename,
                body.duration_seconds,
                body.claim,
                body.status,
                body.frame_count,
                body.landmark_count,
                json.dumps(body.metrics),
                body.disclaimer,
            ),
        )
        return {"id": cur.lastrowid, "saved": True}


@router.get("/scans")
async def list_scans(limit: int = 50) -> Dict[str, Any]:
    import json

    with _conn() as conn:
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT * FROM scans ORDER BY id DESC LIMIT ?", (max(1, min(limit, 200)),)
        ).fetchall()
    scans: List[Dict[str, Any]] = []
    for row in rows:
        item = dict(row)
        item["metrics"] = json.loads(item.pop("metrics_json", "{}") or "{}")
        scans.append(item)
    return {"scans": scans}
