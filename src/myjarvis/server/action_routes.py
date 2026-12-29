"""HTTP routes for the action log: see what Jarvis really ran."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query, Request

from myjarvis.security.action_log import clear_actions, recent_actions
from myjarvis.server.local_request import LOCAL_ONLY_MESSAGE, is_local_request

try:
    from fastapi import HTTPException
except ImportError:  # pragma: no cover
    HTTPException = None  # type: ignore[assignment]

router = APIRouter(prefix="/v1/actions", tags=["actions"])


@router.get("")
async def list_actions(limit: int = Query(100, ge=1, le=500)) -> dict[str, Any]:
    actions = recent_actions(limit)
    return {"actions": actions, "count": len(actions)}


@router.delete("")
async def delete_actions(request: Request) -> dict[str, Any]:
    if not is_local_request(request):
        if HTTPException is not None:
            raise HTTPException(status_code=403, detail=LOCAL_ONLY_MESSAGE)
        return {"error": LOCAL_ONLY_MESSAGE}
    return {"deleted": clear_actions()}
