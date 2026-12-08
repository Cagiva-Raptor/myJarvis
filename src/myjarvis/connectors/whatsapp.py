"""WhatsApp connector — linked through WhatsApp Web (QR code scan).

Pairing works exactly like WhatsApp Web: the connector starts the bundled
Baileys bridge, the UI shows the QR code it receives, and the phone links the
device by scanning it (*WhatsApp → Linked devices → Link a device*).

Once linked, the bridge appends every message it receives (plus the history
batch WhatsApp sends after pairing) to ``messages.jsonl``.  :meth:`sync`
groups those records per chat and yields one document per chat for the
knowledge store.
"""

from __future__ import annotations

import hashlib
import json
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional

from myjarvis.connectors._stubs import BaseConnector, Document, SyncStatus
from myjarvis.core.registry import ConnectorRegistry
from myjarvis.tools._stubs import ToolSpec
from myjarvis.whatsapp_web import (
    STATE_CONNECTED,
    WhatsAppWebSession,
    get_session,
    qr_svg_data_url,
)

logger = logging.getLogger(__name__)

# Cap per chat so a long-running archive stays inside one reasonable document.
_MAX_MESSAGES_PER_CHAT = 1000


def _chat_title(jid: str, chat_name: str) -> str:
    """Human-readable chat name for a WhatsApp JID."""
    if chat_name:
        return chat_name
    if jid.endswith("@g.us"):
        return f"WhatsApp group {jid.split('@', 1)[0]}"
    if jid.endswith("@broadcast"):
        return f"WhatsApp broadcast {jid.split('@', 1)[0]}"
    user = jid.split("@", 1)[0].split(":", 1)[0]
    return f"+{user}" if user.isdigit() else (user or jid)


@ConnectorRegistry.register("whatsapp")
class WhatsAppConnector(BaseConnector):
    """WhatsApp chats, linked with a QR code through WhatsApp Web.

    Parameters
    ----------
    runtime_dir:
        Optional override for the session directory (auth state and the
        message log).  Defaults to ``<config dir>/whatsapp_web``.
    """

    connector_id = "whatsapp"
    display_name = "WhatsApp"
    auth_type = "qr"

    def __init__(self, runtime_dir: str = "") -> None:
        self._session: WhatsAppWebSession = (
            WhatsAppWebSession(runtime_dir) if runtime_dir else get_session()
        )
        self._items_synced = 0
        self._items_total = 0
        self._last_sync: Optional[datetime] = None
        self._error: Optional[str] = None

    # ------------------------------------------------------------------
    # Linking (QR flow)
    # ------------------------------------------------------------------

    def start_link(self) -> str:
        """Start the WhatsApp Web session; the QR code arrives asynchronously."""
        self._session.start()
        return self.link_state().get("status", "")

    def link_state(self) -> Dict[str, Any]:
        """Return ``{status, qr, phone, error}`` for the linking UI."""
        state = self._session.state()
        return {
            "status": state.get("status", ""),
            "qr": qr_svg_data_url(str(state.get("qr") or "")),
            "phone": state.get("phone", ""),
            "error": state.get("error", ""),
        }

    # ------------------------------------------------------------------
    # BaseConnector interface
    # ------------------------------------------------------------------

    def is_connected(self) -> bool:
        """True when the device is linked (live session or stored credentials)."""
        status = self._session.state().get("status", "")
        return status == STATE_CONNECTED or self._session.is_paired()

    def disconnect(self) -> None:
        """Unlink the device and remove the stored WhatsApp Web credentials."""
        self._session.logout()

    def sync(
        self,
        *,
        since: Optional[datetime] = None,
        cursor: Optional[str] = None,  # noqa: ARG002
    ) -> Iterator[Document]:
        """Yield one document per WhatsApp chat from the bridge message log."""
        # Keep the linked device listening while it is paired, so new messages
        # are appended to the log this sync reads from.
        if self._session.is_paired():
            self._session.start()

        records = self._read_records()
        self._items_total = len(records)

        since_utc: Optional[datetime] = None
        if since is not None:
            since_utc = since if since.tzinfo else since.replace(tzinfo=timezone.utc)

        chats: Dict[str, Dict[str, Any]] = {}
        seen_ids: set[str] = set()
        for record in records:
            message_id = str(record.get("message_id") or "")
            if message_id:
                if message_id in seen_ids:
                    continue
                seen_ids.add(message_id)
            jid = str(record.get("jid") or "")
            text = str(record.get("text") or "").strip()
            if not jid or not text:
                continue
            chat = chats.setdefault(
                jid,
                {
                    "chat_name": str(record.get("chat_name") or ""),
                    "messages": {},
                },
            )
            if record.get("chat_name") and not chat["chat_name"]:
                chat["chat_name"] = str(record["chat_name"])
            timestamp = float(record.get("timestamp") or 0)
            chat["messages"][timestamp] = record

        synced = 0
        for jid, chat in chats.items():
            messages = [chat["messages"][ts] for ts in sorted(chat["messages"])]
            if not messages:
                continue
            if _MAX_MESSAGES_PER_CHAT and len(messages) > _MAX_MESSAGES_PER_CHAT:
                messages = messages[-_MAX_MESSAGES_PER_CHAT:]

            parsed = [
                (self._as_datetime(float(m.get("timestamp") or 0)), m)
                for m in messages
            ]
            if since_utc is not None and parsed[-1][0] < since_utc:
                continue

            title = _chat_title(jid, chat["chat_name"])
            lines: List[str] = []
            participants: set[str] = set()
            for when, message in parsed:
                sender = str(message.get("sender") or "")
                if sender and sender != "me":
                    participants.add(sender)
                lines.append(f"[{when.strftime('%Y-%m-%d %H:%M')}] {sender}: {message.get('text')}")

            digest = hashlib.sha1(jid.encode(), usedforsecurity=False).hexdigest()[:16]
            synced += 1
            yield Document(
                doc_id=f"whatsapp:{digest}",
                source="whatsapp",
                doc_type="message",
                content="\n".join(lines),
                title=title,
                participants=sorted(participants),
                timestamp=parsed[0][0],
                metadata={
                    "chat_jid": jid,
                    "chat_name": title,
                    "message_count": len(lines),
                    "last_message": parsed[-1][0].isoformat(),
                },
            )

        self._items_synced = synced
        self._last_sync = datetime.now(tz=timezone.utc)

    def sync_status(self) -> SyncStatus:
        """Return sync progress from the most recent :meth:`sync` call."""
        return SyncStatus(
            state="idle",
            items_synced=self._items_synced,
            items_total=self._items_total,
            last_sync=self._last_sync,
            error=self._error,
        )

    def public_config(self) -> Dict[str, Any]:
        """Non-secret details the UI shows next to the connector name."""
        phone = self._session.state().get("phone", "")
        return {"phone": phone} if phone else {}

    # ------------------------------------------------------------------
    # MCP tools
    # ------------------------------------------------------------------

    def mcp_tools(self) -> List[ToolSpec]:
        """Expose WhatsApp message search over the linked message log."""
        return [
            ToolSpec(
                name="whatsapp_search_messages",
                description=(
                    "Search WhatsApp messages by keyword or sender name. "
                    "Returns matching messages with sender and timestamp."
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "query": {
                            "type": "string",
                            "description": "Search query string",
                        },
                        "max_results": {
                            "type": "integer",
                            "description": "Maximum number of messages to return",
                            "default": 20,
                        },
                    },
                    "required": ["query"],
                },
                category="knowledge",
            ),
            ToolSpec(
                name="whatsapp_get_chat",
                description=(
                    "Retrieve the full message history for a specific WhatsApp "
                    "chat by contact name, phone number or group name."
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "chat_name": {
                            "type": "string",
                            "description": (
                                "Name of the chat, contact phone number or group name"
                            ),
                        },
                        "max_results": {
                            "type": "integer",
                            "description": "Maximum number of messages to return",
                            "default": 50,
                        },
                    },
                    "required": ["chat_name"],
                },
                category="knowledge",
            ),
        ]

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _read_records(self) -> List[Dict[str, Any]]:
        """Read the bridge's JSONL message log, tolerating partial lines."""
        path: Path = self._session.messages_file
        if not path.exists():
            return []
        records: List[Dict[str, Any]] = []
        try:
            with path.open("r", encoding="utf-8", errors="replace") as handle:
                for line in handle:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        record = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(record, dict):
                        records.append(record)
        except OSError:
            logger.warning("Could not read WhatsApp message log at %s", path)
            self._error = f"Could not read {path}"
            return []
        return records

    @staticmethod
    def _as_datetime(timestamp: float) -> datetime:
        if timestamp > 1e11:  # milliseconds
            timestamp = timestamp / 1000.0
        try:
            return datetime.fromtimestamp(timestamp, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return datetime.now(tz=timezone.utc)


__all__ = ["WhatsAppConnector"]
