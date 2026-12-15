"""Inbox API — catalogued unread mail, archive/trash, unsubscribe.

Backs the Inbox page: the mail list with its category/priority/reply state,
the Archive planet and the Black hole drag targets, and the unsubscribe
button for advertisements. Every action goes through :mod:`myjarvis.mail_intel`
so the catalogue stays in step with the mailbox.
"""

from __future__ import annotations

import ipaddress
import json
import logging
import re
import socket
import threading
import time
from typing import Any, Dict, List, Literal, Tuple
from urllib.parse import urljoin, urlparse

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field

from myjarvis import mail_intel

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/mailbox", tags=["mailbox"])

# Remote mail images are fetched by the server, not by the browser: the page's
# Content-Security-Policy only allows same-origin images, and a proxy keeps the
# reader's IP out of the sender's tracking pixels.
_IMAGE_MAX_BYTES = 8 * 1024 * 1024
_IMAGE_TIMEOUT = (5, 15)
_IMAGE_MAX_REDIRECTS = 3

# Only image hosts that occur in the user's own mail are served. Without this
# list the route would be an open image proxy for anyone who reaches the server.
_HOSTS_FILE_NAME = "mail_image_hosts.json"
_MAX_IMAGE_HOSTS = 500
_HOSTS_LOCK = threading.Lock()
_HOSTS_CACHE: "Dict[str, float] | None" = None
_IMG_SRC_RE = re.compile(
    r"<img\b[^>]*?\bsrc\s*=\s*[\"']([^\"']+)[\"']", re.IGNORECASE
)


def _hosts_path():
    from myjarvis.core.paths import get_config_dir

    return get_config_dir() / _HOSTS_FILE_NAME


def _known_image_hosts() -> Dict[str, float]:
    """Return the cached host table, loading it from disk on first use."""
    global _HOSTS_CACHE
    with _HOSTS_LOCK:
        if _HOSTS_CACHE is None:
            try:
                raw = json.loads(_hosts_path().read_text("utf-8"))
                _HOSTS_CACHE = {
                    str(host): float(seen)
                    for host, seen in raw.items()
                    if isinstance(seen, (int, float))
                }
            except (OSError, ValueError, TypeError):
                _HOSTS_CACHE = {}
        return _HOSTS_CACHE


def _host_allowed(host: str) -> bool:
    return (host or "").lower() in _known_image_hosts()


def remember_image_hosts(html: str) -> None:
    """Record the image hosts of a mail body so the proxy may serve them."""
    global _HOSTS_CACHE
    found: Dict[str, float] = {}
    now = time.time()
    for src in _IMG_SRC_RE.findall(html or ""):
        url = (src or "").strip()
        if url.startswith("//"):
            url = "https:" + url
        parsed = urlparse(url)
        if parsed.scheme in ("http", "https") and parsed.hostname:
            found[parsed.hostname.lower()] = now
    if not found:
        return
    with _HOSTS_LOCK:
        hosts = dict(_HOSTS_CACHE or {})
        hosts.update(found)
        if len(hosts) > _MAX_IMAGE_HOSTS:
            newest = sorted(hosts.items(), key=lambda kv: kv[1], reverse=True)
            hosts = dict(newest[:_MAX_IMAGE_HOSTS])
        _HOSTS_CACHE = hosts
        try:
            path = _hosts_path()
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(hosts, indent=0, sort_keys=True), "utf-8")
        except OSError as exc:
            logger.debug("Could not store mail image hosts: %s", exc)


def _errors(summary: Dict[str, Any]) -> List[Dict[str, str]]:
    return [
        {"account": account.get("account", ""), "error": account.get("error", "")}
        for account in summary.get("accounts", [])
        if account.get("error")
    ]


@router.get("")
def mailbox(
    q: str = Query("", max_length=200),
    include_read: bool = False,
) -> Dict[str, Any]:
    """Return the catalogued inbox (fast: reads the stored catalogue).

    ``q`` filters on subject, sender and sender address. ``include_read``
    also returns mail that is no longer unread.
    """
    snapshot = mail_intel.mailbox_snapshot(query=q, include_read=include_read)
    if snapshot["total_unread"] == 0 and not snapshot.get("scanned_at"):
        # First run on a fresh install: catalogue once so the page is not
        # empty while the background scanner waits for its first interval.
        summary = mail_intel.scan_all(wait=True)
        snapshot = mail_intel.mailbox_snapshot(query=q, include_read=include_read)
        snapshot["errors"] = _errors(summary)
    return snapshot


@router.post("/refresh")
def refresh(
    q: str = Query("", max_length=200),
    include_read: bool = False,
) -> Dict[str, Any]:
    """Scan every mailbox now and return the fresh catalogue."""
    summary = mail_intel.scan_all(wait=True)
    snapshot = mail_intel.mailbox_snapshot(query=q, include_read=include_read)
    snapshot["errors"] = _errors(summary)
    if summary.get("busy"):
        snapshot["busy"] = True
    return snapshot


class MailActionRequest(BaseModel):
    account: str = Field(..., min_length=1, max_length=64)
    uid: str = Field(..., min_length=1, max_length=64)
    action: Literal["archive", "trash"]


@router.post("/action")
def mail_action(payload: MailActionRequest) -> Dict[str, Any]:
    """Archive a mail, or drop it into the trash (recoverable)."""
    result = mail_intel.perform_action(payload.account, payload.uid, payload.action)
    if not result.get("ok"):
        raise HTTPException(status_code=502, detail=result.get("detail", "Actie mislukt"))
    return result


@router.get("/message")
def read_message(account: str, uid: str) -> Dict[str, Any]:
    """Read one catalogued mail: headers plus its text body."""
    result = mail_intel.read_message(account, uid)
    if not result.get("ok"):
        raise HTTPException(
            status_code=502, detail=result.get("detail", "Kon de mail niet openen")
        )
    message = result.get("message") or {}
    remember_image_hosts(str(message.get("body_html") or ""))
    return result


@router.get("/unsubscribe")
def unsubscribe_info(account: str, uid: str) -> Dict[str, Any]:
    """Report whether this mail has a trustworthy unsubscribe route."""
    result = mail_intel.unsubscribe_info(account, uid)
    if not result.get("ok"):
        raise HTTPException(status_code=404, detail=result.get("detail", "Niet gevonden"))
    return result


class UnsubscribeRequest(BaseModel):
    account: str = Field(..., min_length=1, max_length=64)
    uid: str = Field(..., min_length=1, max_length=64)


@router.post("/unsubscribe")
def unsubscribe(payload: UnsubscribeRequest) -> Dict[str, Any]:
    """Unsubscribe from an advertisement, only through a trusted link."""
    result = mail_intel.perform_unsubscribe(payload.account, payload.uid)
    if not result.get("ok") and result.get("mode") != "mailto":
        raise HTTPException(
            status_code=422,
            detail=result.get("detail", "Uitschrijven niet gelukt"),
        )
    return result


def _check_image_url(url: str) -> str:
    """Reject anything but a public http(s) URL, so the proxy is not an SSRF hole."""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise HTTPException(status_code=400, detail="Alleen http(s)-afbeeldingen")
    host = parsed.hostname.lower()
    if host.endswith(".local") or host.endswith(".internal"):
        raise HTTPException(status_code=400, detail="Lokale host geweigerd")
    try:
        infos = socket.getaddrinfo(host, parsed.port or 0, proto=socket.IPPROTO_TCP)
    except OSError:
        raise HTTPException(status_code=400, detail="Host niet gevonden")
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_reserved
            or ip.is_multicast
            or ip.is_unspecified
        ):
            raise HTTPException(status_code=400, detail="Lokaal adres geweigerd")
    return url


@router.get("/image")
async def proxy_image(url: str = Query(..., max_length=2048)) -> Response:
    """Fetch a remote image from a mail body and return it from this origin."""
    import asyncio

    target = _check_image_url(url)
    if not _host_allowed(urlparse(target).hostname or ""):
        # Only hosts seen in your own mail; stops the route being an open proxy.
        raise HTTPException(status_code=403, detail="Deze afbeeldingshost is niet bekend")

    def _fetch() -> Tuple[bytes, str]:
        import requests

        current = target
        for _hop in range(_IMAGE_MAX_REDIRECTS + 1):
            with requests.get(
                current,
                timeout=_IMAGE_TIMEOUT,
                stream=True,
                allow_redirects=False,
                headers={
                    "User-Agent": "Mozilla/5.0 (compatible; Jarvis mail image proxy)",
                    "Accept": "image/*,*/*;q=0.5",
                },
            ) as resp:
                if resp.status_code in (301, 302, 303, 307, 308):
                    nxt = _check_image_url(
                        urljoin(current, resp.headers.get("location") or "")
                    )
                    if not _host_allowed(urlparse(nxt).hostname or ""):
                        raise PermissionError("Redirect to an unknown host")
                    current = nxt
                    continue
                resp.raise_for_status()
                ctype = (
                    (resp.headers.get("content-type") or "")
                    .split(";")[0]
                    .strip()
                    .lower()
                )
                if not ctype.startswith("image/"):
                    raise ValueError("Not an image")
                chunks: List[bytes] = []
                total = 0
                for chunk in resp.iter_content(64 * 1024):
                    total += len(chunk)
                    if total > _IMAGE_MAX_BYTES:
                        raise ValueError("Image too large")
                    chunks.append(chunk)
                return b"".join(chunks), ctype
        raise ValueError("Too many redirects")

    try:
        content, ctype = await asyncio.to_thread(_fetch)
    except HTTPException:
        raise
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except Exception as exc:  # noqa: BLE001 - any fetch problem is a 502
        logger.debug("Mail image proxy failed for %s: %s", target, exc)
        raise HTTPException(status_code=502, detail="Afbeelding niet geladen")
    return Response(
        content=content,
        media_type=ctype,
        headers={"Cache-Control": "private, max-age=86400"},
    )


@router.get("/attachments")
def list_attachments(account: str, uid: str) -> Dict[str, Any]:
    """List the files attached to one catalogued mail."""
    result = mail_intel.list_attachments(account, uid)
    if not result.get("ok"):
        raise HTTPException(
            status_code=502, detail=result.get("detail", "Kon bijlagen niet laden")
        )
    return result


@router.get("/attachment")
def download_attachment(account: str, uid: str, filename: str) -> Response:
    """Download one attachment of a catalogued mail."""
    result = mail_intel.get_attachment(account, uid, filename)
    if not result.get("ok"):
        raise HTTPException(
            status_code=404, detail=result.get("detail", "Bijlage niet gevonden")
        )
    safe_name = str(result["filename"]).replace('"', "")
    return Response(
        content=result["data"],
        media_type=result.get("content_type") or "application/octet-stream",
        headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
    )


class MailReplyRequest(BaseModel):
    account: str = Field(..., min_length=1, max_length=64)
    uid: str = Field(..., min_length=1, max_length=64)
    body: str = Field(..., min_length=1, max_length=20000)
    subject: str = Field("", max_length=300)


@router.post("/reply")
def mail_reply(payload: MailReplyRequest) -> Dict[str, Any]:
    """Send a reply to one catalogued mail over SMTP."""
    result = mail_intel.send_reply(
        payload.account, payload.uid, payload.body, payload.subject
    )
    if not result.get("ok"):
        raise HTTPException(
            status_code=502, detail=result.get("detail", "Versturen mislukt")
        )
    return result


__all__ = ["router"]
