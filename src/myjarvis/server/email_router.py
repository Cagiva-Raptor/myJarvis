"""Read-only mail lookup for the Context Field.

The Context Field maps the email addresses that were mentioned in a
conversation. When one of those addresses is opened, the panel shows the
matching messages from the local knowledge index (Gmail / IMAP connectors) so
they can be read -- and read aloud -- without leaving the chat.

Nothing here writes to the index; it only reads the newest matching e-mail
documents. Documents are chunked at ingest time, so a message is rebuilt by
joining its chunks in order.

The action endpoint marks a message read or moves it to Trash in the mailbox
itself, through the IMAP account that indexed it. A trashed message is also
retired from the local index, because the panel reads the index rather than the
mailbox: without that step the message would keep showing up in the Context
Field long after it left the inbox.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import time
from typing import Any, Dict, List, Literal, Optional

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

logger = logging.getLogger(__name__)

# In-memory throttle so reconcile (which scans the whole index) is not run on
# every single sync of a large mailbox. Manual/startup callers can bypass via
# ``force=True``.
_RECONCILE_MIN_INTERVAL_SECONDS = 300.0
_last_reconcile_at: dict[str, float] = {}

router = APIRouter(prefix="/v1/emails", tags=["emails"])


@router.post("/reconcile/{connector_id}")
def reconcile_endpoint(connector_id: str, force: bool = True) -> Dict[str, Any]:
    """Manually trigger a mail-index reconcile for one account."""
    return reconcile_mail_account(connector_id, force=force)

# The panel shows an excerpt for reading and speaking; a mail body is normally
# a handful of chunks, so this only guards against pathological documents.
_MAX_BODY_CHARS = 6000
_MAX_MESSAGES = 10


def _document_ids(conn: sqlite3.Connection, address: str, limit: int) -> List[str]:
    """Return the ids of the newest mail documents involving *address*.

    Sender, participants and subject are checked first: that is what the
    Context Field knows about. Only when nothing matches is the body scanned,
    because an address can also be a recipient mentioned in the text.
    """
    like = f"%{address}%"

    rows = conn.execute(
        """
        SELECT doc_id, MAX(timestamp) AS last_seen
        FROM knowledge_chunks
        WHERE doc_type = 'email'
          AND deleted_at IS NULL
          AND (author LIKE ? OR participants_raw LIKE ? OR title LIKE ?)
        GROUP BY doc_id
        ORDER BY last_seen DESC
        LIMIT ?
        """,
        (like, like, like, limit),
    ).fetchall()
    doc_ids = [row["doc_id"] for row in rows]
    if doc_ids:
        return doc_ids

    rows = conn.execute(
        """
        SELECT doc_id, MAX(timestamp) AS last_seen
        FROM knowledge_chunks
        WHERE doc_type = 'email'
          AND deleted_at IS NULL
          AND content LIKE ?
        GROUP BY doc_id
        ORDER BY last_seen DESC
        LIMIT ?
        """,
        (like, limit),
    ).fetchall()
    return [row["doc_id"] for row in rows]


# Chunks are written with a small overlap so retrieval keeps sentences whole;
# rebuilding a message therefore has to drop the repeated tail. The overlap is
# matched on words, not characters: the chunker splits windows at slightly
# different places, so the same text comes back with different whitespace.
_MAX_OVERLAP_WORDS = 500


def _append_words(body: List[str], chunk_words: List[str]) -> List[str]:
    """Append *chunk_words* to *body*, dropping any repeated overlap."""
    if not body:
        return list(chunk_words)
    limit = min(len(body), len(chunk_words), _MAX_OVERLAP_WORDS)
    for size in range(limit, 0, -1):
        if body[-size:] == chunk_words[:size]:
            return body + chunk_words[size:]
    return body + chunk_words


def _actionable_sources() -> set[str]:
    """Accounts whose connector can mark read and move mail to Trash.

    The one.com / Gmail IMAP accounts are registered dynamically from their
    credentials files at startup, so the registry is refreshed before asking
    which of them support write actions.
    """
    try:
        import myjarvis.connectors  # noqa: F401
        from myjarvis.core.registry import ConnectorRegistry
        from myjarvis.server.connectors_router import _ensure_connectors_registered

        _ensure_connectors_registered()
        return {
            connector_id
            for connector_id in ConnectorRegistry.keys()
            if hasattr(ConnectorRegistry.get(connector_id), "mark_read")
            and hasattr(ConnectorRegistry.get(connector_id), "trash")
        }
    except Exception:  # pragma: no cover - write actions are optional
        logger.debug("Could not resolve actionable mail accounts", exc_info=True)
        return set()


def _metadata(metadata: str) -> Dict[str, Any]:
    if not metadata:
        return {}
    try:
        parsed = json.loads(metadata)
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _imap_uid(metadata: str) -> str:
    """The IMAP UID stored on a chunk, or an empty string."""
    return str(_metadata(metadata).get("imap_uid") or "")


def _message_id(metadata: str) -> str:
    """The RFC Message-ID stored on a chunk, or an empty string."""
    return str(_metadata(metadata).get("message_id") or "")


def _retire_mail(conn: sqlite3.Connection, doc_id: str, message_id: str) -> int:
    """Hide a mail and its copies in other accounts from the index.

    The same message can be indexed once per mailbox that received it
    (``gmail:<id>`` and ``imap_2:<id>``), so only retiring *doc_id* would leave
    an identical card behind. All mail doc ids are ``<source>:<message_id>``,
    which keeps this to indexed lookups.
    """
    doc_ids = {doc_id}
    if message_id:
        sources = [
            row[0]
            for row in conn.execute(
                """
                SELECT DISTINCT source
                FROM knowledge_chunks
                WHERE doc_type = 'email'
                  AND deleted_at IS NULL
                """
            )
        ]
        doc_ids.update(f"{source}:{message_id}" for source in sources if source)

    placeholders = ", ".join("?" for _ in doc_ids)
    cur = conn.execute(
        f"""
        UPDATE knowledge_chunks
        SET deleted_at = ?
        WHERE deleted_at IS NULL
          AND doc_id IN ({placeholders})
        """,
        [time.time(), *sorted(doc_ids)],
    )
    conn.commit()
    return cur.rowcount


def _messages(
    conn: sqlite3.Connection,
    doc_ids: List[str],
    actionable_sources: Optional[set[str]] = None,
    limit: int = _MAX_MESSAGES,
) -> List[Dict[str, Any]]:
    """Rebuild each message from its chunks, in the order of *doc_ids*."""
    if not doc_ids:
        return []

    placeholders = ", ".join("?" for _ in doc_ids)
    rows = conn.execute(
        f"""
        SELECT doc_id, content, title, author, timestamp, url, source, metadata
        FROM knowledge_chunks
        WHERE doc_id IN ({placeholders})
          AND deleted_at IS NULL
        ORDER BY doc_id, chunk_index
        """,
        doc_ids,
    ).fetchall()

    actionable = actionable_sources or set()
    grouped: Dict[str, Dict[str, Any]] = {}
    for row in rows:
        entry = grouped.setdefault(
            row["doc_id"],
            {
                "words": [],
                "subject": "",
                "sender": "",
                "date": "",
                "url": "",
                "source": "",
                "uid": "",
                "message_id": "",
            },
        )
        if not entry["uid"]:
            entry["uid"] = _imap_uid(row["metadata"] or "")
            entry["message_id"] = _message_id(row["metadata"] or "")
        content = (row["content"] or "").strip()
        if content:
            entry["words"] = _append_words(entry["words"], content.split())
        for source_key, target_key in (
            ("title", "subject"),
            ("author", "sender"),
            ("timestamp", "date"),
            ("url", "url"),
            ("source", "source"),
        ):
            if not entry[target_key] and row[source_key]:
                entry[target_key] = row[source_key]

    messages: List[Dict[str, Any]] = []
    for doc_id in doc_ids:
        entry = grouped.get(doc_id)
        if entry is None:
            continue
        body = " ".join(entry["words"])[:_MAX_BODY_CHARS].strip()
        if not body and not entry["subject"]:
            continue
        messages.append(
            {
                "doc_id": doc_id,
                "subject": entry["subject"],
                "from": entry["sender"],
                "date": entry["date"],
                "body": body,
                "url": entry["url"],
                "source": entry["source"],
                # Only an IMAP account with a stored UID can be acted on from
                # the panel; OAuth-Gmail rows and re-indexed mail cannot.
                "actionable": bool(entry["uid"]) and entry["source"] in actionable,
                "message_id": entry["message_id"],
            }
        )
    return _dedupe_messages(messages, limit)


def _dedupe_messages(
    messages: List[Dict[str, Any]], limit: int
) -> List[Dict[str, Any]]:
    """Collapse the same mail indexed by several accounts into one card.

    A copy that can be acted on wins, so the panel offers Read/Trash even when
    another account's copy happens to come first.
    """
    unique: List[Dict[str, Any]] = []
    seen: Dict[str, int] = {}
    for message in messages:
        key = message.get("message_id") or f"{message['subject']}|{message['date']}"
        position = seen.get(key)
        if position is None:
            seen[key] = len(unique)
            unique.append(message)
        elif message["actionable"] and not unique[position]["actionable"]:
            unique[position] = message

    trimmed = unique[:limit]
    for message in trimmed:
        message.pop("message_id", None)
    return trimmed


@router.get("")
def emails_for_address(
    address: str = Query(..., min_length=3, max_length=320),
    limit: int = Query(3, ge=1, le=_MAX_MESSAGES),
) -> Dict[str, Any]:
    """Return the newest archived mail that involves *address*."""
    needle = address.strip()
    if not needle:
        raise HTTPException(status_code=400, detail="An email address is required")

    try:
        from myjarvis.connectors.store import KnowledgeStore

        with KnowledgeStore() as store:
            # Ask for more candidates than the panel shows: the same message can
            # be indexed once per account, and those copies are collapsed.
            doc_ids = _document_ids(store._conn, needle, max(limit * 4, limit))
            messages = _messages(
                store._conn, doc_ids, _actionable_sources(), limit
            )
    except sqlite3.OperationalError as exc:
        # A knowledge index that was never created has no mail to show; that is
        # an empty result, not a broken request.
        logger.warning("Mail lookup unavailable: %s", exc)
        messages = []
    except Exception as exc:  # pragma: no cover - surfaced to the panel
        logger.exception("Mail lookup failed for %s", needle)
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    return {"address": needle, "messages": messages}


class MailActionRequest(BaseModel):
    doc_id: str = Field(..., min_length=1, max_length=512)
    action: Literal["read", "trash"]


@router.post("/action")
def mail_action(payload: MailActionRequest) -> Dict[str, Any]:
    """Mark a mail read, or move it to Trash, on the account that indexed it."""
    doc_id = payload.doc_id.strip()
    if not doc_id:
        raise HTTPException(status_code=400, detail="A mail id is required")

    try:
        from myjarvis.connectors.store import KnowledgeStore

        with KnowledgeStore() as store:
            row = store._conn.execute(
                """
                SELECT source, metadata
                FROM knowledge_chunks
                WHERE doc_id = ?
                  AND deleted_at IS NULL
                ORDER BY chunk_index
                LIMIT 1
                """,
                (doc_id,),
            ).fetchone()
    except sqlite3.OperationalError as exc:
        logger.warning("Mail action unavailable: %s", exc)
        raise HTTPException(status_code=404, detail="Mail index unavailable") from exc
    except Exception as exc:  # pragma: no cover - surfaced to the panel
        logger.exception("Mail lookup failed for %s", doc_id)
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    if row is None:
        raise HTTPException(status_code=404, detail="This mail is no longer indexed")

    source = str(row["source"] or "")
    uid = _imap_uid(row["metadata"] or "")
    message_id = _message_id(row["metadata"] or "")
    if not uid:
        raise HTTPException(
            status_code=409,
            detail="This mail has no IMAP identifier, so it cannot be changed here",
        )
    if source not in _actionable_sources():
        raise HTTPException(
            status_code=409,
            detail=f"Account '{source}' cannot change mail from Jarvis",
        )

    try:
        import myjarvis.connectors  # noqa: F401
        from myjarvis.core.registry import ConnectorRegistry

        connector = ConnectorRegistry.get(source)()
        if not connector.is_connected():
            raise HTTPException(
                status_code=409,
                detail=f"Account '{source}' is not connected",
            )
        if payload.action == "read":
            ok = connector.mark_read(uid)
            done, failed = "Marked as read", "Could not mark this mail as read"
        else:
            ok = connector.trash(uid)
            done, failed = "Moved to Trash", "Could not move this mail to Trash"
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Mail action %s failed for %s", payload.action, doc_id)
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    if not ok:
        raise HTTPException(status_code=502, detail=failed)

    # The mail left the mailbox, so retire its indexed copy as well. A failure
    # here must not report the (already successful) mailbox change as failed;
    # the stale row is only cosmetic.
    if payload.action == "trash":
        try:
            from myjarvis.connectors.store import KnowledgeStore

            with KnowledgeStore() as store:
                _retire_mail(store._conn, doc_id, message_id)
        except Exception:
            logger.warning(
                "Moved mail %s to Trash but could not retire it from the index",
                doc_id,
                exc_info=True,
            )

    return {
        "ok": True,
        "doc_id": doc_id,
        "action": payload.action,
        "message": done,
    }


def reconcile_mail_account(connector_id: str, force: bool = False) -> Dict[str, Any]:
    """Retire indexed mails for *connector_id* that left its INBOX.

    A sync only ever *adds* mail to the index, so a message moved to Trash
    (or any other folder) outside of Jarvis keeps showing up in the Context
    Field forever. This walks the account's current INBOX and retires every
    indexed mail whose IMAP UID is no longer there.

    Only the copy owned by this account is retired: a message that still lives
    in another connected mailbox (or another account's copy of the same
    message) keeps its other index rows, so it stays visible until no copy
    remains. UIDs are only meaningful together with their UIDVALIDITY, so
    rows whose stored generation does not match the live mailbox are skipped
    rather than risk retiring the wrong message.
    """
    try:
        from myjarvis.core.registry import ConnectorRegistry
        from myjarvis.server.connectors_router import _ensure_connectors_registered

        _ensure_connectors_registered()
        if not ConnectorRegistry.contains(connector_id):
            return {"ok": False, "connector_id": connector_id, "error": "unknown connector"}

        instance = ConnectorRegistry.get(connector_id)()
        if not (hasattr(instance, "mark_read") and hasattr(instance, "trash")):
            return {"ok": False, "connector_id": connector_id, "error": "not a mail account"}
        if not instance.is_connected():
            return {"ok": False, "connector_id": connector_id, "error": "not connected"}

        import time as _time

        now = _time.time()
        if not force and connector_id in _last_reconcile_at:
            if now - _last_reconcile_at[connector_id] < _RECONCILE_MIN_INTERVAL_SECONDS:
                return {
                    "ok": True,
                    "connector_id": connector_id,
                    "skipped": True,
                    "reason": "throttled",
                }

        from myjarvis.connectors.gmail_imap import _UIDVALIDITY_ATTRIBUTE
        from myjarvis.connectors.store import KnowledgeStore
        from myjarvis.server.connectors_router import _knowledge_sources

        sources = _knowledge_sources(connector_id, instance)

        imap = instance._open_imap()
        try:
            uidvalidity = str(getattr(imap, _UIDVALIDITY_ATTRIBUTE, ""))
            status, data = imap.uid("SEARCH", None, "ALL")
            if status != "OK":
                return {
                    "ok": False,
                    "connector_id": connector_id,
                    "error": f"IMAP SEARCH failed: {status}",
                }
            current_uids = set()
            if data and data[0]:
                current_uids = {
                    uid.decode("ascii", "replace") for uid in data[0].split()
                }

            with KnowledgeStore() as store:
                placeholders = ", ".join("?" for _ in sources)
                rows = store._conn.execute(
                    f"""
                    SELECT doc_id, metadata
                    FROM knowledge_chunks
                    WHERE doc_type = 'email'
                      AND deleted_at IS NULL
                      AND source IN ({placeholders})
                    GROUP BY doc_id
                    """,
                    sources,
                ).fetchall()

                # Per-account gating: gmail source is shared between the
                # Gmail IMAP accounts, so only rows tagged for this account
                # (or legacy rows without an account tag) belong to it.
                account_rows = []
                for row in rows:
                    meta = _metadata(row["metadata"] or "")
                    row_account = meta.get("account")
                    if row_account is not None and row_account != connector_id:
                        # Skip rows that belong to another mail account even
                        # when they share the same source/UIDVALIDITY.
                        continue
                    account_rows.append(row)

                has_new_generation = any(
                    str(_metadata(row["metadata"] or "").get("imap_uidvalidity") or "")
                    == uidvalidity
                    for row in account_rows
                )

                stale: List[str] = []
                for row in account_rows:
                    meta = _metadata(row["metadata"] or "")
                    uid = str(meta.get("imap_uid") or "")
                    stored_uv = str(meta.get("imap_uidvalidity") or "")
                    if not uid or not stored_uv:
                        continue
                    if stored_uv == uidvalidity:
                        if uid not in current_uids:
                            stale.append(row["doc_id"])
                    elif has_new_generation:
                        # Orphaned copy from a previous mailbox generation
                        # (UIDVALIDITY bump) for this same account.
                        stale.append(row["doc_id"])

                rows = account_rows

                retired = 0
                for doc_id in stale:
                    try:
                        _retire_mail(store._conn, doc_id, "")
                        retired += 1
                    except Exception:
                        logger.warning(
                            "Could not retire stale mail %s", doc_id, exc_info=True
                        )

            import time as _t

            _last_reconcile_at[connector_id] = _t.time()

            logger.info(
                "Reconciled %s: checked %d, retired %d",
                connector_id,
                len(rows),
                retired,
            )
            return {
                "ok": True,
                "connector_id": connector_id,
                "checked": len(rows),
                "retired": retired,
            }
        finally:
            instance._close_imap(imap)
    except Exception as exc:  # pragma: no cover - surfaced to caller
        logger.warning("Mail reconcile failed for %s: %s", connector_id, exc)
        return {"ok": False, "connector_id": connector_id, "error": str(exc)}


def reconcile_all_mail_accounts() -> None:
    """Run :func:`reconcile_mail_account` for every connected mail account."""
    try:
        from myjarvis.core.registry import ConnectorRegistry
        from myjarvis.server.connectors_router import _ensure_connectors_registered

        _ensure_connectors_registered()
        for connector_id in list(ConnectorRegistry.keys()):
            try:
                instance = ConnectorRegistry.get(connector_id)()
                if not (hasattr(instance, "mark_read") and hasattr(instance, "trash")):
                    continue
                if not instance.is_connected():
                    continue
                reconcile_mail_account(connector_id)
            except Exception:
                logger.debug("Reconcile skipped for %s", connector_id, exc_info=True)
    except Exception:
        logger.debug("Mail reconcile-all failed", exc_info=True)
