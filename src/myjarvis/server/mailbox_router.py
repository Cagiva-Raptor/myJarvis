"""Inbox API — catalogued unread mail, archive/trash, unsubscribe.

Backs the Inbox page: the mail list with its category/priority/reply state,
the Archive planet and the Black hole drag targets, and the unsubscribe
button for advertisements. Every action goes through :mod:`myjarvis.mail_intel`
so the catalogue stays in step with the mailbox.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from myjarvis import mail_intel

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/mailbox", tags=["mailbox"])


def _errors(summary: Dict[str, Any]) -> List[Dict[str, str]]:
    return [
        {"account": account.get("account", ""), "error": account.get("error", "")}
        for account in summary.get("accounts", [])
        if account.get("error")
    ]


@router.get("")
def mailbox() -> Dict[str, Any]:
    """Return the catalogued inbox (fast: reads the stored catalogue)."""
    snapshot = mail_intel.mailbox_snapshot()
    if snapshot["total_unread"] == 0 and not snapshot.get("scanned_at"):
        # First run on a fresh install: catalogue once so the page is not
        # empty while the background scanner waits for its first interval.
        summary = mail_intel.scan_all(wait=True)
        snapshot = mail_intel.mailbox_snapshot()
        snapshot["errors"] = _errors(summary)
    return snapshot


@router.post("/refresh")
def refresh() -> Dict[str, Any]:
    """Scan every mailbox now and return the fresh catalogue."""
    summary = mail_intel.scan_all(wait=True)
    snapshot = mail_intel.mailbox_snapshot()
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


__all__ = ["router"]
