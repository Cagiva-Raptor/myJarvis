"""Mail intelligence — classify unread mail, track replies, manage mail.

Unread mail is catalogued outside the chat: every scan gives each message a
category (reclame, nieuwsbrief, notificatie, factuur, persoonlijk), a priority
and whether it expects an answer. For those that do, the Sent folder tells
whether that answer has already gone out.

The same catalogue feeds the inbox UI, the status report and the unsubscribe
check. Nothing here writes to a mailbox unless an explicit action
(archive/trash/unsubscribe) is requested.
"""

from __future__ import annotations

import email as email_lib
import ipaddress
import logging
import re
import smtplib
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit
from urllib.request import (
    HTTPRedirectHandler,
    Request,
    build_opener,
)

from myjarvis.core.paths import get_config_dir

logger = logging.getLogger(__name__)

# How many unread messages per account are catalogued. Enough to triage an
# inbox; a deeper backfill would only slow the scan down.
MAX_ITEMS_PER_ACCOUNT = 25
SENT_LOOKBACK_DAYS = 120
SCAN_INTERVAL_SECONDS = 600
SCAN_INTERVAL_ENV = "MYJARVIS_MAIL_SCAN_INTERVAL"
_UNSUBSCRIBE_TIMEOUT_SECONDS = 12

CATEGORIES = ("reclame", "nieuwsbrief", "notificatie", "factuur", "persoonlijk")
PRIORITIES = ("hoog", "normaal", "laag")

_AD_WORDS = (
    "korting",
    "sale",
    "uitverkoop",
    "promo",
    "promotie",
    "aanbieding",
    "deals",
    "black friday",
    "cyber monday",
    "gratis verzending",
    "laatste kans",
    "% off",
    "% korting",
    "exclusive offer",
)
_NEWSLETTER_WORDS = (
    "nieuwsbrief",
    "newsletter",
    "weekly digest",
    "maandelijkse update",
    "webinar",
    "blog update",
)
_INVOICE_WORDS = (
    "factuur",
    "faktuur",
    "invoice",
    "afleveringsnota",
    "leveringsnota",
    "bestelbevestiging",
    "orderbevestiging",
    "creditnota",
    "betaling",
    "payment receipt",
    "bestelling",
)
_NOTIFICATION_WORDS = (
    "nieuwe gebruiker",
    "wachtwoord",
    "password reset",
    "verificatie",
    "bevestig je",
    "security alert",
    "fraude",
    "fraudewarning",
    "fraude warning",
    "waarschuwing",
    "warning",
    "maintenance",
    "onderhoud",
    "scheduled maintenance",
    "inlogpoging",
    "login attempt",
    "prenotificatie",
    "notificatie",
    "notification",
    "document ontvangen",
    "staat klaar",
    "uw bestelling",
    "je bestelling",
    "uw pakket",
    "je pakket",
    "leveringskalender",
    "bevestiging",
    "automatisch antwoord",
    "automatic reply",
    "auto-reply",
    "out of office",
    "afwezigheidsbericht",
)

# Host prefixes used by bulk-mail infrastructure (mail., mg., email., news.).
_BULK_HOST_PREFIXES = ("mail.", "mg.", "email.", "news.", "newsletter.", "mailer.")

# Local parts that are job boards / HR campaigns rather than a person.
_BULK_SENDER_LOCALPARTS = ("jobs", "recruitment", "careers", "benefits")

_URGENT_WORDS = (
    "dringend",
    "fraude",
    "waarschuwing",
    "security alert",
    "urgent",
    "deadline",
    "actie vereist",
    "action required",
    "vandaag",
    "asap",
    "zo snel mogelijk",
    "laatste herinnering",
    "achterstallig",
    "vervallen",
    "belangrijk",
    "important",
)
# A human asking something usually leaves one of these traces in the subject.
_QUESTION_WORDS = (
    "vraag",
    "antwoord",
    "kunnen jullie",
    "kan je",
    "kun je",
    "zou je",
    "graag",
    "overleg",
    "voorstel",
    "afspraak",
    "offerte",
    "question",
    "request",
)

_NOREPLY_MARKERS = (
    "no-reply",
    "noreply",
    "no_reply",
    "donotreply",
    "do-not-reply",
    "mailer-daemon",
    "postmaster@",
    "notifications@",
    "notification@",
    "notify@",
    "automated@",
    "niet-antwoorden",
)

# Transactional senders where an answer is not expected even without a
# no-reply address (one.com status, payment providers, parcel tracking).
_TRANSACTIONAL_DOMAINS = (
    "one.com",
    "bpost.be",
    "postnl.nl",
    "dhl.com",
    "dpd.com",
    "ups.com",
    "mollie.com",
    "stripe.com",
    "paypal.com",
)

# Known bulk-mail providers: an unsubscribe host may also be trusted when it
# belongs to one of these, since campaigns run on their infrastructure.
_KNOWN_UNSUBSCRIBE_HOSTS = (
    "list-manage.com",
    "mailchimp.com",
    "sendgrid.net",
    "mailgun.org",
    "mandrillapp.com",
    "klclick.com",
    "klaviyo.com",
    "customeriomail.com",
    "cmail19.com",
    "cmail20.com",
    "createsend.com",
    "hubspotemail.net",
    "mailerlite.com",
    "brevo.com",
    "sendinblue.com",
    "sparkpostmail.com",
    "amazonses.com",
    "campaign-archive.com",
    "mailjet.com",
    "mjt.lu",
    "rs6.net",
    "constantcontact.com",
    "exacttarget.com",
    "campaignmonitor.com",
    "activehosted.com",
    "aweber.com",
    "convertkit.com",
    "substack.com",
    "buttondown.email",
    "mailplus.nl",
    "copernica.nl",
)

_SCAN_LOCK = threading.Lock()
_SCANNER_STARTED = False
_LAST_SCAN: Dict[str, Any] = {"at": 0.0, "summary": None}
_INIT_LOCK = threading.Lock()
_INITIALIZED = False

_SUBJECT_PREFIX_RE = re.compile(
    r"^\s*(?:(?:re|fw|fwd|aw|antw|sv|vs|tr)\s*(\[\d+\])?\s*:\s*)+", re.IGNORECASE
)


# ---------------------------------------------------------------------------
# Store
# ---------------------------------------------------------------------------


def _db_path():
    return get_config_dir() / "mail_intel.db"


def _connect() -> sqlite3.Connection:
    path = _db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    global _INITIALIZED
    if not _INITIALIZED:
        with _INIT_LOCK:
            if not _INITIALIZED:
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS mail_items (
                        account TEXT NOT NULL,
                        uid TEXT NOT NULL,
                        uidvalidity TEXT NOT NULL DEFAULT '',
                        message_id TEXT,
                        subject TEXT,
                        sender TEXT,
                        sender_addr TEXT,
                        recipients TEXT,
                        date_ts REAL,
                        category TEXT,
                        priority TEXT,
                        reply_expected INTEGER DEFAULT 0,
                        reply_state TEXT DEFAULT '',
                        unsub_url TEXT,
                        unsub_mailto TEXT,
                        list_unsubscribe TEXT,
                        state TEXT DEFAULT 'unread',
                        updated_at REAL,
                        PRIMARY KEY (account, uidvalidity, uid)
                    )
                    """
                )
                # Attachment flag — added later; migrate existing databases.
                try:
                    conn.execute(
                        "ALTER TABLE mail_items ADD COLUMN has_attachments INTEGER DEFAULT 0"
                    )
                except sqlite3.OperationalError:
                    pass
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS mail_account_state (
                        account TEXT PRIMARY KEY,
                        email TEXT,
                        unread_total INTEGER DEFAULT 0,
                        scanned_at REAL DEFAULT 0
                    )
                    """
                )
                conn.commit()
                _INITIALIZED = True
    return conn


def _row_to_item(row: sqlite3.Row) -> Dict[str, Any]:
    item = dict(row)
    item["reply_expected"] = bool(item.get("reply_expected"))
    item["has_attachments"] = bool(item.get("has_attachments"))
    item["date"] = (
        datetime.fromtimestamp(item["date_ts"]).strftime("%Y-%m-%d %H:%M")
        if item.get("date_ts")
        else ""
    )
    return item


# ---------------------------------------------------------------------------
# Classification
# ---------------------------------------------------------------------------


def _normalized_subject(subject: str) -> str:
    text = _SUBJECT_PREFIX_RE.sub("", subject or "")
    return re.sub(r"\s+", " ", text).strip().lower().rstrip(" .!?")


def _contains_any(text: str, needles: Tuple[str, ...]) -> bool:
    return any(needle in text for needle in needles)


def _sender_domain(address: str) -> str:
    return address.rsplit("@", 1)[-1].lower() if "@" in (address or "") else ""


def classify_mail(
    *,
    subject: str,
    sender: str,
    from_addr: str,
    precedence: str = "",
    list_unsubscribe: str = "",
    to: str = "",
    self_address: str = "",
    own_addresses: Tuple[str, ...] = (),
) -> Dict[str, Any]:
    """Return category, priority and reply expectation for one message."""
    subject_low = (subject or "").lower()
    sender_low = (sender or "").lower()
    addr_low = (from_addr or "").lower()
    domain = _sender_domain(addr_low)

    bulk = (
        bool(list_unsubscribe)
        or precedence.strip().lower() in {"bulk", "list", "junk"}
        or any(domain.startswith(prefix) for prefix in _BULK_HOST_PREFIXES)
        or addr_low.split("@", 1)[0] in _BULK_SENDER_LOCALPARTS
    )
    automated = _contains_any(addr_low, _NOREPLY_MARKERS) or _contains_any(
        sender_low, _NOREPLY_MARKERS
    )
    transactional = domain.endswith(_TRANSACTIONAL_DOMAINS)
    urgent = _contains_any(subject_low, _URGENT_WORDS)
    question = "?" in (subject or "") or _contains_any(subject_low, _QUESTION_WORDS)

    if _contains_any(subject_low, _AD_WORDS) and (bulk or automated):
        category = "reclame"
    elif (
        _contains_any(subject_low, _NOTIFICATION_WORDS)
        and not question
        and not _contains_any(subject_low, _AD_WORDS)
    ):
        # A bulk system notice (maintenance, delivery update) is not a
        # newsletter even when it carries a List-Unsubscribe header.
        category = "notificatie"
    elif bulk:
        category = (
            "nieuwsbrief"
            if _contains_any(subject_low, _NEWSLETTER_WORDS)
            else ("reclame" if _contains_any(subject_low, _AD_WORDS) else "nieuwsbrief")
        )
    elif automated:
        category = "notificatie"
    elif _contains_any(subject_low, _INVOICE_WORDS) and not question:
        category = "factuur"
    elif transactional:
        category = "notificatie"
    else:
        category = "persoonlijk"

    if category in {"reclame", "nieuwsbrief"}:
        priority = "laag"
    elif urgent:
        priority = "hoog"
    elif category == "factuur" and _contains_any(
        subject_low, ("herinnering", "achterstallig", "vervallen", "aanmaning")
    ):
        priority = "hoog"
    elif category == "persoonlijk":
        priority = "normaal"
    else:
        priority = "laag"

    auto_reply = subject_low.startswith(
        (
            "automatisch antwoord",
            "automatic reply",
            "auto-reply",
            "autoreply",
            "out of office",
            "afwezigheidsbericht",
        )
    )
    forwarded = subject_low.startswith(("fwd:", "fw:", "tr:"))
    own = {address.lower() for address in own_addresses if address}
    if self_address:
        own.add(self_address.lower())
    to_self = addr_low in own
    reply_expected = (
        category == "persoonlijk"
        and not bulk
        and not automated
        and not forwarded
        and not auto_reply
        and not to_self
    )

    return {
        "category": category,
        "priority": priority,
        "reply_expected": reply_expected,
    }


def priority_rank(priority: str) -> int:
    return {"hoog": 0, "normaal": 1, "laag": 2}.get(priority, 3)


# ---------------------------------------------------------------------------
# Unsubscribe
# ---------------------------------------------------------------------------


def parse_unsubscribe(list_unsubscribe: str) -> Dict[str, str]:
    """Pull the https and mailto targets out of a List-Unsubscribe header."""
    targets: Dict[str, str] = {}
    for value in re.findall(r"<([^>]+)>", list_unsubscribe or ""):
        lowered = value.strip().lower()
        if lowered.startswith("https://") and "url" not in targets:
            targets["url"] = value.strip()
        elif lowered.startswith("mailto:") and "mailto" not in targets:
            targets["mailto"] = value.strip()[len("mailto:") :]
    if "url" not in targets:
        match = re.search(r"https://[^\s,>]+", list_unsubscribe or "")
        if match:
            targets["url"] = match.group(0)
    return targets


def is_trusted_unsubscribe(url: str, sender_addr: str) -> Tuple[bool, str]:
    """Decide whether an unsubscribe link may be followed automatically.

    Trusted means: https, a real hostname, and a host that belongs to the
    sender's own domain or to a known bulk-mail provider. Anything else is
    reported, never followed.
    """
    if not url:
        return False, "geen uitschrijf-link gevonden"
    try:
        parts = urlsplit(url)
    except ValueError:
        return False, "ongeldige link"
    if parts.scheme.lower() != "https":
        return False, "link is niet https"
    host = (parts.hostname or "").lower().rstrip(".")
    if not host or "." not in host:
        return False, "link heeft geen geldige hostnaam"
    if parts.username or parts.password:
        return False, "link bevat inloggegevens"
    try:
        ipaddress.ip_address(host)
        return False, "link wijst naar een IP-adres"
    except ValueError:
        pass
    if host in {"localhost"} or host.endswith(".local"):
        return False, "link wijst naar een lokaal adres"

    domain = _sender_domain(sender_addr)
    if domain and (host == domain or host.endswith("." + domain)):
        return True, f"link hoort bij het afzenderdomein ({domain})"
    for known in _KNOWN_UNSUBSCRIBE_HOSTS:
        if host == known or host.endswith("." + known):
            return True, f"link loopt via bekende mailprovider ({known})"
    return False, f"link wijst naar een ander domein ({host})"


class _SameHostRedirectHandler(HTTPRedirectHandler):
    """Refuse a redirect that leaves the trusted host."""

    def __init__(self, allowed_host: str) -> None:
        super().__init__()
        self._allowed = allowed_host

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D102
        target = urlsplit(newurl)
        if (target.hostname or "").lower() != self._allowed:
            raise ValueError(f"redirect naar {target.hostname} geweigerd")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _send_unsubscribe(url: str, one_click: bool) -> Dict[str, Any]:
    """POST an RFC 8058 one-click unsubscribe, falling back to a GET."""
    host = (urlsplit(url).hostname or "").lower()
    opener = build_opener(_SameHostRedirectHandler(host))
    attempts = []
    if one_click:
        attempts.append(("POST", url, b"List-Unsubscribe=One-Click"))
    attempts.append(("GET", url, None))
    last_error = ""
    for method, target, body in attempts:
        try:
            request = Request(target, method=method, data=body)
            if body is not None:
                request.add_header(
                    "Content-Type", "application/x-www-form-urlencoded"
                )
            with opener.open(request, timeout=_UNSUBSCRIBE_TIMEOUT_SECONDS) as resp:
                return {
                    "ok": 200 <= resp.status < 400,
                    "status": resp.status,
                    "detail": f"{method} {urlsplit(url).hostname} → {resp.status}",
                }
        except Exception as exc:  # noqa: BLE001 - reported, not raised
            last_error = str(exc)
            logger.info("Unsubscribe %s on %s failed: %s", method, url, exc)
    return {"ok": False, "status": 0, "detail": last_error or "geen antwoord"}


# ---------------------------------------------------------------------------
# Scanning
# ---------------------------------------------------------------------------


def mail_accounts() -> List[Tuple[str, Any]]:
    """Return (connector_id, connector) for every connected IMAP account."""
    try:
        import myjarvis.connectors  # noqa: F401
        from myjarvis.connectors.gmail_imap import GmailIMAPConnector
        from myjarvis.core.registry import ConnectorRegistry

        try:
            from myjarvis.server.connectors_router import (
                _ensure_connectors_registered,
            )

            _ensure_connectors_registered()
        except Exception:  # the tool runs without the server package too
            pass

        accounts = []
        for connector_id in list(ConnectorRegistry.keys()):
            try:
                instance = ConnectorRegistry.get(connector_id)()
            except Exception:
                continue
            if not isinstance(instance, GmailIMAPConnector):
                continue
            if not hasattr(instance, "unread_overview"):
                continue
            try:
                if not instance.is_connected():
                    continue
            except Exception:
                continue
            accounts.append((connector_id, instance))
        return accounts
    except Exception as exc:  # noqa: BLE001
        logger.warning("Mail account discovery failed: %s", exc)
        return []


def _account_email(connector: Any) -> str:
    try:
        email_address, _, _, _, _, _ = connector._resolve_connection()
        return email_address or ""
    except Exception:
        return ""


def _save_items(
    account: str, items: List[Dict[str, Any]], seen_uids: List[str]
) -> None:
    now = time.time()
    conn = _connect()
    try:
        for item in items:
            conn.execute(
                """
                INSERT INTO mail_items (
                    account, uid, uidvalidity, message_id, subject, sender,
                    sender_addr, recipients, date_ts, category, priority,
                    reply_expected, reply_state, unsub_url, unsub_mailto,
                    list_unsubscribe, state, has_attachments, updated_at
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(account, uidvalidity, uid) DO UPDATE SET
                    message_id=excluded.message_id,
                    subject=excluded.subject,
                    sender=excluded.sender,
                    sender_addr=excluded.sender_addr,
                    recipients=excluded.recipients,
                    date_ts=excluded.date_ts,
                    category=excluded.category,
                    priority=excluded.priority,
                    reply_expected=excluded.reply_expected,
                    reply_state=excluded.reply_state,
                    unsub_url=excluded.unsub_url,
                    unsub_mailto=excluded.unsub_mailto,
                    list_unsubscribe=excluded.list_unsubscribe,
                    state='unread',
                    has_attachments=excluded.has_attachments,
                    updated_at=excluded.updated_at
                """,
                (
                    account,
                    item["uid"],
                    item.get("uidvalidity", ""),
                    item.get("message_id", ""),
                    item.get("subject", ""),
                    item.get("sender", ""),
                    item.get("sender_addr", ""),
                    item.get("to", ""),
                    item.get("date_ts", 0.0),
                    item.get("category", ""),
                    item.get("priority", ""),
                    1 if item.get("reply_expected") else 0,
                    item.get("reply_state", ""),
                    item.get("unsub_url", ""),
                    item.get("unsub_mailto", ""),
                    item.get("list_unsubscribe", ""),
                    "unread",
                    1 if item.get("has_attachments") else 0,
                    now,
                ),
            )
        if seen_uids:
            placeholders = ", ".join("?" for _ in seen_uids)
            conn.execute(
                f"""
                UPDATE mail_items SET state='read', updated_at=?
                WHERE account=? AND state='unread'
                  AND uid NOT IN ({placeholders})
                """,
                (now, account, *seen_uids),
            )
        else:
            conn.execute(
                "UPDATE mail_items SET state='read', updated_at=? "
                "WHERE account=? AND state='unread'",
                (now, account),
            )
        conn.commit()
    finally:
        conn.close()


def scan_account(
    connector_id: str, connector: Any, own_addresses: Tuple[str, ...] = ()
) -> Dict[str, Any]:
    """Catalogue one account's unread mail and refresh its reply states."""
    result: Dict[str, Any] = {
        "account": connector_id,
        "email": _account_email(connector),
        "unread": 0,
        "items": [],
    }
    try:
        overview = connector.unread_overview(limit=MAX_ITEMS_PER_ACCOUNT)
    except Exception as exc:  # noqa: BLE001 - one broken mailbox must not stop the rest
        result["error"] = str(exc)
        return result

    result["unread"] = int(overview.get("unread", 0))
    raw_items = overview.get("items") or []
    items: List[Dict[str, Any]] = []
    for raw in raw_items:
        classification = classify_mail(
            subject=raw.get("subject", ""),
            sender=raw.get("from", ""),
            from_addr=raw.get("from_addr", ""),
            precedence=raw.get("precedence", ""),
            list_unsubscribe=raw.get("list_unsubscribe", ""),
            to=raw.get("to", ""),
            self_address=result["email"],
            own_addresses=own_addresses,
        )
        unsubscribe = parse_unsubscribe(raw.get("list_unsubscribe", ""))
        item = {
            **raw,
            "sender": raw.get("from", ""),
            "sender_addr": raw.get("from_addr", ""),
            "recipients": raw.get("to", ""),
            **classification,
        }
        item["unsub_url"] = unsubscribe.get("url", "")
        item["unsub_mailto"] = unsubscribe.get("mailto", "")
        item["has_attachments"] = bool(item.get("has_attachments"))
        item["reply_state"] = "" if not item["reply_expected"] else "unknown"
        items.append(item)

    if any(item.get("reply_expected") for item in items):
        sent = connector.sent_index(days=SENT_LOOKBACK_DAYS)
        for item in items:
            if not item.get("reply_expected"):
                continue
            item["reply_state"] = _reply_state(item, sent)

    _save_items(
        connector_id, items, [str(item.get("uid", "")) for item in items]
    )
    _save_account_state(
        connector_id, result["email"], int(overview.get("unread", 0))
    )
    result["items"] = items
    return result


def _save_account_state(account: str, email_address: str, unread: int) -> None:
    conn = _connect()
    try:
        conn.execute(
            """
            INSERT INTO mail_account_state (account, email, unread_total, scanned_at)
            VALUES (?,?,?,?)
            ON CONFLICT(account) DO UPDATE SET
                email=excluded.email,
                unread_total=excluded.unread_total,
                scanned_at=excluded.scanned_at
            """,
            (account, email_address, unread, time.time()),
        )
        conn.commit()
    finally:
        conn.close()


def _account_states() -> Dict[str, Dict[str, Any]]:
    try:
        conn = _connect()
    except sqlite3.OperationalError:
        return {}
    try:
        rows = conn.execute("SELECT * FROM mail_account_state").fetchall()
    except sqlite3.OperationalError:
        return {}
    finally:
        conn.close()
    return {row["account"]: dict(row) for row in rows}


def _reply_state(item: Dict[str, Any], sent: Optional[List[dict]]) -> str:
    if not item.get("reply_expected"):
        return ""
    if sent is None:
        return "unknown"
    subject = _normalized_subject(item.get("subject", ""))
    if not subject:
        return "unknown"
    sender_addr = (item.get("sender_addr") or "").lower()
    cutoff = (item.get("date_ts") or 0.0) - 86400
    for message in sent:
        if (message.get("date_ts") or 0.0) < cutoff:
            continue
        if _normalized_subject(message.get("subject", "")) != subject:
            continue
        if sender_addr and sender_addr not in (message.get("to") or "").lower():
            continue
        return "replied"
    return "needs_reply"


def scan_all(
    accounts: Optional[List[str]] = None, wait: bool = True
) -> Dict[str, Any]:
    """Scan every connected mailbox; concurrent, serialised across callers."""
    acquired = (
        _SCAN_LOCK.acquire(timeout=150) if wait else _SCAN_LOCK.acquire(blocking=False)
    )
    if not acquired:
        return {
            "ok": False,
            "busy": True,
            "accounts": [],
            "detail": "Er loopt al een mailscan.",
        }
    try:
        discovered = mail_accounts()
        if accounts:
            wanted = set(accounts)
            discovered = [(cid, c) for cid, c in discovered if cid in wanted]
        if not discovered:
            return {"ok": True, "accounts": [], "scanned_at": time.time()}
        own = tuple(
            address for address in (_account_email(connector) for _, connector in discovered) if address
        )
        with ThreadPoolExecutor(max_workers=min(4, len(discovered))) as pool:
            results = list(
                pool.map(
                    lambda pair: scan_account(pair[0], pair[1], own), discovered
                )
            )
        summary = {
            "ok": True,
            "accounts": results,
            "scanned_at": time.time(),
        }
        _LAST_SCAN["at"] = time.time()
        _LAST_SCAN["summary"] = summary
        return summary
    finally:
        _SCAN_LOCK.release()


def last_scan_at() -> float:
    return float(_LAST_SCAN.get("at") or 0.0)


# ---------------------------------------------------------------------------
# Reading the catalogue
# ---------------------------------------------------------------------------


def _accounts_payload() -> Dict[str, Dict[str, Any]]:
    payload: Dict[str, Dict[str, Any]] = {}
    for connector_id, connector in mail_accounts():
        payload[connector_id] = {
            "id": connector_id,
            "email": _account_email(connector),
            "items": [],
        }
    return payload


def mailbox_snapshot(
    query: str = "", include_read: bool = False
) -> Dict[str, Any]:
    """Return the catalogued mail, grouped per account.

    ``query`` filters on subject, sender name and sender address. With
    ``include_read`` the already-seen mail is returned as well; it shows as
    read because the mailbox no longer reports it as unread.
    """
    accounts = _accounts_payload()
    rows: List[sqlite3.Row] = []
    conn = None
    states = ("unread", "read") if include_read else ("unread",)
    needle = (query or "").strip().lower()
    # Match on every word on its own, so "Benedikte De Mol" also finds a
    # sender stored as "Benedikte Demol" and "bestelling" in the subject.
    tokens = [token for token in needle.split() if token]
    try:
        conn = _connect()
        sql = (
            "SELECT * FROM mail_items "
            f"WHERE state IN ({', '.join('?' for _ in states)}) "
        )
        params: List[Any] = list(states)
        for token in tokens:
            sql += (
                "AND (lower(subject) LIKE ? OR lower(sender) LIKE ? "
                "OR lower(sender_addr) LIKE ?) "
            )
            like = f"%{token}%"
            params.extend([like, like, like])
        sql += "ORDER BY date_ts DESC"
        rows = conn.execute(sql, params).fetchall()
    except sqlite3.OperationalError:
        rows = []
    finally:
        if conn is not None:
            conn.close()

    for row in rows:
        item = _row_to_item(row)
        # Only surface mailboxes that are still connected: a disconnected
        # IMAP account leaves stale rows behind, and those must never reappear
        # in the catalogue (or the status report) after disconnect.
        if item["account"] not in accounts:
            continue
        accounts[item["account"]]["items"].append(item)

    states = _account_states()
    account_list = []
    for account in accounts.values():
        items = account["items"]
        state = states.get(account["id"], {})
        account_list.append(
            {
                "id": account["id"],
                "email": account["email"] or state.get("email", ""),
                "unread": int(state.get("unread_total") or len(items)),
                "catalogued": len(items),
                "scanned_at": state.get("scanned_at") or 0,
                "needs_reply": sum(
                    1
                    for item in items
                    if item.get("reply_expected")
                    and item.get("reply_state") != "replied"
                ),
                "items": items,
            }
        )
    account_list.sort(key=lambda a: (-a["unread"], a["id"]))
    return {
        "accounts": account_list,
        "total_unread": sum(a["unread"] for a in account_list),
        "scanned_at": last_scan_at(),
    }


def invalidate_cache() -> None:
    """Drop the in-memory scan cache so the next read triggers a fresh scan."""
    global _LAST_SCAN
    _LAST_SCAN = {"at": 0.0, "summary": None}


def recent_summary(max_age_seconds: float = 60) -> Optional[Dict[str, Any]]:
    """Return the stored catalogue when the last scan is still fresh enough.

    A status report should not pay for a full IMAP round-trip on every ask;
    the background scanner refreshes the catalogue on its own interval.
    """
    if time.time() - last_scan_at() > max_age_seconds:
        return None
    snapshot = mailbox_snapshot()
    if not any(account["items"] for account in snapshot["accounts"]):
        return None
    return {
        "ok": True,
        "cached": True,
        "accounts": [
            {
                "account": account["id"],
                "email": account["email"],
                "unread": account["unread"],
                "items": account["items"],
            }
            for account in snapshot["accounts"]
        ],
        "scanned_at": snapshot["scanned_at"],
    }


def needs_reply_items(limit: int = 10) -> List[Dict[str, Any]]:
    """Catalogued mails that still expect an answer, most urgent first."""
    snapshot = mailbox_snapshot()
    pending = [
        item
        for account in snapshot["accounts"]
        for item in account["items"]
        if item.get("reply_expected") and item.get("reply_state") != "replied"
    ]
    pending.sort(
        key=lambda item: (
            priority_rank(item.get("priority", "")),
            -(item.get("date_ts") or 0.0),
        )
    )
    return pending[:limit]


# ---------------------------------------------------------------------------
# Actions
# ---------------------------------------------------------------------------


def _find_account(account: str):
    for connector_id, connector in mail_accounts():
        if connector_id == account:
            return connector
    return None


def get_item(account: str, uid: str) -> Optional[Dict[str, Any]]:
    try:
        with _connect() as conn:
            row = conn.execute(
                """
                SELECT * FROM mail_items
                WHERE account = ? AND uid = ? AND state IN ('unread', 'read')
                ORDER BY updated_at DESC LIMIT 1
                """,
                (account, uid),
            ).fetchone()
    except sqlite3.OperationalError:
        return None
    return _row_to_item(row) if row else None


def read_message(account: str, uid: str) -> Dict[str, Any]:
    """Read one catalogued mail: headers plus the text body.

    Read-only: the mailbox keeps the message unread (BODY.PEEK on the IMAP
    side). Returns ``ok=False`` with a detail when the account or the message
    is not reachable.
    """
    connector = _find_account(account)
    if connector is None:
        return {"ok": False, "detail": f"Account '{account}' is niet verbonden."}
    reader = getattr(connector, "read_message", None)
    if reader is None:
        return {"ok": False, "detail": "Deze mailbox kan geen berichten tonen."}
    try:
        message = reader(uid)
    except Exception as exc:  # noqa: BLE001 - surface the mailbox error
        logger.warning("Could not read mail %s/%s: %s", account, uid, exc)
        return {"ok": False, "detail": str(exc)}
    return {"ok": True, "account": account, "message": message}


def _smtp_host(imap_host: str) -> str:
    h = (imap_host or "").strip().lower()
    if not h:
        return ""
    if "gmail" in h:
        return "smtp.gmail.com"
    if "outlook" in h or "office365" in h or "hotmail" in h:
        return "smtp.office365.com"
    if "yahoo" in h:
        return "smtp.mail.yahoo.com"
    if h.startswith("imap."):
        return "smtp." + h[len("imap."):]
    return h


def _decode_header_value(value: str) -> str:
    from email.header import decode_header as _dh

    out = ""
    for text, charset in _dh(value or ""):
        if isinstance(text, bytes):
            out += text.decode(charset or "utf-8", errors="replace")
        else:
            out += text
    return out


def send_reply(account: str, uid: str, body: str, subject: str = "") -> Dict[str, Any]:
    """Send a reply to one catalogued mail over SMTP and mark it replied."""
    connector = _find_account(account)
    if connector is None:
        return {"ok": False, "detail": f"Account '{account}' is niet verbonden."}
    try:
        email_address, password, host, port, security, validated = connector._resolve_connection()
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "detail": str(exc)}
    if not (email_address and password):
        return {"ok": False, "detail": "Mailaccount is niet geconfigureerd."}
    try:
        raw = connector.fetch_message(uid)
    except Exception as exc:  # noqa: BLE001
        logger.warning("Could not fetch mail %s/%s: %s", account, uid, exc)
        return {"ok": False, "detail": str(exc)}

    from email.utils import parseaddr

    orig_subject = _decode_header_value(raw.get("Subject", ""))
    orig_from = _decode_header_value(raw.get("From", ""))
    orig_message_id = (raw.get("Message-ID") or "").strip()
    recipient = parseaddr(orig_from)[1] or orig_from.strip()
    if not recipient:
        return {"ok": False, "detail": "Afzenderadres ontbreekt."}

    reply_subject = subject.strip() if subject else orig_subject
    if not reply_subject.lower().startswith("re:"):
        reply_subject = "Re: " + reply_subject

    smtp_host = _smtp_host(host)
    if not smtp_host:
        return {"ok": False, "detail": "SMTP-host kon niet worden bepaald."}

    from email.message import EmailMessage

    msg = EmailMessage()
    msg["From"] = email_address
    msg["To"] = recipient
    msg["Subject"] = reply_subject
    if orig_message_id:
        msg["In-Reply-To"] = orig_message_id
        msg["References"] = orig_message_id
    msg.set_content(body or "")

    last_error = None
    for attempt in ("starttls", "ssl"):
        try:
            if attempt == "starttls":
                with smtplib.SMTP(smtp_host, 587, timeout=30) as server:
                    server.starttls()
                    server.login(email_address, password)
                    server.send_message(msg)
            else:
                with smtplib.SMTP_SSL(smtp_host, 465, timeout=30) as server:
                    server.login(email_address, password)
                    server.send_message(msg)
            last_error = None
            break
        except Exception as exc:  # noqa: BLE001
            last_error = exc
            logger.debug("SMTP send attempt %s failed: %s", attempt, exc)
    if last_error is not None:
        return {"ok": False, "detail": str(last_error)}

    _mark_replied(account, uid)
    return {"ok": True, "detail": "Antwoord verzonden."}


def list_attachments(account: str, uid: str) -> Dict[str, Any]:
    """List the files attached to one mail (metadata only)."""
    connector = _find_account(account)
    if connector is None:
        return {"ok": False, "detail": f"Account '{account}' is niet verbonden."}
    if not hasattr(connector, "fetch_message"):
        return {"ok": False, "detail": "Deze mailbox kan geen bijlagen tonen."}
    try:
        message = connector.fetch_message(uid)
    except Exception as exc:  # noqa: BLE001
        logger.warning("Could not fetch mail %s/%s: %s", account, uid, exc)
        return {"ok": False, "detail": str(exc)}
    attachments = []
    for part in message.walk():
        filename = part.get_filename()
        if not filename:
            continue
        payload = part.get_payload(decode=True)
        if not isinstance(payload, (bytes, bytearray)) or not payload:
            continue
        attachments.append(
            {
                "filename": filename,
                "size": len(payload),
                "content_type": part.get_content_type(),
            }
        )
    return {"ok": True, "account": account, "uid": uid, "attachments": attachments}


def get_attachment(
    account: str, uid: str, filename: str
) -> Dict[str, Any]:
    """Fetch one attachment's bytes from a mail."""
    connector = _find_account(account)
    if connector is None:
        return {"ok": False, "detail": f"Account '{account}' is niet verbonden."}
    if not hasattr(connector, "fetch_message"):
        return {"ok": False, "detail": "Deze mailbox kan geen bijlagen tonen."}
    wanted = (filename or "").strip().lower()
    if not wanted:
        return {"ok": False, "detail": "Geen bestandsnaam opgegeven."}
    try:
        message = connector.fetch_message(uid)
    except Exception as exc:  # noqa: BLE001
        logger.warning("Could not fetch mail %s/%s: %s", account, uid, exc)
        return {"ok": False, "detail": str(exc)}
    for part in message.walk():
        part_name = (part.get_filename() or "").strip()
        if part_name.lower() != wanted:
            continue
        payload = part.get_payload(decode=True)
        if not isinstance(payload, (bytes, bytearray)) or not payload:
            continue
        return {
            "ok": True,
            "account": account,
            "uid": uid,
            "filename": part_name,
            "content_type": part.get_content_type(),
            "data": bytes(payload),
        }
    return {"ok": False, "detail": f"Bijlage '{filename}' niet gevonden."}


def _mark_state(account: str, uid: str, state: str) -> None:
    try:
        with _connect() as conn:
            conn.execute(
                "UPDATE mail_items SET state=?, updated_at=? "
                "WHERE account=? AND uid=?",
                (state, time.time(), account, uid),
            )
            conn.commit()
    except sqlite3.OperationalError:
        logger.warning("Could not update mail state for %s/%s", account, uid)


def _mark_replied(account: str, uid: str) -> None:
    try:
        with _connect() as conn:
            conn.execute(
                "UPDATE mail_items SET reply_state='replied', updated_at=? "
                "WHERE account=? AND uid=?",
                (time.time(), account, uid),
            )
            conn.commit()
    except sqlite3.OperationalError:
        logger.warning("Could not mark mail replied for %s/%s", account, uid)


def perform_action(account: str, uid: str, action: str) -> Dict[str, Any]:
    """Archive or trash one message, then update the catalogue."""
    if action not in {"archive", "trash"}:
        return {"ok": False, "detail": f"Onbekende actie '{action}'."}
    connector = _find_account(account)
    if connector is None:
        return {"ok": False, "detail": f"Account '{account}' is niet verbonden."}
    try:
        if action == "archive":
            ok = connector.archive(uid)
        else:
            ok = connector.trash(uid)
    except Exception as exc:  # noqa: BLE001
        logger.exception("Mail %s failed for %s/%s", action, account, uid)
        return {"ok": False, "detail": str(exc)}

    if not ok:
        return {"ok": False, "detail": "De mailserver weigerde de actie."}
    _mark_state(account, uid, "archived" if action == "archive" else "deleted")
    invalidate_cache()

    # The mailbox copy is gone; let the existing reconcile retire its index row
    # in the background so the Context Field stops showing it.
    try:
        from myjarvis.server.email_router import reconcile_mail_account

        threading.Thread(
            target=reconcile_mail_account,
            args=(account, True),
            daemon=True,
            name=f"mail-reconcile-{account}",
        ).start()
    except Exception:
        logger.debug("Background reconcile unavailable", exc_info=True)

    return {
        "ok": True,
        "detail": "Gearchiveerd." if action == "archive" else "Naar prullenbak verplaatst.",
    }


def unsubscribe_info(account: str, uid: str) -> Dict[str, Any]:
    """Report whether this mail offers a trustworthy unsubscribe route."""
    item = get_item(account, uid)
    if item is None:
        return {"ok": False, "detail": "Deze mail staat niet meer in de inbox."}
    url = item.get("unsub_url") or ""
    mailto = item.get("unsub_mailto") or ""
    trusted, reason = is_trusted_unsubscribe(url, item.get("sender_addr", ""))
    return {
        "ok": True,
        "available": bool(trusted),
        "url": url,
        "mailto": mailto,
        "trusted": trusted,
        "reason": reason,
        "category": item.get("category", ""),
    }


def perform_unsubscribe(account: str, uid: str) -> Dict[str, Any]:
    """Follow the mail's unsubscribe link, but only when it is trustworthy."""
    item = get_item(account, uid)
    if item is None:
        return {"ok": False, "detail": "Deze mail staat niet meer in de inbox."}
    url = item.get("unsub_url") or ""
    mailto = item.get("unsub_mailto") or ""
    trusted, reason = is_trusted_unsubscribe(url, item.get("sender_addr", ""))
    if not trusted:
        if mailto:
            return {
                "ok": False,
                "mode": "mailto",
                "address": mailto,
                "detail": (
                    f"Geen betrouwbare https-link ({reason}); "
                    f"uitschrijven kan alleen per mail naar {mailto}."
                ),
            }
        return {"ok": False, "detail": f"Niet uitschrijven: {reason}."}

    # Try RFC 8058 one-click POST first; servers that do not support it are
    # covered by the GET fallback inside _send_unsubscribe.
    outcome = _send_unsubscribe(url, one_click=True)
    outcome.update(
        {
            "mode": "https",
            "host": urlsplit(url).hostname,
            "reason": reason,
        }
    )
    return outcome


# ---------------------------------------------------------------------------
# Background scanner
# ---------------------------------------------------------------------------


def _scan_loop(interval: int) -> None:
    # A short delay keeps startup (and the mail-index reconcile) responsive.
    time.sleep(8)
    while True:
        try:
            scan_all()
        except Exception:  # noqa: BLE001
            logger.debug("Background mail scan failed", exc_info=True)
        time.sleep(max(60, interval))


def start_background_scanner(interval: Optional[int] = None) -> bool:
    """Start the periodic unread-mail catalogue (once per process)."""
    global _SCANNER_STARTED
    if _SCANNER_STARTED:
        return False
    if interval is None:
        import os

        env_value = os.environ.get(SCAN_INTERVAL_ENV)
        if env_value is not None:
            try:
                interval = int(env_value)
            except ValueError:
                interval = SCAN_INTERVAL_SECONDS
        else:
            # Fall back to config.toml so the interval is editable without
            # touching the launch agent environment.
            try:
                from myjarvis.core.config import load_config

                cfg = load_config()
                intervals = getattr(
                    getattr(cfg, "digest", None), "connector_sync_intervals", {}
                ) or {}
                for key in ("mail", "imap", "gmail"):
                    if key in intervals:
                        interval = int(intervals[key])
                        break
                else:
                    interval = SCAN_INTERVAL_SECONDS
            except Exception:  # noqa: BLE001
                interval = SCAN_INTERVAL_SECONDS
    _SCANNER_STARTED = True
    threading.Thread(
        target=_scan_loop, args=(interval,), daemon=True, name="mail-intel"
    ).start()
    return True


def purge_account(account: str) -> None:
    """Remove every cached catalogue row for a (disconnected) mail account.

    Called from the connector disconnect path so that a mailbox that is no
    longer reachable stops contributing to the status report and the inbox.
    Also drops the in-memory scan cache so a stale summary cannot be served.
    """
    global _LAST_SCAN
    try:
        conn = _connect()
        try:
            conn.execute("DELETE FROM mail_items WHERE account = ?", (account,))
            conn.execute(
                "DELETE FROM mail_account_state WHERE account = ?", (account,)
            )
            conn.commit()
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 - cleanup must not raise
        logger.warning("Could not purge mail cache for %s", account, exc_info=True)
    _LAST_SCAN = {"at": 0.0, "summary": None}


__all__ = [
    "MAX_ITEMS_PER_ACCOUNT",
    "classify_mail",
    "get_attachment",
    "get_item",
    "invalidate_cache",
    "list_attachments",
    "is_trusted_unsubscribe",
    "last_scan_at",
    "mail_accounts",
    "mailbox_snapshot",
    "needs_reply_items",
    "recent_summary",
    "parse_unsubscribe",
    "perform_action",
    "perform_unsubscribe",
    "scan_account",
    "scan_all",
    "start_background_scanner",
    "unsubscribe_info",
    "purge_account",
]
