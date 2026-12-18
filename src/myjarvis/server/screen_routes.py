"""HTTP routes for the screen agent (observe, act, instant voice commands)."""

from __future__ import annotations

import asyncio
import json
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from myjarvis.screen import app_notes, telemetry
from myjarvis.screen.agent import ScreenAgent
from myjarvis.screen.instant import match as match_instant
from myjarvis.screen.capture import ScreenCapture
from myjarvis.screen.decisions import Question
from myjarvis.server.local_request import LOCAL_ONLY_MESSAGE, is_local_request

router = APIRouter(prefix="/v1/screen", tags=["screen"])
_AGENT = ScreenAgent()


class ModeRequest(BaseModel):
    mode: str


class ActRequest(BaseModel):
    lines: List[str] = Field(default_factory=list)
    confirmed: bool = False
    mode: Optional[str] = None


class InstantRequest(BaseModel):
    text: str
    confirmed: bool = False
    mode: Optional[str] = None
    app: Optional[str] = None


class NoteRequest(BaseModel):
    note: str = ""


class DecideRequest(BaseModel):
    questions: List[Dict[str, Any]] = Field(default_factory=list)
    text: str = ""


@router.get("/status")
async def screen_status() -> Dict[str, Any]:
    return _AGENT.status()


@router.post("/mode")
async def screen_mode(req: ModeRequest) -> Dict[str, Any]:
    try:
        return _AGENT.set_mode(req.mode)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/stop")
async def screen_stop() -> Dict[str, Any]:
    return _AGENT.stop()


@router.post("/reset")
async def screen_reset() -> Dict[str, Any]:
    return _AGENT.reset()


@router.get("/observe")
async def screen_observe(
    request: Request, include_image: bool = Query(False)
) -> Dict[str, Any]:
    if not is_local_request(request):
        raise HTTPException(status_code=403, detail=LOCAL_ONLY_MESSAGE)
    return _AGENT.observe(include_image=include_image)


@router.post("/act")
async def screen_act(req: ActRequest, request: Request) -> Dict[str, Any]:
    if not is_local_request(request):
        raise HTTPException(status_code=403, detail=LOCAL_ONLY_MESSAGE)
    return _AGENT.run_lines(req.lines, confirmed=req.confirmed, mode=req.mode)


@router.get("/stream")
async def screen_stream(
    request: Request,
    interval: float = Query(0.5, ge=0.1, le=10.0),
    include_image: bool = Query(False),
    private: bool = Query(False),
) -> StreamingResponse:
    """Server-sent events with changed screen frames only."""
    if not is_local_request(request):
        raise HTTPException(status_code=403, detail=LOCAL_ONLY_MESSAGE)
    capture = ScreenCapture(private=private)

    async def events():
        while not await request.is_disconnected():
            try:
                frame = await asyncio.to_thread(capture.capture)
            except Exception as exc:  # noqa: BLE001
                yield f"event: error\ndata: {json.dumps({'error': str(exc)})}\n\n"
                await asyncio.sleep(max(interval, 1.0))
                continue
            if frame is not None:
                payload = frame.metadata(include_image=include_image)
                yield f"data: {json.dumps(payload)}\n\n"
            await asyncio.sleep(interval)

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@router.post("/instant")
async def screen_instant(req: InstantRequest, request: Request) -> Dict[str, Any]:
    if not is_local_request(request):
        # A HUD on another device may not act on this Mac. Only report that
        # for an actual screen command; otherwise let the transcript fall
        # through to the model as a normal message.
        intent = match_instant(
            req.text,
            platform="macos",
            app=req.app,
        )
        if intent is None:
            return {"matched": False, "text": req.text}
        return {
            "matched": True,
            "ok": False,
            "text": req.text,
            "error": LOCAL_ONLY_MESSAGE,
        }
    return _AGENT.run_instant(req.text, confirmed=req.confirmed, mode=req.mode, app=req.app)


@router.get("/notes/{app}")
async def screen_notes_get(app: str) -> Dict[str, Any]:
    return {"app": app, "note": app_notes.get_notes(app)}


@router.put("/notes/{app}")
async def screen_notes_put(app: str, req: NoteRequest) -> Dict[str, Any]:
    try:
        app_notes.set_notes(app, req.note)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"ok": True, "app": app, "note": app_notes.get_notes(app)}


@router.delete("/notes/{app}")
async def screen_notes_delete(app: str) -> Dict[str, Any]:
    app_notes.delete_notes(app)
    return {"ok": True}


@router.get("/telemetry")
async def screen_telemetry(limit: int = Query(50, ge=1, le=500)) -> Dict[str, Any]:
    entries = telemetry.read_entries(limit)
    return {"entries": entries, "summary": telemetry.summarize(entries)}


@router.post("/decide")
async def screen_decide(req: DecideRequest) -> Dict[str, Any]:
    questions = [
        Question(
            name=str(q.get("name") or ""),
            kind=str(q.get("kind") or "predicate"),
            instructions=str(q.get("instructions") or ""),
            options=tuple(q.get("options") or ()),
            levels=q.get("levels"),
        )
        for q in req.questions
    ]
    try:
        answers = _AGENT.decide(questions, text=req.text)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {
        "answers": [
            {
                "name": a.name,
                "kind": a.kind,
                "probability": a.probability,
                "choice": a.choice,
                "score": a.score,
            }
            for a in answers
        ]
    }


__all__ = ["router"]
