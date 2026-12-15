"""Local users, roles, sessions and data-source sharing.

The desktop app is single-owner by default. When more than one person uses it,
this module keeps their data apart: every connector (mailbox, chat, agenda) has
one owner, and other users only see it when the owner shares it. Shared access
never copies data into the knowledge base of the other user.

Passwords are hashed with PBKDF2-SHA256. Sessions are opaque tokens in SQLite,
so a restart does not log everyone out.
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

# Permission catalog. The UI uses the same ids, so keep them stable.
PERMISSION_LABELS: Dict[str, str] = {
    "chat": "Chat with Jarvis",
    "agents": "Agents and routines",
    "mail": "Mail",
    "calendar": "Calendar",
    "contacts": "Contacts",
    "drive": "Files and Drive",
    "browser": "Browser",
    "dashboard": "Dashboard",
    "data_sources": "Data sources",
    "memory": "Memory and knowledge",
    "settings": "Settings",
    "users": "Users, roles and sharing",
    "logs": "Logs",
}

ALL_PERMISSIONS: List[str] = list(PERMISSION_LABELS)

DEFAULT_ROLES: Dict[str, List[str]] = {
    "admin": list(ALL_PERMISSIONS),
    "member": [
        "chat",
        "agents",
        "mail",
        "calendar",
        "contacts",
        "drive",
        "browser",
        "dashboard",
        "data_sources",
        "memory",
        "settings",
    ],
    "viewer": ["chat", "mail", "calendar", "dashboard"],
}

_DEFAULT_ADMIN = {
    "username": "jurgen",
    "display_name": "Jurgen",
    "role": "admin",
    "face_name": "Jurgen",
}

_LOCK = threading.Lock()
_INITIALISED = False


def users_db_path() -> Path:
    override = os.environ.get("MYJARVIS_USERS_DB", "")
    if override:
        return Path(override).expanduser()
    from myjarvis.core.config import DEFAULT_CONFIG_DIR

    return Path(DEFAULT_CONFIG_DIR) / "users.db"


class _ClosingConnection:
    """Context manager wrapping a sqlite3 connection.

    sqlite3's own context manager commits/rolls back but does NOT close the
    connection, which leaked file descriptors on the hot path (SessionMiddleware
    runs on every request). This wrapper closes the connection on exit.
    """

    def __init__(self, conn: sqlite3.Connection) -> None:
        self._conn = conn

    def __enter__(self) -> sqlite3.Connection:
        return self._conn

    def __exit__(self, exc_type, exc, tb) -> bool:  # noqa: ANN001
        try:
            if exc_type is None:
                self._conn.commit()
            else:
                self._conn.rollback()
        finally:
            self._conn.close()
        return False


def _connect() -> _ClosingConnection:
    path = users_db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    return _ClosingConnection(conn)


def _hash_password(password: str, salt: str) -> str:
    return hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), bytes.fromhex(salt), 240_000
    ).hex()


def _new_salt() -> str:
    return secrets.token_hex(16)


_SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name  TEXT NOT NULL DEFAULT '',
    role          TEXT NOT NULL DEFAULT 'member',
    password_salt TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL DEFAULT '',
    face_name     TEXT NOT NULL DEFAULT '',
    created_at    REAL NOT NULL,
    last_login    REAL
);

CREATE TABLE IF NOT EXISTS roles (
    name        TEXT PRIMARY KEY,
    permissions TEXT NOT NULL DEFAULT '[]',
    builtin     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL,
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS resource_owners (
    resource_type TEXT NOT NULL,
    resource_id   TEXT NOT NULL,
    owner_id      TEXT NOT NULL,
    created_at    REAL NOT NULL,
    PRIMARY KEY (resource_type, resource_id)
);

CREATE TABLE IF NOT EXISTS resource_shares (
    id            TEXT PRIMARY KEY,
    resource_type TEXT NOT NULL,
    resource_id   TEXT NOT NULL,
    owner_id      TEXT NOT NULL,
    user_id       TEXT NOT NULL,
    permission    TEXT NOT NULL DEFAULT 'read',
    created_at    REAL NOT NULL,
    UNIQUE (resource_type, resource_id, user_id)
);
"""


def init_db() -> None:
    """Create the schema, seed roles, and create the first admin once."""
    global _INITIALISED
    with _LOCK:
        if _INITIALISED:
            return
        with _connect() as conn:
            conn.executescript(_SCHEMA)
            for role, perms in DEFAULT_ROLES.items():
                conn.execute(
                    "INSERT OR IGNORE INTO roles (name, permissions, builtin) VALUES (?, ?, 1)",
                    (role, json.dumps(perms)),
                )
            count = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
            if not count:
                now = time.time()
                conn.execute(
                    "INSERT INTO users (id, username, display_name, role, face_name, created_at)"
                    " VALUES (?, ?, ?, ?, ?, ?)",
                    (
                        str(uuid.uuid4()),
                        _DEFAULT_ADMIN["username"],
                        _DEFAULT_ADMIN["display_name"],
                        _DEFAULT_ADMIN["role"],
                        _DEFAULT_ADMIN["face_name"],
                        now,
                    ),
                )
        _INITIALISED = True


# ── Roles ──────────────────────────────────────────────────────────────


def list_roles() -> List[Dict[str, Any]]:
    init_db()
    with _connect() as conn:
        rows = conn.execute(
            "SELECT name, permissions, builtin FROM roles ORDER BY name"
        ).fetchall()
    return [
        {
            "name": row["name"],
            "permissions": json.loads(row["permissions"] or "[]"),
            "builtin": bool(row["builtin"]),
        }
        for row in rows
    ]


def role_permissions(role: str) -> List[str]:
    init_db()
    with _connect() as conn:
        row = conn.execute(
            "SELECT permissions FROM roles WHERE name = ?", (role,)
        ).fetchone()
    if row is None:
        return list(DEFAULT_ROLES.get(role, []))
    return [p for p in json.loads(row["permissions"] or "[]") if p in PERMISSION_LABELS]


def set_role_permissions(role: str, permissions: List[str]) -> Dict[str, Any]:
    init_db()
    clean = [p for p in permissions if p in PERMISSION_LABELS]
    with _connect() as conn:
        exists = conn.execute("SELECT 1 FROM roles WHERE name = ?", (role,)).fetchone()
        if not exists:
            conn.execute(
                "INSERT INTO roles (name, permissions, builtin) VALUES (?, ?, 0)",
                (role, json.dumps(clean)),
            )
        else:
            conn.execute(
                "UPDATE roles SET permissions = ? WHERE name = ?",
                (json.dumps(clean), role),
            )
    return {"name": role, "permissions": clean}


# ── Users ──────────────────────────────────────────────────────────────


def _public_user(row: sqlite3.Row) -> Dict[str, Any]:
    return {
        "id": row["id"],
        "username": row["username"],
        "display_name": row["display_name"] or row["username"],
        "role": row["role"],
        "permissions": role_permissions(row["role"]),
        "face_name": row["face_name"],
        "has_password": bool(row["password_hash"]),
        "created_at": row["created_at"],
        "last_login": row["last_login"],
    }


def list_users() -> List[Dict[str, Any]]:
    init_db()
    with _connect() as conn:
        rows = conn.execute("SELECT * FROM users ORDER BY username").fetchall()
    return [_public_user(row) for row in rows]


def get_user(user_id: str) -> Optional[Dict[str, Any]]:
    init_db()
    with _connect() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    return _public_user(row) if row else None


def find_user(username: str) -> Optional[Dict[str, Any]]:
    init_db()
    with _connect() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE username = ? COLLATE NOCASE", (username,)
        ).fetchone()
    return _public_user(row) if row else None


def find_user_by_face(name: str) -> Optional[Dict[str, Any]]:
    init_db()
    clean = (name or "").strip()
    if not clean:
        return None
    with _connect() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE face_name = ? COLLATE NOCASE"
            " OR username = ? COLLATE NOCASE ORDER BY created_at LIMIT 1",
            (clean, clean),
        ).fetchone()
    return _public_user(row) if row else None


def count_users() -> int:
    init_db()
    with _connect() as conn:
        return int(conn.execute("SELECT COUNT(*) FROM users").fetchone()[0])


def user_count() -> int:
    return count_users()


def create_user(
    *,
    username: str,
    display_name: str = "",
    role: str = "member",
    password: str = "",
    face_name: str = "",
) -> Dict[str, Any]:
    init_db()
    clean = (username or "").strip()
    if not clean:
        raise ValueError("A user name is required")
    if find_user(clean) is not None:
        raise ValueError("That user name already exists")
    uid = str(uuid.uuid4())
    salt = _new_salt()
    digest = _hash_password(password, salt) if password else ""
    with _connect() as conn:
        conn.execute(
            "INSERT INTO users (id, username, display_name, role, password_salt,"
            " password_hash, face_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                uid,
                clean,
                display_name.strip() or clean,
                role or "member",
                salt,
                digest,
                face_name.strip(),
                time.time(),
            ),
        )
    return get_user(uid) or {}


def update_user(user_id: str, changes: Dict[str, Any]) -> Dict[str, Any]:
    init_db()
    allowed = {"display_name", "role", "face_name", "username"}
    values = {k: v for k, v in changes.items() if k in allowed and v is not None}
    if "username" in values:
        new_name = str(values["username"]).strip()
        if not new_name:
            raise ValueError("A user name is required")
        other = find_user(new_name)
        if other and other["id"] != user_id:
            raise ValueError("That user name already exists")
        values["username"] = new_name
    if "role" in values and not any(r["name"] == values["role"] for r in list_roles()):
        raise ValueError("Unknown role")
    with _connect() as conn:
        if values:
            columns = ", ".join(f"{key} = ?" for key in values)
            conn.execute(
                f"UPDATE users SET {columns} WHERE id = ?", (*values.values(), user_id)
            )
        if changes.get("password"):
            salt = _new_salt()
            conn.execute(
                "UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?",
                (salt, _hash_password(str(changes["password"]), salt), user_id),
            )
    user = get_user(user_id)
    if user is None:
        raise ValueError("User not found")
    return user


def delete_user(user_id: str) -> bool:
    init_db()
    with _connect() as conn:
        deleted = conn.execute("DELETE FROM users WHERE id = ?", (user_id,)).rowcount
        conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
    return bool(deleted)


def verify_password(username: str, password: str) -> Optional[Dict[str, Any]]:
    init_db()
    with _connect() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE username = ? COLLATE NOCASE", (username,)
        ).fetchone()
    if row is None or not row["password_hash"] or not password:
        return None
    actual = _hash_password(password, row["password_salt"])
    if not secrets.compare_digest(actual, row["password_hash"]):
        return None
    return _public_user(row)


# ── Sessions ───────────────────────────────────────────────────────────

SESSION_TTL_SECONDS = 30 * 24 * 3600


def create_session(user_id: str) -> str:
    init_db()
    token = secrets.token_urlsafe(32)
    now = time.time()
    with _connect() as conn:
        conn.execute(
            "INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
            (token, user_id, now, now + SESSION_TTL_SECONDS),
        )
        conn.execute("UPDATE users SET last_login = ? WHERE id = ?", (now, user_id))
    return token


def session_user(token: str) -> Optional[Dict[str, Any]]:
    clean = (token or "").strip()
    if not clean:
        return None
    init_db()
    with _connect() as conn:
        row = conn.execute(
            "SELECT user_id, expires_at FROM sessions WHERE token = ?", (clean,)
        ).fetchone()
        if row is None:
            return None
        if row["expires_at"] < time.time():
            conn.execute("DELETE FROM sessions WHERE token = ?", (clean,))
            return None
    return get_user(row["user_id"])


def delete_session(token: str) -> None:
    if not token:
        return
    init_db()
    with _connect() as conn:
        conn.execute("DELETE FROM sessions WHERE token = ?", (token,))


# ── Sharing ────────────────────────────────────────────────────────────


def claim_resource(resource_type: str, resource_id: str, owner_id: str) -> None:
    """Record the owner of a resource once. Later claims do not steal it."""
    if not resource_type or not resource_id or not owner_id:
        return
    init_db()
    with _connect() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO resource_owners"
            " (resource_type, resource_id, owner_id, created_at) VALUES (?, ?, ?, ?)",
            (resource_type, resource_id, owner_id, time.time()),
        )


def resource_owner(resource_type: str, resource_id: str) -> Optional[str]:
    init_db()
    with _connect() as conn:
        row = conn.execute(
            "SELECT owner_id FROM resource_owners WHERE resource_type = ? AND resource_id = ?",
            (resource_type, resource_id),
        ).fetchone()
    return row["owner_id"] if row else None


def can_access(
    resource_type: str, resource_id: str, user: Optional[Dict[str, Any]]
) -> bool:
    """True when the user owns the resource or the owner shared it with them.

    An absent user (desktop shell, tests) keeps full local access.
    """
    if user is None or user.get("role") == "admin":
        return True
    owner = resource_owner(resource_type, resource_id)
    if owner is None or owner == user["id"]:
        return True
    init_db()
    with _connect() as conn:
        row = conn.execute(
            "SELECT 1 FROM resource_shares WHERE resource_type = ? AND resource_id = ?"
            " AND user_id = ?",
            (resource_type, resource_id, user["id"]),
        ).fetchone()
    return row is not None


def share_resource(
    resource_type: str,
    resource_id: str,
    owner_id: str,
    user_id: str,
    permission: str = "read",
) -> Dict[str, Any]:
    init_db()
    if user_id == owner_id:
        raise ValueError("The owner already has access")
    if get_user(user_id) is None:
        raise ValueError("User not found")
    claim_resource(resource_type, resource_id, owner_id)
    actual_owner = resource_owner(resource_type, resource_id) or owner_id
    with _connect() as conn:
        conn.execute(
            "INSERT INTO resource_shares (id, resource_type, resource_id, owner_id, user_id,"
            " permission, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
            " ON CONFLICT(resource_type, resource_id, user_id)"
            " DO UPDATE SET permission = excluded.permission",
            (
                str(uuid.uuid4()),
                resource_type,
                resource_id,
                actual_owner,
                user_id,
                permission,
                time.time(),
            ),
        )
    return {
        "resource_type": resource_type,
        "resource_id": resource_id,
        "owner_id": actual_owner,
        "user_id": user_id,
        "permission": permission,
    }


def unshare_resource(resource_type: str, resource_id: str, user_id: str) -> bool:
    init_db()
    with _connect() as conn:
        removed = conn.execute(
            "DELETE FROM resource_shares WHERE resource_type = ? AND resource_id = ?"
            " AND user_id = ?",
            (resource_type, resource_id, user_id),
        ).rowcount
    return bool(removed)


def list_shares(owner_id: Optional[str] = None) -> List[Dict[str, Any]]:
    init_db()
    query = "SELECT * FROM resource_shares"
    params: tuple[Any, ...] = ()
    if owner_id:
        query += " WHERE owner_id = ?"
        params = (owner_id,)
    with _connect() as conn:
        rows = conn.execute(query + " ORDER BY created_at DESC", params).fetchall()
    users = {u["id"]: u for u in list_users()}
    return [
        {
            "resource_type": row["resource_type"],
            "resource_id": row["resource_id"],
            "owner_id": row["owner_id"],
            "owner_name": users.get(row["owner_id"], {}).get("display_name", ""),
            "user_id": row["user_id"],
            "user_name": users.get(row["user_id"], {}).get("display_name", ""),
            "permission": row["permission"],
            "created_at": row["created_at"],
        }
        for row in rows
    ]


def shared_resource_ids(resource_type: str, user_id: str) -> List[str]:
    init_db()
    with _connect() as conn:
        rows = conn.execute(
            "SELECT resource_id FROM resource_shares WHERE resource_type = ? AND user_id = ?",
            (resource_type, user_id),
        ).fetchall()
    return [row["resource_id"] for row in rows]


def owned_resource_ids(resource_type: str, user_id: str) -> List[str]:
    init_db()
    with _connect() as conn:
        rows = conn.execute(
            "SELECT resource_id FROM resource_owners WHERE resource_type = ? AND owner_id = ?",
            (resource_type, user_id),
        ).fetchall()
    return [row["resource_id"] for row in rows]


__all__ = [
    "ALL_PERMISSIONS",
    "PERMISSION_LABELS",
    "DEFAULT_ROLES",
    "init_db",
    "count_users",
    "list_users",
    "get_user",
    "find_user",
    "find_user_by_face",
    "create_user",
    "update_user",
    "delete_user",
    "verify_password",
    "create_session",
    "session_user",
    "delete_session",
    "list_roles",
    "role_permissions",
    "set_role_permissions",
    "claim_resource",
    "resource_owner",
    "can_access",
    "share_resource",
    "unshare_resource",
    "list_shares",
    "shared_resource_ids",
    "owned_resource_ids",
]
