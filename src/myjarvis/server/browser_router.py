"""Shared browser state and actions for the Jarvis Browser page."""

from __future__ import annotations

import os
import socket
import subprocess
import tempfile
from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

router = APIRouter(prefix="/v1/browser", tags=["browser"])


class NavigateRequest(BaseModel):
    url: str = Field(min_length=1, max_length=4096)


class ScreenshotRequest(BaseModel):
    full_page: bool = False
    url: str = Field(default="about:blank", max_length=4096)


def _obscura_binary() -> str | None:
    candidates = [
        str(Path.home() / ".local" / "bin" / "obscura"),
        "/opt/homebrew/bin/obscura",
        "/usr/local/bin/obscura",
        "obscura",
    ]
    for candidate in candidates:
        if candidate == "obscura":
            import shutil
            found = shutil.which(candidate)
            if found:
                return found
        elif Path(candidate).is_file():
            return candidate
    return None


def _obscura_running() -> bool:
    try:
        with socket.create_connection(("127.0.0.1", 9222), timeout=0.15):
            return True
    except OSError:
        return False


@router.get("/state")
def browser_state() -> dict:
    binary = _obscura_binary()
    running = _obscura_running()
    try:
        from myjarvis.tools.browser import get_browser_state
        state = get_browser_state()
    except Exception:
        state = {"url": None, "title": None}
    state["obscura_url"] = "http://127.0.0.1:9222" if running else None
    state["obscura_enabled"] = bool(binary and running)
    return state


@router.post("/navigate")
def browser_navigate(body: NavigateRequest) -> dict:
    binary = _obscura_binary()
    if not binary:
        return JSONResponse(
            status_code=501,
            content={"success": False, "error": "Obscura is niet geïnstalleerd"},
        )
    try:
        completed = subprocess.run(
            [binary, "fetch", body.url, "--quiet"],
            capture_output=True,
            text=True,
            timeout=45,
            check=False,
        )
        if completed.returncode != 0:
            error = (
                completed.stderr or completed.stdout or "Navigeren mislukt"
            ).strip()
            return JSONResponse(
                status_code=502,
                content={"success": False, "error": error[:1000]},
            )
        import re
        match = re.search(r"<title[^>]*>(.*?)</title>", completed.stdout, re.I | re.S)
        title = re.sub(r"\s+", " ", match.group(1)).strip() if match else None
        return {
            "success": True,
            "content": completed.stdout[:2000],
            "metadata": {
                "url": body.url,
                "title": title,
                "engine": "obscura",
            },
        }
    except Exception as exc:
        return JSONResponse(
            status_code=500, content={"success": False, "error": str(exc)}
        )


@router.post("/screenshot")
def browser_screenshot(body: ScreenshotRequest) -> dict:
    binary = _obscura_binary()
    if not binary:
        return JSONResponse(
            status_code=501,
            content={"success": False, "error": "Obscura is niet geïnstalleerd"},
        )
    try:
        suffix = ".png"
        fd, path = tempfile.mkstemp(prefix="jarvis-browser-", suffix=suffix)
        os.close(fd)
        try:
            completed = subprocess.run(
                [
                    binary,
                    "fetch",
                    body.url or "about:blank",
                    "--screenshot",
                    path,
                    "--quiet",
                ],
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            if completed.returncode != 0:
                error = (
                    completed.stderr or completed.stdout or "Screenshot mislukt"
                ).strip()
                return JSONResponse(
                    status_code=502,
                    content={"success": False, "error": error[:1000]},
                )
            import base64
            data = base64.b64encode(Path(path).read_bytes()).decode("ascii")
            return {
                "success": True,
                "metadata": {"screenshot_base64": data, "engine": "obscura"},
                "content": "Screenshot gemaakt",
            }
        finally:
            Path(path).unlink(missing_ok=True)
    except Exception as exc:
        return JSONResponse(
            status_code=500, content={"success": False, "error": str(exc)}
        )
