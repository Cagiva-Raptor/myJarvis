"""ScreenAgent: observe, plan, gate, act and log.

Ties the screen modules together for the tool, the HTTP routes and MCP.
"""

from __future__ import annotations

import time
from typing import Any, Dict, List, Optional, Sequence

from myjarvis.screen import app_notes, desktop, telemetry
from myjarvis.screen.capture import Frame, ScreenCapture
from myjarvis.screen.commands import Command, LineStream, Parsed, Rejected, parse_line
from myjarvis.screen.decisions import Answer, Question, default_decider
from myjarvis.screen.instant import InstantError, Intent, match, plan
from myjarvis.screen.safety import Mode, SafetyGate, get_safety_gate


class ScreenAgent:
    def __init__(self, gate: Optional[SafetyGate] = None, capture: Optional[ScreenCapture] = None) -> None:
        self.gate = gate or get_safety_gate()
        self.capture = capture or ScreenCapture()
        self._last_scroll: Optional[tuple[float, int, int]] = None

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
        verdict = self.gate.check(parsed, confirmed=confirmed)
        if verdict.action == "dry_run":
            return {"line": parsed.raw, "status": "dry_run", "reason": verdict.reason}, False
        if verdict.action == "confirm":
            return {"line": parsed.raw, "status": "needs_confirmation", "reason": verdict.reason}, False
        if verdict.action == "deny":
            return {"line": parsed.raw, "status": "denied", "reason": verdict.reason}, False
        try:
            output = desktop.execute_command(parsed)
            if parsed.verb == "scroll":
                self._last_scroll = (time.time(), parsed.args.get("dx", 0), parsed.args.get("dy", 0))
            return {"line": parsed.raw, "status": "done", "result": output}, True
        except Exception as exc:  # noqa: BLE001
            return {"line": parsed.raw, "status": "error", "reason": str(exc)}, False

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

    def stop(self) -> Dict[str, Any]:
        self.gate.stop()
        return {"ok": True, "stopped": True, "mode": self.gate.mode.value}

    def reset(self) -> Dict[str, Any]:
        self.gate.reset()
        return {"ok": True, "stopped": False, "mode": self.gate.mode.value}

    def status(self) -> Dict[str, Any]:
        return {
            "mode": self.gate.mode.value,
            "stopped": self.gate.stopped,
            "private_capture": self.capture.private,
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


__all__ = ["ScreenAgent"]
