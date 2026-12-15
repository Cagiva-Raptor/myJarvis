"""Gmail IMAP connector — reads email via IMAP with app password.

Simpler alternative to the OAuth-based Gmail connector.
Uses Python's built-in imaplib + email modules (no dependencies).

Setup: generate an app password at https://myaccount.google.com/apppasswords
"""

from __future__ import annotations

import email as email_lib
import html as html_lib
import imaplib
import logging
import re
import ssl
from datetime import datetime, timedelta
from email.header import decode_header
from email.utils import parsedate_to_datetime
from imaplib import IMAP4
from typing import Any, Dict, Iterator, List, Optional

from myjarvis.connectors._stubs import BaseConnector, Document, SyncStatus
from myjarvis.connectors.oauth import delete_tokens, load_tokens, save_tokens
from myjarvis.core.config import DEFAULT_CONFIG_DIR
from myjarvis.core.registry import ConnectorRegistry
from myjarvis.tools._stubs import ToolSpec

logger = logging.getLogger(__name__)

_DEFAULT_CREDENTIALS_PATH = str(DEFAULT_CONFIG_DIR / "connectors" / "gmail_imap.json")
_IMAP_TIMEOUT_SECONDS = 30
_SECURITY_TLS = "tls"
_SECURITY_STARTTLS = "starttls"
_UIDVALIDITY_ATTRIBUTE = "_myjarvis_uidvalidity"


def _normalize_imap_security(value: str) -> str:
    """Normalize an explicit encrypted IMAP transport mode."""
    normalized = (value or _SECURITY_TLS).strip().lower().replace("-", "")
    if normalized in {"tls", "ssl", "implicit", "implicittls"}:
        return _SECURITY_TLS
    if normalized == "starttls":
        return _SECURITY_STARTTLS
    raise ValueError("IMAP security must be 'tls' or 'starttls'")


def _normalize_imap_port(value: object, security: str) -> int:
    """Return a valid port, defaulting from the selected transport mode."""
    if value is None or value == "":
        return 993 if security == _SECURITY_TLS else 143
    if isinstance(value, bool):
        raise ValueError("IMAP port must be an integer between 1 and 65535")
    try:
        port = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError("IMAP port must be an integer between 1 and 65535") from exc
    if not 1 <= port <= 65535:
        raise ValueError("IMAP port must be an integer between 1 and 65535")
    return port


def _decode_header(raw: object) -> str:
    """Decode an email header (str or Header) to a safe plain string.

    Real mail can carry raw 8-bit bytes in headers, which makes ``msg.get()``
    return an ``email.header.Header`` (not JSON serializable) and yields bogus
    charsets like ``unknown-8bit``. Coerce to a string, replacing what can't be
    decoded.
    """
    if not raw:
        return ""
    out = []
    for part, enc in decode_header(raw if isinstance(raw, str) else str(raw)):
        if isinstance(part, bytes):
            try:
                out.append(part.decode(enc or "utf-8", errors="replace"))
            except LookupError:
                out.append(part.decode("utf-8", errors="replace"))
        else:
            out.append(part)
    return "".join(out)


def _extract_text_body(msg: email_lib.message.Message) -> str:
    """Extract a readable plain-text body from an email Message object.

    Prefers ``text/plain``. HTML-only mails are converted to text so no markup
    ends up in the index or in answers.
    """
    if msg.is_multipart():
        for part in msg.walk():
            if part.get_content_type() == "text/plain":
                payload = part.get_payload(decode=True)
                if payload:
                    return payload.decode("utf-8", errors="replace")
        for part in msg.walk():
            if part.get_content_type() == "text/html":
                payload = part.get_payload(decode=True)
                if payload:
                    return _html_to_text(payload.decode("utf-8", errors="replace"))
        return ""
    payload = msg.get_payload(decode=True)
    if not payload:
        return ""
    text = payload.decode("utf-8", errors="replace")
    if msg.get_content_type() == "text/html":
        return _html_to_text(text)
    return text


def _html_to_text(html: str) -> str:
    """Strip tags, scripts and styles; return whitespace-normalized text."""
    from myjarvis.connectors.gmail import _html_to_text as _convert

    return _convert(html)


def _address_of(sender: str) -> str:
    """Extract the bare address from a From header value."""
    match = re.search(r"[\w.+-]+@[\w.-]+\.\w+", sender or "")
    return match.group(0).lower() if match else (sender or "").strip().lower()


def _part_text(part: email_lib.message.Message) -> str:
    """Decode one MIME part to text, replacing characters it cannot read."""
    payload = part.get_payload(decode=True) or b""
    charset = part.get_content_charset() or "utf-8"
    try:
        return payload.decode(charset, "replace")
    except LookupError:
        return payload.decode("utf-8", "replace")


def _html_to_text(markup: str) -> str:
    """Turn an HTML mail body into readable plain text."""
    cleaned = re.sub(
        r"<(script|style)[^>]*>.*?</\1>", "", markup, flags=re.IGNORECASE | re.DOTALL
    )
    cleaned = re.sub(r"<br\s*/?>", "\n", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"</p\s*>", "\n\n", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"<[^>]+>", "", cleaned)
    return html_lib.unescape(cleaned)


def _extract_html_body(msg: email_lib.message.Message) -> str:
    """Return the raw HTML part of a message, if any."""
    html = ""
    if msg.is_multipart():
        for part in msg.walk():
            if part.get_content_maintype() == "multipart" or part.get_filename():
                continue
            if part.get_content_type() == "text/html" and not html:
                html = _part_text(part)
    else:
        if msg.get_content_type() == "text/html":
            html = _part_text(msg)
    return (html or "").strip()


def _message_body_text(msg: email_lib.message.Message) -> str:
    """Return the readable text of a message: plain text first, HTML second."""
    plain = ""
    html = ""
    if msg.is_multipart():
        for part in msg.walk():
            if part.get_content_maintype() == "multipart" or part.get_filename():
                continue
            ctype = part.get_content_type()
            if ctype == "text/plain" and not plain:
                plain = _part_text(part)
            elif ctype == "text/html" and not html:
                html = _part_text(part)
    else:
        text = _part_text(msg)
        if msg.get_content_type() == "text/html":
            html = text
        else:
            plain = text
    body = plain or _html_to_text(html)
    # Newsletters pad with invisible characters and spaces to defeat previews.
    # Drop lines that hold nothing visible, then collapse blank runs.
    invisible = " \t\u00a0\u200b\u034f\u2800\u2007\u202f"
    lines = [line.rstrip() for line in body.splitlines()]
    lines = [line for line in lines if line.strip(invisible)]
    body = "\n".join(lines)
    return re.sub(r"\n{3,}", "\n\n", body).strip()


def _parse_date(msg: email_lib.message.Message) -> datetime:
    """Parse the Date header, falling back to now."""
    date_str = msg.get("Date", "")
    if not date_str:
        return datetime.now()
    try:
        return parsedate_to_datetime(date_str)
    except Exception:
        return datetime.now()


# Mailbox names that serve as Trash/Archive/Sent when a server omits the
# matching special-use flag (one.com sets none of them).
_TRASH_MAILBOX_NAMES = (
    "trash",
    "bin",
    "deleted",
    "deleted items",
    "deleted messages",
    "prullenbak",
    "papierkorb",
    "corbeille",
    "papelera",
)

_SENT_MAILBOX_NAMES = (
    "sent",
    "sent items",
    "sent mail",
    "sent messages",
    "verzonden",
    "verzonden items",
    "gesendet",
    "envoyés",
    "enviados",
)

_ARCHIVE_MAILBOX_NAMES = (
    "archive",
    "archief",
    "all mail",
    "alle berichten",
    "archiv",
    "archives",
)

_SPECIAL_MAILBOX_NAMES = {
    "\\trash": _TRASH_MAILBOX_NAMES,
    "\\sent": _SENT_MAILBOX_NAMES,
    "\\archive": _ARCHIVE_MAILBOX_NAMES,
    "\\all": ("all mail", "alle berichten") + _ARCHIVE_MAILBOX_NAMES,
}

# "1 (UID 42 ..." — the UID echoed in a FETCH response for a batch request.
_FETCH_UID_RE = re.compile(rb"UID (\d+)")

# A LIST row: (flags) <delimiter> <name>, where the delimiter and the name may
# be quoted or a bare atom and NIL stands in for "no hierarchy delimiter".
_LIST_ROW_RE = re.compile(
    r'^\((?P<flags>[^)]*)\)\s+(?P<delim>NIL|"(?:[^"\\]|\\.)*")\s+'
    r'(?P<name>"(?:[^"\\]|\\.)*"|.+?)\s*$',
    re.IGNORECASE | re.DOTALL,
)


def _unquote_imap(value: str) -> str:
    """Strip IMAP quoting and unescape a mailbox name."""
    text = value.strip()
    if len(text) >= 2 and text[0] == '"' and text[-1] == '"':
        text = text[1:-1]
    return text.replace("\\\\", "\\").replace('\\"', '"')


def _quote_imap(value: str) -> str:
    """Quote a mailbox name so it can be used as a COPY argument."""
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _mailbox_leaf(name: str) -> str:
    """The last hierarchy segment of a mailbox name, lowercased."""
    return re.split(r"[./\\]", name)[-1].strip().lower()


def _parse_mailbox_list(rows) -> list[tuple[set[str], str]]:
    """Parse IMAP LIST rows into (lowercased flags, mailbox name) pairs."""
    parsed: list[tuple[set[str], str]] = []
    for row in rows or []:
        text = row.decode("utf-8", "replace") if isinstance(row, bytes) else str(row)
        match = _LIST_ROW_RE.match(text)
        if not match:
            continue
        flags = {flag.lower() for flag in match.group("flags").split()}
        parsed.append((flags, _unquote_imap(match.group("name"))))
    return parsed


def _read_uidvalidity(imap: imaplib.IMAP4) -> str:
    """Read the UID generation for the currently selected mailbox."""
    response_type, data = imap.response("UIDVALIDITY")
    if isinstance(response_type, bytes):
        response_type = response_type.decode("ascii", errors="replace")
    if str(response_type).upper() != "UIDVALIDITY" or not data:
        raise IMAP4.error("IMAP server did not provide UIDVALIDITY")

    raw_value = data[-1]
    if isinstance(raw_value, bytes):
        text = raw_value.decode("ascii", errors="strict").strip()
    else:
        text = str(raw_value).strip()
    try:
        value = int(text)
    except (TypeError, ValueError) as exc:
        raise IMAP4.error("IMAP server provided invalid UIDVALIDITY") from exc
    if value <= 0:
        raise IMAP4.error("IMAP server provided invalid UIDVALIDITY")
    return str(value)


@ConnectorRegistry.register("gmail_imap")
class GmailIMAPConnector(BaseConnector):
    """Gmail connector using IMAP + app password.

    No OAuth needed — just an email address and app password.
    """

    connector_id = "gmail_imap"
    display_name = "Gmail (IMAP)"
    auth_type = "oauth"  # Reuses credential storage pattern
    indexed_sources = ("gmail",)
    _default_imap_host = "imap.gmail.com"

    def __init__(
        self,
        email_address: str = "",
        app_password: str = "",
        credentials_path: str = "",
        *,
        imap_host: str = "",
        imap_port: int | None = None,
        imap_security: str = "",
        max_messages: Optional[int] = None,
    ) -> None:
        self._email = email_address
        self._password = app_password
        self._credentials_path = credentials_path or _DEFAULT_CREDENTIALS_PATH
        self._imap_host = imap_host or self._default_imap_host
        self._imap_port = imap_port
        self._imap_security = imap_security
        # None means "use the persisted validation marker". Direct credentials
        # are not considered connected until a real LOGIN + SELECT succeeds.
        self._credentials_validated: bool | None = None
        # ``None`` means "no cap" — the full inbox is indexed. A positive
        # value is still honored for tests that want a bounded scan.
        self._max_messages = max_messages
        self._items_synced = 0
        self._items_total = 0

    def _resolve_credentials(self) -> tuple[str, str]:
        """Return (email, password) — direct args take priority."""
        email_address, password, _, _, _, _ = self._resolve_connection()
        return email_address, password

    def public_config(self) -> Dict[str, Any]:
        """Non-secret account details clients may display.

        Returns the mailbox address and IMAP endpoint — never the password.
        """
        try:
            email_address, _, host, port, _, _ = self._resolve_connection()
        except (OSError, ValueError, TypeError):
            return {}
        out: Dict[str, Any] = {}
        if email_address:
            out["email"] = email_address
        if host:
            out["imap_host"] = host
        if port:
            out["imap_port"] = port
        return out

    def _host_for_email(self, email_address: str) -> str:
        """Return the connector's provider host for *email_address*."""
        return self._default_imap_host

    def _resolve_connection(self) -> tuple[str, str, str, int, str, bool]:
        """Resolve credentials and transport settings from args or storage."""
        tokens = load_tokens(self._credentials_path) or {}
        using_direct_credentials = bool(self._email and self._password)
        if using_direct_credentials:
            email_address, password = self._email, self._password
            stored_host = ""
            stored_security = ""
            stored_port = None
        else:
            email_address = str(tokens.get("email", ""))
            password = str(tokens.get("password", ""))
            stored_host = str(tokens.get("imap_host", ""))
            stored_security = str(tokens.get("imap_security", ""))
            stored_port = tokens.get("imap_port")

        host = (
            self._imap_host or stored_host or self._host_for_email(email_address)
        ).strip()
        security = _normalize_imap_security(self._imap_security or stored_security)
        port = _normalize_imap_port(
            self._imap_port if self._imap_port is not None else stored_port,
            security,
        )
        if self._credentials_validated is not None:
            validated = self._credentials_validated
        elif using_direct_credentials:
            validated = False
        else:
            validated = tokens.get("validated") is True
        return email_address, password, host, port, security, validated

    def is_connected(self) -> bool:
        em, pw, host, _, _, validated = self._resolve_connection()
        return bool(em and pw and host and validated)

    def disconnect(self) -> None:
        self._email = ""
        self._password = ""
        self._credentials_validated = False
        delete_tokens(self._credentials_path)

    def auth_url(self) -> str:
        return "https://myaccount.google.com/apppasswords"

    def handle_callback(self, code: str) -> None:
        # code format: "email:password"
        if ":" not in code:
            raise ValueError("Expected credentials in 'email:password' format")
        em, pw = code.split(":", 1)
        self.connect_with_credentials(em, pw)

    def connect_with_credentials(
        self,
        email_address: str,
        app_password: str,
        *,
        imap_host: str = "",
        imap_port: int | None = None,
        imap_security: str = "",
    ) -> None:
        """Validate LOGIN + INBOX access, then persist the connection."""
        email_address = email_address.strip()
        app_password = app_password.strip()
        if not email_address or not app_password:
            raise ValueError("Email address and app password are required")

        host = (imap_host or self._host_for_email(email_address)).strip()
        if not host:
            raise ValueError("An IMAP host is required")
        security = _normalize_imap_security(imap_security)
        port = _normalize_imap_port(imap_port, security)

        imap = self._open_authenticated_imap(
            email_address,
            app_password,
            host,
            port,
            security,
        )
        self._close_imap(imap)

        save_tokens(
            self._credentials_path,
            {
                "email": email_address,
                "password": app_password,
                "imap_host": host,
                "imap_port": port,
                "imap_security": security,
                "validated": True,
            },
        )
        self._email = email_address
        self._password = app_password
        self._imap_host = host
        self._imap_port = port
        self._imap_security = security
        self._credentials_validated = True

    def _make_imap_client(self, host: str, port: int, security: str) -> imaplib.IMAP4:
        """Create a TLS or STARTTLS IMAP client."""
        tls_context = ssl.create_default_context()
        if security == _SECURITY_TLS:
            return imaplib.IMAP4_SSL(
                host,
                port,
                ssl_context=tls_context,
                timeout=_IMAP_TIMEOUT_SECONDS,
            )

        imap = imaplib.IMAP4(host, port, timeout=_IMAP_TIMEOUT_SECONDS)
        try:
            status, _ = imap.starttls(ssl_context=tls_context)
            if status != "OK":
                raise IMAP4.error("IMAP server rejected STARTTLS")
            return imap
        except Exception:
            self._close_imap(imap)
            raise

    def _open_authenticated_imap(
        self,
        email_address: str,
        password: str,
        host: str,
        port: int,
        security: str,
    ) -> imaplib.IMAP4:
        """Open, authenticate, and select INBOX on one IMAP connection."""
        imap = self._make_imap_client(host, port, security)
        try:
            status, _ = imap.login(email_address, password)
            if status != "OK":
                raise IMAP4.error("IMAP login rejected")
            status, _ = imap.select("INBOX", readonly=True)
            if status != "OK":
                raise IMAP4.error("Unable to select INBOX read-only")
            # A UID is meaningful only together with this mailbox generation.
            # Store it on the selected connection so reconnects cannot reuse an
            # old UID against a reset or replaced mailbox.
            setattr(imap, _UIDVALIDITY_ATTRIBUTE, _read_uidvalidity(imap))
            return imap
        except Exception:
            self._close_imap(imap)
            raise

    def _open_imap(self) -> imaplib.IMAP4:
        """Open an authenticated, INBOX-selected IMAP connection."""
        em, pw, host, port, security, _ = self._resolve_connection()
        if not em or not pw or not host:
            raise ValueError("Complete IMAP credentials are required")
        imap = self._open_authenticated_imap(em, pw, host, port, security)
        self._credentials_validated = True
        return imap

    def _open_imap_rw(self) -> imaplib.IMAP4:
        """Open a read-write IMAP connection (for flag changes)."""
        em, pw, host, port, security, _ = self._resolve_connection()
        if not em or not pw or not host:
            raise ValueError("Complete IMAP credentials are required")
        imap = self._make_imap_client(host, port, security)
        try:
            status, _ = imap.login(em, pw)
            if status != "OK":
                raise IMAP4.error("IMAP login rejected")
            status, _ = imap.select("INBOX")  # read-write
            if status != "OK":
                raise IMAP4.error("Unable to select INBOX")
            setattr(imap, _UIDVALIDITY_ATTRIBUTE, _read_uidvalidity(imap))
            self._credentials_validated = True
            return imap
        except Exception:
            self._close_imap(imap)
            raise

    def mark_read(self, uid: str) -> bool:
        r"""Mark a single message (by IMAP UID) as read (\Seen flag)."""
        try:
            imap = self._open_imap_rw()
        except (IMAP4.error, OSError, ValueError) as exc:
            logger.error("IMAP login failed: %s", exc)
            return False
        try:
            status, _ = imap.uid("STORE", uid.encode(), "+FLAGS", "(\\Seen)")
            return status == "OK"
        except Exception as exc:
            logger.error("IMAP mark_read failed: %s", exc)
            return False
        finally:
            self._close_imap(imap)

    def _find_special_mailbox(self, imap: imaplib.IMAP4, flag: str) -> str:
        """Return the mailbox that acts as *flag* (``\\Trash``).

        The special-use flag is authoritative, but not every server sets it:
        one.com advertises no ``\\Trash`` at all and simply calls the folder
        ``INBOX.Trash``. So when the flag is missing the mailbox is matched on
        its last path segment instead.
        """
        try:
            status, rows = imap.list()
        except Exception as exc:  # noqa: BLE001
            logger.error("IMAP LIST failed: %s", exc)
            return ""
        if status != "OK" or not rows:
            return ""

        mailboxes = _parse_mailbox_list(rows)
        wanted_flag = flag.lower()
        for flags, name in mailboxes:
            if wanted_flag in flags:
                return name

        fallbacks = _SPECIAL_MAILBOX_NAMES.get(wanted_flag, ())
        for wanted in fallbacks:
            for _, name in mailboxes:
                if _mailbox_leaf(name) == wanted:
                    return name
        return ""

    @staticmethod
    def _hierarchy_delimiter(imap: imaplib.IMAP4) -> str:
        """Return the server's mailbox separator, or "" for a flat layout."""
        try:
            status, rows = imap.list()
        except Exception:  # noqa: BLE001 - only used to build a fallback name
            return "/"
        if status != "OK" or not rows:
            return "/"
        for row in rows:
            text = row.decode("utf-8", "replace") if isinstance(row, bytes) else str(row)
            match = _LIST_ROW_RE.match(text)
            if not match:
                continue
            delim = match.group("delim")
            if delim.upper() == "NIL":
                return ""
            value = _unquote_imap(delim)
            if value:
                return value
        return "/"

    @staticmethod
    def _move_uid(imap: imaplib.IMAP4, uid: str, target: str) -> bool:
        """Move one message to *target*: COPY, flag \\Deleted, UID EXPUNGE."""
        status, _ = imap.uid("COPY", uid.encode(), _quote_imap(target))
        if status != "OK":
            logger.error("IMAP COPY to %s failed", target)
            return False
        status, _ = imap.uid("STORE", uid.encode(), "+FLAGS", "(\\Deleted)")
        if status != "OK":
            logger.error("IMAP STORE \\Deleted failed")
            return False
        # UID EXPUNGE removes only this message; a bare EXPUNGE would also
        # delete anything another client flagged \Deleted in this mailbox.
        expunged = "NO"
        try:
            expunged, _ = imap.uid("EXPUNGE", uid.encode())
        except Exception as exc:  # noqa: BLE001 - servers without UIDPLUS
            logger.debug("IMAP UID EXPUNGE unavailable: %s", exc)
        if expunged != "OK":
            imap.expunge()
        return True

    def archive(self, uid: str) -> bool:
        """Archive a message (move it out of INBOX, keep it recoverable)."""
        try:
            imap = self._open_imap_rw()
        except (IMAP4.error, OSError, ValueError) as exc:
            logger.error("IMAP login failed: %s", exc)
            return False
        try:
            target = self._find_special_mailbox(imap, "\\Archive")
            if not target:
                # Gmail exposes its archive as the \\All mailbox.
                target = self._find_special_mailbox(imap, "\\All")
            if not target:
                # one.com only allows folders under INBOX and rejects a
                # top-level "Archive", so try a child of INBOX first.
                delim = self._hierarchy_delimiter(imap)
                candidates: List[str] = []
                if delim:
                    candidates.extend(
                        [f"INBOX{delim}Archive", f"INBOX{delim}Archief"]
                    )
                candidates.extend(["Archive", "Archief"])
                for name in candidates:
                    status, _ = imap.create(_quote_imap(name))
                    if status == "OK":
                        target = name
                        logger.info("IMAP created archive mailbox %s", name)
                        break
                if not target:
                    logger.error("IMAP archive mailbox missing and CREATE failed")
                    return False
            return self._move_uid(imap, uid, target)
        except Exception as exc:  # noqa: BLE001
            logger.error("IMAP archive failed: %s", exc)
            return False
        finally:
            self._close_imap(imap)

    def unread_overview(self, limit: int = 25) -> dict:
        """Return the newest unread messages with the headers mail triage needs.

        Read-only: the messages are fetched with BODY.PEEK, so they stay unread.
        Header-only on purpose — classification and unsubscribe detection work
        from From/Subject/List-Unsubscribe without downloading whole bodies.
        """
        fields = (
            "FROM SUBJECT DATE MESSAGE-ID LIST-UNSUBSCRIBE "
            "LIST-UNSUBSCRIBE-POST PRECEDENCE TO"
        )
        imap = self._open_imap()
        try:
            uidvalidity = str(getattr(imap, _UIDVALIDITY_ATTRIBUTE, ""))
            status, data = imap.uid("SEARCH", None, "UNSEEN")
            if status != "OK":
                raise IMAP4.error(f"IMAP UID SEARCH UNSEEN failed: {status}")
            uids = list(data[0].split()) if data and data[0] else []
            newest = list(reversed(uids))[: max(1, limit)]
            headers = self._fetch_headers(imap, newest, fields)
            structures = self._fetch_bodystructures(imap, newest)

            items = []
            for uid_bytes in newest:
                uid_text = uid_bytes.decode("ascii", "replace")
                raw = headers.get(uid_text)
                if not raw:
                    continue
                message = email_lib.message_from_bytes(raw)
                sender = _decode_header(message.get("From", ""))
                items.append(
                    {
                        "uid": uid_text,
                        "uidvalidity": uidvalidity,
                        "subject": _decode_header(message.get("Subject", "")),
                        "from": sender,
                        "from_addr": _address_of(sender),
                        "to": _decode_header(message.get("To", "")),
                        "date": _decode_header(message.get("Date", "")),
                        "date_ts": _parse_date(message).timestamp(),
                        "message_id": _decode_header(message.get("Message-ID", "")),
                        "list_unsubscribe": _decode_header(
                            message.get("List-Unsubscribe", "")
                        ),
                        "list_unsubscribe_post": _decode_header(
                            message.get("List-Unsubscribe-Post", "")
                        ),
                        "precedence": _decode_header(message.get("Precedence", "")),
                        "has_attachments": bool(structures.get(uid_text, False)),
                    }
                )
            return {
                "uidvalidity": uidvalidity,
                "unread": len(uids),
                "items": items,
            }
        finally:
            self._close_imap(imap)

    def read_message(self, uid: str) -> Dict[str, Any]:
        """Fetch one message's headers and text body.

        Read-only: BODY.PEEK leaves the \\Seen flag alone, so opening a mail in
        the Inbox view does not mark it as read in the mailbox.
        """
        imap = self._open_imap()
        try:
            status, data = imap.uid("FETCH", uid, "(BODY.PEEK[])")
            if status != "OK":
                raise IMAP4.error(f"IMAP UID FETCH failed: {status}")
            raw = b""
            for part in data or []:
                if isinstance(part, tuple) and len(part) > 1:
                    payload = part[1]
                    if isinstance(payload, bytes) and payload:
                        raw = payload
                        break
            if not raw:
                raise IMAP4.error(f"No body returned for uid {uid}")
            message = email_lib.message_from_bytes(raw)
            return {
                "uid": uid,
                "subject": _decode_header(message.get("Subject", "")),
                "from": _decode_header(message.get("From", "")),
                "to": _decode_header(message.get("To", "")),
                "date": _decode_header(message.get("Date", "")),
                "body": _message_body_text(message),
                "body_html": _extract_html_body(message),
            }
        finally:
            self._close_imap(imap)

    def _fetch_headers(
        self, imap: imaplib.IMAP4, uids: List[bytes], fields: str
    ) -> dict:
        """Fetch HEADER.FIELDS for *uids* in batches; returns {uid: raw bytes}."""
        records: dict = {}
        for start in range(0, len(uids), 40):
            chunk = uids[start : start + 40]
            uid_set = ",".join(uid.decode("ascii", "replace") for uid in chunk)
            status, data = imap.uid(
                "FETCH", uid_set, f"(UID BODY.PEEK[HEADER.FIELDS ({fields})])"
            )
            if status != "OK":
                logger.error("IMAP header FETCH failed: %s", status)
                continue
            for part in data or []:
                if not (isinstance(part, tuple) and len(part) > 1):
                    continue
                prefix, payload = part[0], part[1]
                if not isinstance(payload, bytes):
                    continue
                match = _FETCH_UID_RE.search(
                    prefix if isinstance(prefix, bytes) else str(prefix).encode()
                )
                if match:
                    records[match.group(1).decode("ascii", "replace")] = payload

        # A server may answer a batch with individual responses; fetch any
        # UID that did not come back on its own so no message is silently lost.
        for uid in uids:
            uid_text = uid.decode("ascii", "replace")
            if uid_text in records:
                continue
            status, data = imap.uid(
                "FETCH", uid_text, f"(BODY.PEEK[HEADER.FIELDS ({fields})])"
            )
            if status != "OK":
                continue
            for part in data or []:
                if isinstance(part, tuple) and len(part) > 1:
                    payload = part[1]
                    if isinstance(payload, bytes):
                        records[uid_text] = payload
                        break
        return records

    def _fetch_bodystructures(
        self, imap: imaplib.IMAP4, uids: List[bytes]
    ) -> Dict[str, bool]:
        """Detect which messages carry attachments via BODYSTRUCTURE.

        Read-only and lightweight: only the structure (not the body) is
        fetched. A part counts as an attachment when its structure mentions
        a ``filename`` parameter or an ``attachment`` disposition, which
        mirrors ``email.message.Message.get_filename()``.
        """
        records: Dict[str, bool] = {}

        def _detect(text: str) -> bool:
            low = text.lower()
            # Only real attachments (Content-Disposition: attachment), not
            # inline images that happen to carry a filename.
            return '"attachment"' in low

        for start in range(0, len(uids), 40):
            chunk = uids[start : start + 40]
            uid_set = ",".join(
                uid.decode("ascii", "replace") for uid in chunk
            )
            try:
                status, data = imap.uid(
                    "FETCH", uid_set, "(UID BODYSTRUCTURE)"
                )
            except Exception as exc:  # noqa: BLE001
                logger.error("IMAP BODYSTRUCTURE FETCH failed: %s", exc)
                continue
            if status != "OK":
                logger.error("IMAP BODYSTRUCTURE FETCH failed: %s", status)
                continue
            for part in data or []:
                if not isinstance(part, (bytes, bytearray, str)):
                    continue
                text = (
                    part.decode("utf-8", "replace")
                    if isinstance(part, (bytes, bytearray))
                    else str(part)
                )
                match = _FETCH_UID_RE.search(
                    part if isinstance(part, bytes) else text.encode("utf-8", "replace")
                )
                if not match:
                    # Fall back to scanning the prefix for a UID token.
                    m2 = re.search(r"UID (\d+)", text)
                    if not m2:
                        continue
                    uid_text = m2.group(1)
                else:
                    uid_text = match.group(1).decode("ascii", "replace")
                records[uid_text] = _detect(text)

        # Fetch any UID that did not come back in a batch.
        for uid in uids:
            uid_text = uid.decode("ascii", "replace")
            if uid_text in records:
                continue
            try:
                status, data = imap.uid(
                    "FETCH", uid_text, "(UID BODYSTRUCTURE)"
                )
            except Exception:  # noqa: BLE001
                continue
            if status != "OK":
                continue
            detected = False
            for part in data or []:
                if not isinstance(part, (bytes, bytearray, str)):
                    continue
                text = (
                    part.decode("utf-8", "replace")
                    if isinstance(part, (bytes, bytearray))
                    else str(part)
                )
                detected = _detect(text)
            records[uid_text] = detected
        return records

    def sent_index(self, days: int = 45) -> Optional[List[dict]]:
        """Return headers of recent Sent messages, or None without a Sent box.

        Used to tell whether a mail that expects an answer already got one.
        """
        try:
            imap = self._open_imap_rw()
        except (IMAP4.error, OSError, ValueError) as exc:
            logger.error("IMAP login failed: %s", exc)
            return None
        try:
            target = self._find_special_mailbox(imap, "\\Sent")
            if not target:
                logger.info("No Sent mailbox on this account; reply state unknown")
                return None
            status, _ = imap.select(_quote_imap(target), readonly=True)
            if status != "OK":
                return None
            since = (datetime.now() - timedelta(days=max(1, days))).strftime(
                "%d-%b-%Y"
            )
            status, data = imap.uid("SEARCH", None, f"(SINCE {since})")
            if status != "OK" or not data or data[0] is None:
                return []
            uids = list(data[0].split())
            headers = self._fetch_headers(imap, uids, "SUBJECT DATE TO")
            sent = []
            for uid in uids:
                raw = headers.get(uid.decode("ascii", "replace"))
                if not raw:
                    continue
                message = email_lib.message_from_bytes(raw)
                sent.append(
                    {
                        "subject": _decode_header(message.get("Subject", "")),
                        "to": _decode_header(message.get("To", "")),
                        "date_ts": _parse_date(message).timestamp(),
                    }
                )
            return sent
        except Exception as exc:  # noqa: BLE001
            logger.warning("Sent index failed: %s", exc)
            return None
        finally:
            self._close_imap(imap)

    def trash(self, uid: str) -> bool:
        """Move a single message (by IMAP UID) to Trash (recoverable).

        Copies the message to the Trash mailbox and then removes it from INBOX,
        so the move is reversible: providers keep trashed mail for a while.
        """
        try:
            imap = self._open_imap_rw()
        except (IMAP4.error, OSError, ValueError) as exc:
            logger.error("IMAP login failed: %s", exc)
            return False
        try:
            target = self._find_special_mailbox(imap, "\\Trash")
            if not target:
                logger.error("IMAP trash mailbox not found")
                return False
            return self._move_uid(imap, uid, target)
        except Exception as exc:  # noqa: BLE001
            logger.error("IMAP trash failed: %s", exc)
            return False
        finally:
            self._close_imap(imap)

    @staticmethod
    def _close_imap(imap: imaplib.IMAP4 | None) -> None:
        """Best-effort logout for normal, failed, and cancelled syncs."""
        if imap is None:
            return
        try:
            imap.logout()
        except Exception:
            try:
                imap.shutdown()
            except Exception:
                pass

    def sync(
        self,
        *,
        since: Optional[datetime] = None,
        cursor: Optional[str] = None,
        unseen_only: bool = False,
        query_extra: Optional[str] = None,
    ) -> Iterator[Document]:
        em, pw = self._resolve_credentials()
        if not em or not pw:
            return

        try:
            imap = self._open_imap()
        except (IMAP4.error, OSError, ValueError) as exc:
            if isinstance(exc, (IMAP4.error, ValueError)):
                self._credentials_validated = False
            logger.error("IMAP login failed: %s", exc)
            return

        synced = 0
        try:
            uidvalidity = str(getattr(imap, _UIDVALIDITY_ATTRIBUTE))
            # SEARCH ALL is deliberate: pipeline dedup makes a complete scan
            # safe while avoiding gaps after an interrupted backfill.
            # When unseen_only (or query_extra='UNSEEN') is requested, restrict
            # to unread messages so the assistant can answer "hoeveel ongelezen".
            if unseen_only or (query_extra and query_extra.upper() == "UNSEEN"):
                search_criteria = "UNSEEN"
            elif query_extra:
                search_criteria = query_extra
            else:
                search_criteria = "ALL"
            status, data = imap.uid("SEARCH", None, search_criteria)
            if status != "OK" or not data or data[0] is None:
                logger.error("IMAP UID SEARCH ALL failed: %s", status)
                return
            message_uids = data[0].split() if data[0] else []
            self._items_total = len(message_uids)
            ordered = list(reversed(message_uids))
            if self._max_messages is not None and self._max_messages > 0:
                ordered = ordered[: self._max_messages]

            max_reconnects = 5
            consecutive_reconnects = 0
            index = 0
            while index < len(ordered):
                message_uid = ordered[index]
                try:
                    status, msg_data = imap.uid("FETCH", message_uid, "(RFC822)")
                    message_record = next(
                        (
                            item
                            for item in msg_data or []
                            if isinstance(item, tuple)
                            and len(item) > 1
                            and isinstance(item[1], bytes)
                        ),
                        None,
                    )
                    if status != "OK" or message_record is None:
                        index += 1
                        continue
                    raw = message_record[1]
                    msg = email_lib.message_from_bytes(raw)
                except (IMAP4.abort, OSError) as exc:
                    if consecutive_reconnects >= max_reconnects:
                        logger.error(
                            "IMAP sync stopping after %d reconnect attempts: %s",
                            consecutive_reconnects,
                            exc,
                        )
                        break
                    consecutive_reconnects += 1
                    logger.warning(
                        "IMAP connection dropped (%s); reconnecting %d/%d",
                        exc,
                        consecutive_reconnects,
                        max_reconnects,
                    )
                    self._close_imap(imap)
                    imap = None
                    try:
                        imap = self._open_imap()
                    except (IMAP4.error, OSError, ValueError) as reconnect_exc:
                        logger.error("IMAP reconnect failed: %s", reconnect_exc)
                        break
                    reconnected_uidvalidity = str(getattr(imap, _UIDVALIDITY_ATTRIBUTE))
                    if reconnected_uidvalidity != uidvalidity:
                        logger.error(
                            "IMAP UIDVALIDITY changed from %s to %s during sync; "
                            "stopping before reusing stale UIDs",
                            uidvalidity,
                            reconnected_uidvalidity,
                        )
                        break
                    continue
                except Exception:
                    index += 1
                    continue

                subject = _decode_header(msg.get("Subject", ""))
                sender = _decode_header(msg.get("From", ""))
                to = _decode_header(msg.get("To", ""))
                body = _extract_text_body(msg)
                timestamp = _parse_date(msg)
                uid_text = message_uid.decode("ascii", errors="replace")
                message_id = _decode_header(msg.get("Message-ID", "")) or (
                    f"{uidvalidity}:{uid_text}"
                )

                synced += 1
                index += 1
                consecutive_reconnects = 0
                yield Document(
                    doc_id=f"gmail:{message_id}",
                    source="gmail",
                    doc_type="email",
                    content=body,
                    title=subject,
                    author=sender,
                    participants=[
                        address.strip()
                        for address in (to or "").split(",")
                        if address.strip()
                    ],
                    timestamp=timestamp,
                    thread_id=_decode_header(msg.get("In-Reply-To", "")),
                    url="https://mail.google.com/mail/u/0/#inbox",
                    metadata={
                        "message_id": message_id,
                        "imap_uid": uid_text,
                        "imap_uidvalidity": uidvalidity,
                        "account": self.connector_id,
                    },
                )
        finally:
            self._close_imap(imap)
            self._items_synced = synced

    def fetch_message(self, uid: str) -> email_lib.message.Message:
        """Return the full RFC822 message for one IMAP UID (read-only).

        Used to read attachments: the sync only stores the text body, so the
        raw message is fetched again when a tool needs the files it carries.
        """
        if not str(uid).strip():
            raise ValueError("An IMAP UID is required")
        imap = self._open_imap()
        try:
            status, data = imap.uid("FETCH", str(uid).strip().encode(), "(RFC822)")
            record = next(
                (
                    item
                    for item in data or []
                    if isinstance(item, tuple)
                    and len(item) > 1
                    and isinstance(item[1], bytes)
                ),
                None,
            )
            if status != "OK" or record is None:
                raise ValueError(f"Message uid={uid} not found in INBOX")
            return email_lib.message_from_bytes(record[1])
        finally:
            self._close_imap(imap)

    def sync_status(self) -> SyncStatus:
        return SyncStatus(
            state="idle",
            items_synced=self._items_synced,
            items_total=self._items_total,
        )

    def mcp_tools(self) -> List[ToolSpec]:
        return [
            ToolSpec(
                name="gmail_search_emails",
                description="Search Gmail messages by keyword.",
                parameters={
                    "type": "object",
                    "properties": {
                        "query": {
                            "type": "string",
                            "description": "Search query",
                        },
                    },
                    "required": ["query"],
                },
                category="communication",
            ),
            ToolSpec(
                name="gmail_list_unread",
                description="List recent unread emails.",
                parameters={
                    "type": "object",
                    "properties": {
                        "max_results": {
                            "type": "integer",
                            "description": "Max results",
                            "default": 10,
                        },
                    },
                },
                category="communication",
            ),
        ]


@ConnectorRegistry.register("gmail_imap_2")
class GmailIMAPSecondaryConnector(GmailIMAPConnector):
    """Tweede Gmail-account via IMAP + app-wachtwoord.

    Eigen credentials-bestand (gmail_imap_2.json), zodat het eerste account
    niet wordt overschreven. Indexeert in dezelfde bron ``gmail``; de
    chat-tools worden niet dubbel aangeboden (die blijven bij het eerste account).
    """

    connector_id = "gmail_imap_2"
    display_name = "Gmail 2"

    def __init__(
        self,
        email_address: str = "",
        app_password: str = "",
        credentials_path: str = "",
        **kwargs,
    ) -> None:
        super().__init__(
            email_address,
            app_password,
            credentials_path
            or str(DEFAULT_CONFIG_DIR / "connectors" / "gmail_imap_2.json"),
            **kwargs,
        )

    def mcp_tools(self) -> List[ToolSpec]:
        return []
