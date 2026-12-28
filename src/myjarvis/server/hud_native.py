"""Bridge for the native macOS always-on-top HUD helper.

The browser UI can open the HUD in a small native window instead of a browser
popup. A browser popup cannot stay above other applications, while the native
HUD helper uses a floating NSPanel. The helper talks to this backend for its
open/closed state and for forwarding orb clicks to the main browser window.
"""

from __future__ import annotations

import json
import logging
import math
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Query, Request, Response
from pydantic import BaseModel, Field

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/hud/native", tags=["hud"])


class HudOpenRequest(BaseModel):
    x: Optional[float] = None
    y: Optional[float] = None
    width: Optional[float] = None
    height: Optional[float] = None
    settings: Optional[Dict[str, Any]] = None
    session_token: Optional[str] = None


class HudStateRequest(BaseModel):
    running: bool
    pid: Optional[int] = None
    remote: bool = False
    confirmed: bool = True
    page: bool = False
    page_id: Optional[str] = Field(default=None, max_length=80)


class HudEventRequest(BaseModel):
    type: str = Field(max_length=40)


class _NativeHudState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.running = False
        self.pid: Optional[int] = None
        self.remote = False
        self.confirmed = True
        self.last_seen = 0.0
        self.page_id: Optional[str] = None
        self.page_last_seen = 0.0
        self.revoked_pages: List[str] = []
        self.seq = 0
        self.events: List[Dict[str, Any]] = []


_state = _NativeHudState()


def _helper_candidates() -> List[Path]:
    candidates: List[Path] = []
    override = os.environ.get("MYJARVIS_HUD_APP", "").strip()
    if override:
        path = Path(override).expanduser()
        if path.suffix == ".app":
            path = path / "Contents" / "MacOS" / "JarvisHUD"
        candidates.append(path)
    home = Path.home()
    for app in (
        home / "Applications" / "JarvisHUD.app",
        home / ".myjarvis" / "apps" / "JarvisHUD.app",
        Path(__file__).resolve().parents[3] / "build" / "JarvisHUD.app",
    ):
        candidates.append(app / "Contents" / "MacOS" / "JarvisHUD")
    return candidates


def _resolve_helper() -> Optional[Path]:
    if sys.platform != "darwin":
        return None
    for candidate in _helper_candidates():
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate
    return None


def _pid_alive(pid: Optional[int]) -> bool:
    if not pid or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


REMOTE_HUD_TIMEOUT_SECONDS = 16.0
# A native HUD window reports itself every 2 s from its page. Without a fresh
# report the window is gone, even when a stale helper still posts heartbeats.
PAGE_HUD_TIMEOUT_SECONDS = 8.0


def _current_status() -> Dict[str, Any]:
    now = time.time()
    with _state.lock:
        if _state.running:
            if _state.remote or _state.pid is None:
                # A helper on another machine (Windows) cannot be checked here.
                # Only the open HUD page proves that its window is visible.
                if (
                    _state.page_id is None
                    or now - _state.page_last_seen > PAGE_HUD_TIMEOUT_SECONDS
                ):
                    _state.running = False
                    _state.pid = None
            elif not _pid_alive(_state.pid):
                _state.running = False
                _state.pid = None
        return {
            "available": _resolve_helper() is not None,
            "running": _state.running,
            "remote": _state.remote,
            "confirmed": _state.confirmed,
            "seq": _state.seq,
        }


@router.get("/status")
async def native_hud_status() -> Dict[str, Any]:
    return _current_status()


@router.get("/windows-installer.ps1")
async def windows_hud_installer() -> Response:
    script_path = (
        Path(__file__).resolve().parents[3]
        / "scripts"
        / "hud"
        / "windows"
        / "Install-JarvisHUD.ps1"
    )
    if not script_path.is_file():
        return Response(status_code=404, content="Installer script not found")
    return Response(
        content=script_path.read_text(encoding="utf-8"),
        media_type="text/plain; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="Install-JarvisHUD.ps1"'},
    )


@router.get("/windows-app.zip")
async def windows_hud_app() -> Response:
    zip_path = Path(__file__).resolve().parents[3] / "build" / "JarvisHUD-win64.zip"
    if not zip_path.is_file():
        return Response(status_code=404, content="Windows HUD app is not built")
    return Response(
        content=zip_path.read_bytes(),
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="JarvisHUD-win64.zip"'},
    )


@router.get("/macos-installer.sh")
async def macos_hud_installer() -> Response:
    hud_dir = Path(__file__).resolve().parents[3] / "scripts" / "hud"
    swift_path = hud_dir / "JarvisHUD.swift"
    plist_path = hud_dir / "Info.plist"
    if not swift_path.is_file() or not plist_path.is_file():
        return Response(status_code=404, content="HUD source files not found")
    swift_src = swift_path.read_text(encoding="utf-8")
    plist_src = plist_path.read_text(encoding="utf-8")
    # Self-contained installer: embeds the Swift source and Info.plist so the
    # user only needs to download and run one file (like the Windows installer).
    script = (
        "#!/usr/bin/env bash\n"
        "# Install the native macOS HUD helper (floating NSPanel + WKWebView).\n"
        "set -euo pipefail\n\n"
        'APP="${1:-$HOME/Applications/JarvisHUD.app}"\n'
        'BIN="$APP/Contents/MacOS/JarvisHUD"\n'
        'mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"\n'
        'TMPDIR="$(mktemp -d)"\n'
        'trap \'rm -rf "$TMPDIR"\' EXIT\n'
        'cat > "$TMPDIR/JarvisHUD.swift" <<\'__JARVIS_SWIFT_EOF__\'\n'
        + swift_src
        + "\n__JARVIS_SWIFT_EOF__\n"
        'cat > "$APP/Contents/Info.plist" <<\'__JARVIS_PLIST_EOF__\'\n'
        + plist_src
        + "\n__JARVIS_PLIST_EOF__\n"
        'swiftc -O -swift-version 5 "$TMPDIR/JarvisHUD.swift" -o "$BIN" -framework Cocoa -framework WebKit\n'
        'chmod +x "$BIN"\n'
        'codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true\n'
        'echo "Built $APP"\n'
    )
    return Response(
        content=script,
        media_type="text/plain; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="Install-JarvisHUD.sh"'},
    )



async def open_native_hud(req: HudOpenRequest, request: Request) -> Dict[str, Any]:
    helper = _resolve_helper()
    if helper is None:
        return {"opened": False, "available": False}
    with _state.lock:
        if _state.running and not _state.remote and _pid_alive(_state.pid):
            return {"opened": True, "available": True}

    base = str(request.base_url).rstrip("/")
    settings_path: Optional[str] = None
    try:
        if req.settings is not None:
            fd, settings_path = tempfile.mkstemp(prefix="jarvis-hud-", suffix=".json")
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(req.settings, handle)
            os.chmod(settings_path, 0o600)
        cmd = [str(helper), "--api-base", base, "--url", f"{base}/hud?native=1"]
        if req.session_token:
            cmd.extend(["--session-token", req.session_token])
        if settings_path:
            cmd.extend(["--settings-file", settings_path])
        for field in ("x", "y", "width", "height"):
            value = getattr(req, field)
            if value is not None and math.isfinite(value):
                cmd.extend([f"--{field}", f"{value:.1f}"])
        process = subprocess.Popen(
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
    except Exception as exc:  # noqa: BLE001 — fall back to a browser popup
        logger.warning("Could not launch native HUD helper: %s", exc)
        if settings_path:
            try:
                os.unlink(settings_path)
            except OSError:
                pass
        return {"opened": False, "available": True, "reason": str(exc)}

    with _state.lock:
        _state.running = True
        _state.pid = process.pid
        _state.remote = False
        _state.confirmed = True
        _state.last_seen = time.time()
        _state.seq = 0
        _state.events = []
    return {"opened": True, "available": True}


@router.post("/state")
async def set_native_hud_state(req: HudStateRequest) -> Dict[str, Any]:
    closed = False
    with _state.lock:
        now = time.time()
        prev = (_state.running, _state.remote, _state.pid, _state.page_id)
        if req.page:
            page_id = (req.page_id or "").strip()
            if not page_id or page_id in _state.revoked_pages:
                closed = True
            elif _state.page_id is not None and _state.page_id != page_id:
                closed = True
            else:
                _state.page_id = page_id
                _state.page_last_seen = now
                _state.running = True
                _state.confirmed = True
                _state.last_seen = now
        else:
            _state.running = bool(req.running)
            _state.remote = bool(req.remote)
            _state.confirmed = bool(req.confirmed)
            _state.last_seen = now
            if req.running:
                _state.pid = req.pid
            else:
                _state.pid = None
                _state.events = []
        new = (_state.running, _state.remote, _state.pid, _state.page_id)
        if new != prev:
            logger.info(
                "native hud state running=%s remote=%s pid=%s page=%s closed=%s",
                new[0], new[1], new[2], bool(new[3]), closed,
            )
    return {"ok": True, "running": req.running, "confirmed": req.confirmed, "closed": closed}


@router.post("/events")
async def push_native_hud_event(req: HudEventRequest) -> Dict[str, Any]:
    event_type = req.type.strip()
    if not event_type:
        return {"ok": False}
    with _state.lock:
        _state.last_seen = time.time()
        _state.seq += 1
        _state.events.append({"seq": _state.seq, "type": event_type})
        if len(_state.events) > 100:
            _state.events = _state.events[-100:]
        seq = _state.seq
    return {"ok": True, "seq": seq}


@router.post("/close")
async def close_native_hud() -> Dict[str, Any]:
    """Stop the native HUD helper if it is running on this machine."""
    pid: Optional[int] = None
    kill = False
    with _state.lock:
        pid = _state.pid
        kill = pid is not None and not _state.remote
        if _state.page_id is not None:
            _state.revoked_pages.append(_state.page_id)
            if len(_state.revoked_pages) > 32:
                _state.revoked_pages = _state.revoked_pages[-32:]
        _state.page_id = None
        _state.page_last_seen = 0.0
        _state.running = False
        _state.pid = None
        _state.remote = False
        _state.confirmed = False
        _state.events = []
        _state.seq = 0
    if kill and pid is not None:
        try:
            os.kill(pid, signal.SIGTERM)
        except (OSError, ProcessLookupError):
            pass
    return {"ok": True, "running": False}


@router.get("/events")
async def get_native_hud_events(since: int = Query(0, ge=0)) -> Dict[str, Any]:
    with _state.lock:
        events = [event for event in _state.events if event["seq"] > since]
        return {"seq": _state.seq, "events": events}
