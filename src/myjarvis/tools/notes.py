"""Encrypted notes (JARVIS_Desktop_AI-inspired).

Notes are stored in a Fernet-encrypted file next to the vault key.  The
key lives at ``~/.myjarvis/.notes_key`` and the ciphertext at
``~/.myjarvis/notes.enc``.  Anyone with both files can read the notes, so
the key and the data file should be backed up together.

Tools:
* ``note_add`` — add a note.
* ``note_list`` — list notes (decrypted).
* ``note_delete`` — delete a note by id.
"""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone
from typing import Any

from cryptography.fernet import Fernet

from myjarvis.core.config import DEFAULT_CONFIG_DIR
from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec

_KEY_FILE = DEFAULT_CONFIG_DIR / ".notes_key"
_NOTES_FILE = DEFAULT_CONFIG_DIR / "notes.enc"


def _get_or_create_key() -> bytes:
    DEFAULT_CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    if _KEY_FILE.exists():
        return _KEY_FILE.read_bytes().strip()
    key = Fernet.generate_key()
    _KEY_FILE.write_bytes(key)
    try:
        _KEY_FILE.chmod(0o600)
    except OSError:
        pass
    return key


def _load_notes() -> list[dict[str, Any]]:
    if not _NOTES_FILE.exists():
        return []
    try:
        f = Fernet(_get_or_create_key())
        decrypted = f.decrypt(_NOTES_FILE.read_bytes())
        data = json.loads(decrypted.decode())
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _save_notes(notes: list[dict[str, Any]]) -> None:
    DEFAULT_CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    f = Fernet(_get_or_create_key())
    plaintext = json.dumps(notes, ensure_ascii=False).encode()
    _NOTES_FILE.write_bytes(f.encrypt(plaintext))
    try:
        _NOTES_FILE.chmod(0o600)
    except OSError:
        pass


@ToolRegistry.register("note_add")
class NoteAddTool(BaseTool):
    tool_id = "note_add"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="note_add",
            description=(
                "Add an encrypted note. The note is stored locally and "
                "encrypted at rest."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "text": {"type": "string", "description": "The note text."},
                    "title": {"type": "string", "description": "Optional short title."},
                },
                "required": ["text"],
                "additionalProperties": False,
            },
            category="notes",
        )

    def execute(self, **params: Any) -> ToolResult:
        text = str(params.get("text") or "").strip()
        if not text:
            return ToolResult(
                tool_name="note_add", content="Note text is required.", success=False
            )
        title = str(params.get("title") or "").strip()
        notes = _load_notes()
        note = {
            "id": uuid.uuid4().hex[:8],
            "title": title,
            "text": text,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        notes.append(note)
        _save_notes(notes)
        return ToolResult(
            tool_name="note_add",
            content=f"Saved note '{note['id']}'.",
            success=True,
            metadata={"id": note["id"]},
        )


@ToolRegistry.register("note_list")
class NoteListTool(BaseTool):
    tool_id = "note_list"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="note_list",
            description="List encrypted notes (decrypted).",
            parameters={
                "type": "object",
                "properties": {},
                "additionalProperties": False,
            },
            category="notes",
        )

    def execute(self, **params: Any) -> ToolResult:
        notes = _load_notes()
        if not notes:
            return ToolResult(tool_name="note_list", content="No notes.", success=True)
        lines = [
            f"[{n['id']}] {n.get('title', '').strip() or '(untitled)'}: {n['text']}"
            for n in notes
        ]
        return ToolResult(tool_name="note_list", content="\n".join(lines), success=True)


@ToolRegistry.register("note_delete")
class NoteDeleteTool(BaseTool):
    tool_id = "note_delete"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="note_delete",
            description="Delete an encrypted note by id.",
            parameters={
                "type": "object",
                "properties": {"id": {"type": "string", "description": "Note id."}},
                "required": ["id"],
                "additionalProperties": False,
            },
            category="notes",
        )

    def execute(self, **params: Any) -> ToolResult:
        nid = str(params.get("id") or "").strip()
        notes = _load_notes()
        before = len(notes)
        notes = [n for n in notes if n.get("id") != nid]
        if len(notes) == before:
            return ToolResult(
                tool_name="note_delete",
                content=f"Note '{nid}' not found.",
                success=False,
            )
        _save_notes(notes)
        return ToolResult(
            tool_name="note_delete", content=f"Deleted note '{nid}'.", success=True
        )


__all__ = ["NoteAddTool", "NoteListTool", "NoteDeleteTool"]
