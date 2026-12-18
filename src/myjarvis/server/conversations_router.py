"""Router for /v1/conversations — cross-device web-chat history."""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/conversations", tags=["conversations"])


def _store():
    from myjarvis.sessions.conversations import ConversationStore

    return ConversationStore()


class ConversationPayload(BaseModel):
    """A full conversation as written by one device."""

    device_id: str = ""
    device_name: str = ""
    title: str = ""
    model: str = ""
    created_at: int = 0
    updated_at: int = 0
    retention_days: Optional[int] = None
    messages: List[Dict[str, Any]] = Field(default_factory=list)
    language: str = ""


class RetentionPayload(BaseModel):
    """"Set a retention window: days, or null for the 7-day default."""

    retention_days: Optional[int] = None


@router.get("")
async def list_conversations(limit: int = 200, device_id: str = ""):
    """List synced conversations and the devices that wrote them."""
    store = _store()
    purged = store.purge_expired()
    return {
        "conversations": store.list(limit=limit, device_id=device_id or None),
        "devices": store.devices(),
        "purged": purged,
    }


@router.get("/devices")
async def list_devices():
    """Aggregate view of every device that has synced conversations."""
    store = _store()
    store.purge_expired()
    return {"devices": store.devices()}


@router.put("/{conversation_id}")
async def put_conversation(conversation_id: str, payload: ConversationPayload):
    """Create or update a conversation (newest ``updated_at`` wins)."""
    store = _store()
    try:
        record = store.upsert({"id": conversation_id, **payload.model_dump()})
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"conversation": record}


@router.patch("/{conversation_id}/retention")
async def set_conversation_retention(conversation_id: str, payload: RetentionPayload):
    """Change how long one conversation is kept (0 = keep forever)."""
    store = _store()
    try:
        record = store.set_retention(conversation_id, payload.retention_days)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if record is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return {"conversation": record}


@router.delete("/{conversation_id}")
async def delete_conversation(conversation_id: str):
    """Delete one synced conversation everywhere."""
    if not _store().delete(conversation_id):
        raise HTTPException(status_code=404, detail="Conversation not found")
    return {"deleted": conversation_id}


@router.post("/purge")
async def purge_conversations():
    """Delete every conversation whose retention window has passed."""
    return {"purged": _store().purge_expired()}


__all__ = ["router"]
