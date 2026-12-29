"""HTTP routes for the screen agent (observe, act, instant voice commands)."""

from __future__ import annotations

import asyncio
import json
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field

from myjarvis.screen import app_notes, telemetry
from myjarvis.screen.agent import ScreenAgent, get_audio, get_default_agent
from myjarvis.screen.capture import ScreenCapture
from myjarvis.screen.decisions import Question
from myjarvis.screen.instant import match as match_instant
from myjarvis.screen.live import get_live_session
from myjarvis.screen.onboarding import get_onboarding, reset_onboarding
from myjarvis.server.local_request import LOCAL_ONLY_MESSAGE, is_local_request

router = APIRouter(prefix="/v1/screen", tags=["screen"])
_AGENT = get_default_agent()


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


class BackgroundTargetRequest(BaseModel):
    app: Optional[str] = None


class FindRequest(BaseModel):
    description: str = ""


class SpeakRequest(BaseModel):
    text: str = ""


class LiveStartRequest(BaseModel):
    pass


class LiveToolRequest(BaseModel):
    tool: str
    args: Dict[str, Any] = Field(default_factory=dict)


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


@router.post("/input")
async def screen_input() -> Dict[str, Any]:
    _AGENT.note_user_input()
    return {"ok": True, "paused": _AGENT.is_input_paused()}


@router.post("/escape")
async def screen_escape() -> Dict[str, Any]:
    return _AGENT.escape()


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
    excluded: Optional[str] = Query(None, description="Comma-separated app names to exclude from capture."),
) -> StreamingResponse:
    """Server-sent events with changed screen frames only."""
    if not is_local_request(request):
        raise HTTPException(status_code=403, detail=LOCAL_ONLY_MESSAGE)
    excluded_set = {a.strip() for a in (excluded or "").split(",") if a.strip()}
    capture = ScreenCapture(private=private, excluded_apps=excluded_set)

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


@router.post("/find")
async def screen_find(req: FindRequest, request: Request) -> Dict[str, Any]:
    if not is_local_request(request):
        raise HTTPException(status_code=403, detail=LOCAL_ONLY_MESSAGE)
    return _AGENT.find(req.description)


@router.post("/speak")
async def screen_speak(req: SpeakRequest, request: Request) -> Dict[str, Any]:
    if not is_local_request(request):
        raise HTTPException(status_code=403, detail=LOCAL_ONLY_MESSAGE)
    return _AGENT.speak(req.text)


@router.get("/audio/{token}")
async def screen_audio(token: str) -> Response:
    entry = get_audio(token)
    if entry is None:
        raise HTTPException(status_code=404, detail="Audio expired")
    audio, mime = entry
    return Response(content=audio, media_type=mime, headers={"Cache-Control": "no-store"})


@router.get("/live/status")
async def live_status() -> Dict[str, Any]:
    return get_live_session().status()


@router.post("/live/start")
async def live_start(req: LiveStartRequest) -> Dict[str, Any]:
    return get_live_session().start()


@router.post("/live/stop")
async def live_stop() -> Dict[str, Any]:
    return get_live_session().stop()


@router.post("/live/tool")
async def live_tool(req: LiveToolRequest) -> Dict[str, Any]:
    return get_live_session().call_tool(req.tool, req.args)


@router.get("/onboarding")
async def onboarding_status() -> Dict[str, Any]:
    return get_onboarding().to_dict()


@router.post("/onboarding/step/{step}")
async def onboarding_complete_step(step: str) -> Dict[str, Any]:
    ob = get_onboarding()
    ob.mark_complete(step)
    return ob.to_dict()


@router.post("/onboarding/dryrun")
async def onboarding_dryrun() -> Dict[str, Any]:
    ob = get_onboarding()
    ob.dry_run_done = True
    ob.mark_complete("dry_run")
    return {"ok": True, **ob.to_dict()}


@router.post("/onboarding/reset")
async def onboarding_reset() -> Dict[str, Any]:
    return reset_onboarding().to_dict()


@router.post("/background-target")
async def screen_background_target(req: BackgroundTargetRequest) -> Dict[str, Any]:
    return _AGENT.set_background_target(req.app)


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
            # Time and date are safe to answer anywhere (for example an iPhone
            # app); system commands stay local to the Mac.
            from myjarvis.core.instant_commands import run_instant_command

            general = run_instant_command(req.text)
            if general.get("matched") and general.get("kind") in ("time", "date"):
                return general
            return {"matched": False, "text": req.text}
        return {
            "matched": True,
            "ok": False,
            "text": req.text,
            "error": LOCAL_ONLY_MESSAGE,
        }
    result = _AGENT.run_instant(
        req.text, confirmed=req.confirmed, mode=req.mode, app=req.app
    )
    if not result.get("matched"):
        # General instant commands (time, volume, media, lock) need no model.
        from myjarvis.core.instant_commands import run_instant_command

        general = run_instant_command(req.text)
        if general.get("matched"):
            return general
    return result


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
