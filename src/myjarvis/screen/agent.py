"""ScreenAgent: observe, plan, gate, act and log.

Ties the screen modules together for the tool, the HTTP routes and MCP.
"""

from __future__ import annotations

import threading
import time
import uuid
from collections import OrderedDict
from typing import Any, Dict, List, Optional, Sequence, Tuple

from myjarvis.screen import app_notes, desktop, telemetry
from myjarvis.screen.capture import Frame, ScreenCapture
from myjarvis.screen.commands import LineStream, Parsed, Rejected, parse_line
from myjarvis.screen.decisions import Answer, Question, default_decider
from myjarvis.screen.instant import InstantError, match, plan
from myjarvis.screen.safety import Mode, SafetyGate, get_safety_gate


class ScreenAgent:
    def __init__(self, gate: Optional[SafetyGate] = None, capture: Optional[ScreenCapture] = None, tts: Any = None) -> None:
        self.gate = gate or get_safety_gate()
        self.capture = capture or ScreenCapture()
        self._last_scroll: Optional[tuple[float, int, int]] = None
        self.background_target: Optional[str] = None
        self.input_pause_seconds: float = 2.0
        self._last_user_input: Optional[float] = None
        self.tts = tts
        self._speak_callback: Optional[Any] = None

    def set_speak_callback(self, callback: Any) -> None:
        self._speak_callback = callback

    def speak(self, text: str, *, language: Optional[str] = None) -> Dict[str, Any]:
        """Synthesize a spoken reply. Returns a local audio URL the chat UI
        plays through an <audio> element."""
        text = (text or "").strip()
        if not text:
            return {"ok": False, "reason": "empty text"}
        if self._speak_callback is not None:
            try:
                self._speak_callback(text)
                return {"ok": True, "spoken": True, "via": "callback"}
            except Exception as exc:  # noqa: BLE001
                return {"ok": False, "reason": str(exc)}
        if self.tts is not None:
            try:
                try:
                    result = self.tts.synthesize(text, output_format="wav", language=language)
                except TypeError:
                    result = self.tts.synthesize(text)
                audio = getattr(result, "audio", b"") or b""
                if not audio:
                    return {"ok": False, "reason": "TTS returned no audio"}
                mime = "audio/" + (getattr(result, "format", "wav") or "wav")
                token = _remember_audio(audio, mime)
                return {
                    "ok": True,
                    "spoken": True,
                    "audio_bytes": len(audio),
                    "audio_url": f"/v1/screen/audio/{token}",
                    "mime": mime,
                    "via": "tts",
                }
            except Exception as exc:  # noqa: BLE001
                return {"ok": False, "reason": str(exc)}
        return {"ok": False, "reason": "no TTS backend configured"}

    # -- observation -----------------------------------------------------
    def observe(self, *, include_image: bool = False, force: bool = True) -> Dict[str, Any]:
        t0 = time.perf_counter()
        frame: Optional[Frame] = None
        error = ""
        try:
            frame = self.capture.capture(force=force)
        except Exception as exc:  # noqa: BLE001
            error = str(exc)
        observation_ms = (time.perf_counter() - t0) * 1000
        pointer = None
        try:
            pointer = desktop.pointer_position()
        except Exception:
            pass
        app = desktop.front_app() if desktop.is_macos() else ""
        data: Dict[str, Any] = {
            "ok": frame is not None and not error,
            "mode": self.gate.mode.value,
            "pointer": list(pointer) if pointer else None,
            "front_app": app,
            "notes": app_notes.get_notes(app) if app else "",
            "observation_ms": round(observation_ms, 2),
        }
        if error:
            data["error"] = error
        if frame is not None:
            data["frame"] = frame.metadata(include_image=include_image)
        return data

    # -- acting ----------------------------------------------------------
    def _execute_parsed(
        self, parsed: Parsed, *, confirmed: bool = False
    ) -> tuple[Dict[str, Any], bool]:
        """Run one parsed command through the gate. Returns (result, executed)."""
        if isinstance(parsed, Rejected):
            return {"line": parsed.raw, "status": "rejected", "reason": parsed.reason}, False
        if self.is_input_paused():
            return {"line": parsed.raw, "status": "paused", "reason": "Paused: recent user input detected."}, False
        verdict = self.gate.check(parsed, confirmed=confirmed)
        if verdict.action == "dry_run":
            return {"line": parsed.raw, "status": "dry_run", "reason": verdict.reason}, False
        if verdict.action == "confirm":
            return {"line": parsed.raw, "status": "needs_confirmation", "reason": verdict.reason}, False
        if verdict.action == "deny":
            return {"line": parsed.raw, "status": "denied", "reason": verdict.reason}, False
        # Pilot safety rules: never act in banking/payment/password apps, never
        # type into a password field, and ask first before risky clicks.
        try:
            from myjarvis.screen import pilot_rules

            app_name = ""
            if desktop.is_macos():
                try:
                    app_name = desktop.front_app() or ""
                except Exception:
                    app_name = ""
            password_field = False
            if parsed.verb == "type" and desktop.is_macos():
                try:
                    password_field = bool(desktop.is_password_field_focused())
                except Exception:
                    password_field = False
            decision = pilot_rules.check_command(
                parsed.verb,
                parsed.args,
                app=app_name,
                password_field=password_field,
                confirmed=confirmed,
            )
            if decision.action == "deny":
                return {
                    "line": parsed.raw,
                    "status": "denied",
                    "reason": decision.reason,
                }, False
            if decision.action == "confirm":
                return {
                    "line": parsed.raw,
                    "status": "needs_confirmation",
                    "reason": decision.reason,
                }, False
        except Exception:
            pass
        # Background mode: act in the target app without leaving the mouse
        # where it was. Save the pointer, (optionally) activate the target
        # app, run the command, then restore the pointer.
        saved_pointer = None
        background = self.gate.mode is Mode.BACKGROUND
        if background:
            try:
                saved_pointer = desktop.pointer_position()
            except Exception:
                saved_pointer = None
            if self.background_target:
                try:
                    desktop.activate_app(self.background_target)
                except Exception:
                    pass
        try:
            output = desktop.execute_command(parsed)
            if parsed.verb == "scroll":
                self._last_scroll = (time.time(), parsed.args.get("dx", 0), parsed.args.get("dy", 0))
            return {"line": parsed.raw, "status": "done", "result": output}, True
        except Exception as exc:  # noqa: BLE001
            return {"line": parsed.raw, "status": "error", "reason": str(exc)}, False
        finally:
            if background and saved_pointer is not None:
                try:
                    desktop.move(saved_pointer[0], saved_pointer[1])
                except Exception:
                    pass

    def run_lines(
        self,
        lines: Sequence[str],
        *,
        confirmed: bool = False,
        mode: Optional[str] = None,
        log: bool = True,
        verify: bool = False,
    ) -> Dict[str, Any]:
        if mode:
            self.gate.set_mode(mode)
        t0 = time.perf_counter()
        before = None
        if verify:
            try:
                before = self.capture.capture(force=True)
            except Exception:
                before = None
        results: List[Dict[str, Any]] = []
        executed = 0
        for raw in lines:
            parsed = parse_line(str(raw))
            if parsed is None:
                results.append({"line": str(raw), "status": "ignored"})
                continue
            result, did_run = self._execute_parsed(parsed, confirmed=confirmed)
            results.append(result)
            if did_run:
                executed += 1
        dispatch_ms = (time.perf_counter() - t0) * 1000
        changed: Optional[bool] = None
        if verify and executed:
            try:
                after = self.capture.capture(force=True)
                if before is not None and after is not None:
                    from myjarvis.screen.capture import _mean_diff

                    changed = _mean_diff(before.thumbnail, after.thumbnail) >= 0.5
            except Exception:
                changed = None
        ok = all(r["status"] in ("done", "ignored", "dry_run") for r in results)
        if log:
            telemetry.log_turn(
                {
                    "mode": self.gate.mode.value,
                    "lines": [r["line"] for r in results],
                    "ok": ok,
                    "dispatch_ms": dispatch_ms,
                }
            )
        out: Dict[str, Any] = {
            "ok": ok,
            "mode": self.gate.mode.value,
            "executed": executed,
            "results": results,
            "dispatch_ms": round(dispatch_ms, 2),
        }
        if changed is not None:
            out["screen_changed"] = changed
        return out

    def run_stream(
        self,
        chunks: Any,
        *,
        confirmed: bool = False,
        mode: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Execute command lines as soon as their newline arrives in a stream."""
        if mode:
            self.gate.set_mode(mode)
        stream = LineStream()
        results: List[Dict[str, Any]] = []
        executed = 0
        t0 = time.perf_counter()
        for chunk in chunks:
            for parsed in stream.feed(str(chunk)):
                result, did_run = self._execute_parsed(parsed, confirmed=confirmed)
                results.append(result)
                if did_run:
                    executed += 1
        for parsed in stream.flush():
            result, did_run = self._execute_parsed(parsed, confirmed=confirmed)
            results.append(result)
            if did_run:
                executed += 1
        dispatch_ms = (time.perf_counter() - t0) * 1000
        ok = all(r["status"] in ("done", "ignored", "dry_run") for r in results)
        telemetry.log_turn(
            {
                "mode": self.gate.mode.value,
                "lines": [r["line"] for r in results],
                "ok": ok,
                "dispatch_ms": dispatch_ms,
            }
        )
        return {
            "ok": ok,
            "mode": self.gate.mode.value,
            "executed": executed,
            "results": results,
            "dispatch_ms": round(dispatch_ms, 2),
        }

    def run_instant(
        self,
        text: str,
        *,
        confirmed: bool = False,
        mode: Optional[str] = None,
        app: Optional[str] = None,
    ) -> Dict[str, Any]:
        if mode:
            self.gate.set_mode(mode)
        t0 = time.perf_counter()
        intent = match(
            text,
            last_scroll=self._last_scroll,
            now=time.time(),
            platform="macos" if desktop.is_macos() else None,
            app=app,
        )
        if intent is None:
            return {"matched": False, "text": text}
        width, height = 1, 1
        pointer = None
        try:
            frame = self.capture.capture(force=True)
            if frame is not None and frame.width > 0 and frame.height > 0:
                width, height = frame.width, frame.height
        except Exception:
            pass
        try:
            pointer = desktop.pointer_position()
        except Exception:
            pointer = None
        try:
            lines = plan(intent, width, height, pointer)
        except InstantError as exc:
            return {"matched": True, "ok": False, "text": text, "error": str(exc)}
        inference_ms = (time.perf_counter() - t0) * 1000
        result = self.run_lines(lines, confirmed=confirmed, log=False)
        telemetry.log_turn(
            {
                "mode": self.gate.mode.value,
                "text": text,
                "lines": lines,
                "ok": result["ok"],
                "inference_ms": inference_ms,
                "dispatch_ms": result.get("dispatch_ms", 0),
            }
        )
        result.update({"matched": True, "text": text, "intent": intent.kind, "lines": lines})
        return result

    # -- modes / stop ----------------------------------------------------
    def set_mode(self, mode: str) -> Dict[str, Any]:
        new = self.gate.set_mode(mode)
        return {"ok": True, "mode": new.value}

    def find(self, description: str) -> Dict[str, Any]:
        """Find a UI element by description via the accessibility tree."""
        bounds = desktop.find_by_description(description) if desktop.is_macos() else None
        if bounds is None:
            return {"ok": False, "description": description, "found": False}
        x, y, w, h = bounds
        return {
            "ok": True,
            "description": description,
            "found": True,
            "bounds": [x, y, w, h],
            "center": [x + w // 2, y + h // 2],
        }

    def set_background_target(self, app: Optional[str]) -> Dict[str, Any]:
        app = (app or "").strip() or None
        self.background_target = app
        return {"ok": True, "background_target": self.background_target}

    def note_user_input(self, now: Optional[float] = None) -> None:
        import time as _t

        self._last_user_input = now if now is not None else _t.time()

    def is_input_paused(self, now: Optional[float] = None) -> bool:
        import time as _t

        if self._last_user_input is None:
            return False
        ts = now if now is not None else _t.time()
        return (ts - self._last_user_input) < self.input_pause_seconds

    def stop(self) -> Dict[str, Any]:
        self.gate.stop()
        return {"ok": True, "stopped": True, "mode": self.gate.mode.value}

    def reset(self) -> Dict[str, Any]:
        self.gate.reset()
        return {"ok": True, "stopped": False, "mode": self.gate.mode.value}

    def escape(self, now: Optional[float] = None) -> Dict[str, Any]:
        stopped = self.gate.register_escape(now)
        return {"ok": True, "stopped": self.gate.stopped, "double_escape": stopped}

    def status(self) -> Dict[str, Any]:
        return {
            "mode": self.gate.mode.value,
            "stopped": self.gate.stopped,
            "private_capture": self.capture.private,
            "background_target": self.background_target,
            "macos": desktop.is_macos(),
        }

    # -- decisions -------------------------------------------------------
    def decide(
        self,
        questions: Sequence[Question],
        *,
        text: str = "",
        decider: Any = None,
    ) -> List[Answer]:
        return (decider or default_decider()).decide(questions, text=text)


_AUDIO_CACHE: "OrderedDict[str, Tuple[bytes, str]]" = OrderedDict()
_AUDIO_CACHE_LOCK = threading.Lock()
_AUDIO_CACHE_MAX = 8


def _remember_audio(audio: bytes, mime: str) -> str:
    token = uuid.uuid4().hex
    with _AUDIO_CACHE_LOCK:
        _AUDIO_CACHE[token] = (audio, mime)
        while len(_AUDIO_CACHE) > _AUDIO_CACHE_MAX:
            _AUDIO_CACHE.popitem(last=False)
    return token


def get_audio(token: str) -> Optional[Tuple[bytes, str]]:
    with _AUDIO_CACHE_LOCK:
        return _AUDIO_CACHE.get(token)


_DEFAULT_AGENT = None
_DEFAULT_AGENT_LOCK = None


def get_default_agent() -> "ScreenAgent":
    global _DEFAULT_AGENT
    import threading

    if _DEFAULT_AGENT is None:
        # thread-safe lazy init
        global _DEFAULT_AGENT_LOCK
        if _DEFAULT_AGENT_LOCK is None:
            _DEFAULT_AGENT_LOCK = threading.Lock()
        with _DEFAULT_AGENT_LOCK:
            if _DEFAULT_AGENT is None:
                _DEFAULT_AGENT = ScreenAgent()
                # Wire a TTS backend for spoken replies when available.
                try:
                    from myjarvis.speech._tts_discovery import get_tts_backend

                    tts = get_tts_backend()
                    if tts is not None:
                        _DEFAULT_AGENT.tts = tts
                except Exception:
                    pass
    return _DEFAULT_AGENT


__all__ = ["ScreenAgent", "get_default_agent", "get_audio"]
