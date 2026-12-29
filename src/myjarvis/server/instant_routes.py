"""HTTP route for instant commands that need no model call."""

from __future__ import annotations

from typing import Any, Dict

from fastapi import APIRouter, Request
from pydantic import BaseModel

from myjarvis.core.instant_commands import run_instant_command
from myjarvis.server.local_request import is_local_request

router = APIRouter(prefix="/v1/instant", tags=["instant"])


class InstantBody(BaseModel):
    text: str = ""


@router.post("")
async def run_instant(body: InstantBody, request: Request) -> Dict[str, Any]:
    # A HUD on another device may not change this Mac's volume or media.
    if not is_local_request(request):
        return {"matched": False, "text": body.text}
    return run_instant_command(body.text)
