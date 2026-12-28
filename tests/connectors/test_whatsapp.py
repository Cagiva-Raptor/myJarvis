"""Tests for the WhatsApp connector (linked through WhatsApp Web)."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

from myjarvis.connectors.whatsapp import WhatsAppConnector
from myjarvis.core.registry import ConnectorRegistry


def _write_records(directory: Path, records: list[dict]) -> Path:
    """Write bridge message records to messages.jsonl and return the path."""
    path = directory / "messages.jsonl"
    with path.open("w", encoding="utf-8") as handle:
        for record in records:
            handle.write(json.dumps(record) + "\n")
    return path


def _record(
    message_id: str,
    jid: str,
    sender: str,
    text: str,
    timestamp: float,
    chat_name: str = "",
) -> dict:
    return {
        "message_id": message_id,
        "jid": jid,
        "sender": sender,
        "text": text,
        "timestamp": timestamp,
        "chat_name": chat_name,
    }


_ALICE_JID = "111@s.whatsapp.net"
_WORK_JID = "12345@g.us"
_JAN_2024 = datetime(2024, 1, 15, 10, 30, tzinfo=timezone.utc).timestamp()
_MAR_2024 = datetime(2024, 3, 20, 9, 0, tzinfo=timezone.utc).timestamp()
_JUN_2023 = datetime(2023, 6, 10, 15, 0, tzinfo=timezone.utc).timestamp()


def test_parse_single_chat(tmp_path: Path) -> None:
    """Messages of one chat become one Document with metadata."""
    _write_records(
        tmp_path,
        [
            _record("m1", _ALICE_JID, "Alice", "Hey, how are you?", _JAN_2024, "Alice"),
            _record("m2", _ALICE_JID, "me", "Good thanks!", _JAN_2024 + 60, "Alice"),
            _record(
                "m3", _ALICE_JID, "Alice", "Let's talk later.", _JAN_2024 + 120, "Alice"
            ),
        ],
    )

    conn = WhatsAppConnector(runtime_dir=str(tmp_path))
    docs = list(conn.sync())

    assert len(docs) == 1
    doc = docs[0]
    assert doc.source == "whatsapp"
    assert doc.doc_type == "message"
    assert doc.title == "Alice"
    assert doc.doc_id.startswith("whatsapp:")
    assert doc.participants == ["Alice"]
    assert doc.metadata["chat_jid"] == _ALICE_JID
    assert doc.metadata["message_count"] == 3
    assert "Hey, how are you?" in doc.content


def test_multiple_chats(tmp_path: Path) -> None:
    """Records of several chats yield one Document per chat."""
    _write_records(
        tmp_path,
        [
            _record("m1", _ALICE_JID, "Alice", "Hi", _JAN_2024, "Alice"),
            _record(
                "m2", _WORK_JID, "Carol", "Morning everyone!", _MAR_2024, "Work Group"
            ),
            _record(
                "m3",
                _WORK_JID,
                "Dave",
                "Ready for standup?",
                _MAR_2024 + 60,
                "Work Group",
            ),
        ],
    )

    conn = WhatsAppConnector(runtime_dir=str(tmp_path))
    docs = list(conn.sync())

    assert len(docs) == 2
    titles = {d.title for d in docs}
    assert titles == {"Alice", "Work Group"}
    work_doc = next(d for d in docs if d.title == "Work Group")
    assert set(work_doc.participants) == {"Carol", "Dave"}


def test_since_filtering_skips_old_chats(tmp_path: Path) -> None:
    """Chats whose latest message is before `since` are skipped."""
    _write_records(
        tmp_path,
        [
            _record("m1", _ALICE_JID, "Alice", "Hi", _JAN_2024, "Alice"),
            _record("m2", _WORK_JID, "Carol", "Old message", _JUN_2023, "Old Chat"),
        ],
    )
    cutoff = datetime(2024, 2, 1, tzinfo=timezone.utc)

    conn = WhatsAppConnector(runtime_dir=str(tmp_path))
    docs = list(conn.sync(since=cutoff))

    assert docs == []


def test_since_filtering_includes_recent_chats(tmp_path: Path) -> None:
    """Chats with messages on or after `since` are included."""
    _write_records(
        tmp_path,
        [
            _record("m1", _WORK_JID, "Carol", "Morning!", _MAR_2024, "Work Group"),
            _record("m2", _ALICE_JID, "Alice", "Old message", _JUN_2023, "Old Chat"),
        ],
    )
    cutoff = datetime(2024, 1, 1, tzinfo=timezone.utc)

    conn = WhatsAppConnector(runtime_dir=str(tmp_path))
    docs = list(conn.sync(since=cutoff))

    assert len(docs) == 1
    assert docs[0].title == "Work Group"


def test_is_connected_without_credentials(tmp_path: Path) -> None:
    """A fresh runtime directory is not linked."""
    conn = WhatsAppConnector(runtime_dir=str(tmp_path / "missing"))
    assert not conn.is_connected()


def test_is_connected_with_credentials(tmp_path: Path) -> None:
    """Stored WhatsApp Web credentials count as linked."""
    auth = tmp_path / "auth"
    auth.mkdir()
    (auth / "creds.json").write_text("{}", encoding="utf-8")

    conn = WhatsAppConnector(runtime_dir=str(tmp_path))
    assert conn.is_connected()


def test_sync_without_messages_yields_nothing(tmp_path: Path) -> None:
    """sync() yields nothing when the bridge has not logged messages."""
    conn = WhatsAppConnector(runtime_dir=str(tmp_path))
    assert list(conn.sync()) == []


def test_sync_status_after_sync(tmp_path: Path) -> None:
    """sync_status() reports items synced and total correctly."""
    _write_records(
        tmp_path,
        [
            _record("m1", _ALICE_JID, "Alice", "Hi", _JAN_2024, "Alice"),
            _record("m2", _WORK_JID, "Carol", "Morning!", _MAR_2024, "Work Group"),
        ],
    )

    conn = WhatsAppConnector(runtime_dir=str(tmp_path))
    docs = list(conn.sync())

    status = conn.sync_status()
    assert status.items_total == 2
    assert status.items_synced == len(docs)
    assert status.last_sync is not None


def test_registry_registration() -> None:
    """WhatsAppConnector is registered under 'whatsapp' in ConnectorRegistry."""
    ConnectorRegistry.register_value("whatsapp", WhatsAppConnector)
    assert ConnectorRegistry.contains("whatsapp")
    cls = ConnectorRegistry.get("whatsapp")
    assert cls.connector_id == "whatsapp"
    assert cls.display_name == "WhatsApp"
    assert cls.auth_type == "qr"
