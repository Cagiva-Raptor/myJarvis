"""Router for /v1/preferences — per-user UI settings shared across devices.

Every setting that is not tied to a device or OS is stored per user, so the
Mac app and a remote browser for the same user see the same values. Device
settings (connection, camera, HUD position, ...) stay in the browser.
"""

from __future__ import annotations

import logging
import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional

from fastapi import APIRouter, Body, Request

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/preferences", tags=["preferences"])

_LOCK = threading.Lock()

# Settings keys (camelCase, matching the frontend store) that sync per user.
ALLOWED_KEYS = frozenset(
    {
        "theme",
        "defaultModel",
        "defaultAgent",
        "temperature",
        "maxTokens",
        "speechEnabled",
        "voiceOutputEnabled",
        "voiceAutoplay",
        "voiceIds",
        "voiceEngines",
        "voiceEnginesEnabled",
        "speechLanguage",
        "defaultChatLanguage",
        "voiceAutoSend",
        "replyInInputLanguage",
        "googleDriveEnabled",
        "mailPageSize",
    }
)
_LANGUAGE_KEYS = frozenset({"speechLanguage", "defaultChatLanguage"})
_ALLOWED_LANGUAGES = frozenset({"auto", "nl", "en", "es"})
# Key used when auth is disabled or nobody is logged in.
_SHARED_USER = "__shared__"


def _db_path() -> Path:
    from myjarvis.core.paths import get_config_dir

    return get_config_dir() / "preferences.db"


def _connect() -> sqlite3.Connection:
    path = _db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.execute(
        "CREATE TABLE IF NOT EXISTS user_preferences ("
        "user_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, "
        "updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, key))"
    )
    return conn


def _user_key(request: Optional[Request]) -> str:
    if request is None:
        return _SHARED_USER
    try:
        from myjarvis.server.users_router import current_user

        user = current_user(request)
    except Exception:
        user = None
    return str(user.get("id")) if user and user.get("id") else _SHARED_USER


def _clean(key: str, value: Any) -> Any:
    if key not in ALLOWED_KEYS:
        return None
    if key in _LANGUAGE_KEYS:
        text = str(value or "").strip().lower()
        return text if text in _ALLOWED_LANGUAGES else "auto"
    return value


def _load(user_id: str) -> Dict[str, Any]:
    with _LOCK:
        conn = _connect()
        try:
            rows = conn.execute(
                "SELECT key, value FROM user_preferences WHERE user_id = ?",
                (user_id,),
            ).fetchall()
        finally:
            conn.close()
    result: Dict[str, Any] = {}
    for key, raw in rows:
        if key not in ALLOWED_KEYS:
            continue
        try:
            result[str(key)] = json.loads(raw)
        except (TypeError, ValueError):
            continue
    return result


@router.get("")
async def get_preferences(request: Request) -> Dict[str, Any]:
    return {"preferences": _load(_user_key(request)), "user_id": _user_key(request)}


@router.put("")
async def put_preferences(
    request: Request, payload: Dict[str, Any] = Body(default_factory=dict)
) -> Dict[str, Any]:
    user_id = _user_key(request)
    now = int(time.time() * 1000)
    with _LOCK:
        conn = _connect()
        try:
            for key, value in (payload or {}).items():
                clean = _clean(key, value)
                if clean is None:
                    continue
                conn.execute(
                    "INSERT INTO user_preferences (user_id, key, value, updated_at) "
                    "VALUES (?, ?, ?, ?) "
                    "ON CONFLICT(user_id, key) DO UPDATE SET "
                    "value = excluded.value, updated_at = excluded.updated_at",
                    (user_id, key, json.dumps(clean), now),
                )
            conn.commit()
        finally:
            conn.close()
    return {"preferences": _load(user_id), "user_id": user_id}


__all__ = ["router"]
