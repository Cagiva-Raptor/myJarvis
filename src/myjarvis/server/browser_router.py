"""Browser state router — exposes the shared headless browser's current URL."""

from __future__ import annotations

from fastapi import APIRouter

router = APIRouter(prefix="/v1/browser", tags=["browser"])


@router.get("/state")
def browser_state() -> dict:
    try:
        from myjarvis.tools.browser import get_browser_state
    except Exception:
        return {"url": None, "title": None}
    try:
        return get_browser_state()
    except Exception as exc:
        return {"url": None, "title": None, "error": str(exc)}