"""Router and background runner for reminders and scheduled batches."""

from __future__ import annotations

import json
import logging
import re
import threading
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from myjarvis.routines import RoutineStore, _iso_now, parse_reminder_json

logger = logging.getLogger(__name__)

_TICK_SECONDS = 30
_RUN_TIMEOUT = 300


def _store() -> RoutineStore:
    return RoutineStore()


class ReminderPayload(BaseModel):
    text: str = ""
    due_at: Optional[str] = None
    conversation_id: str = ""


class ReminderPatch(BaseModel):
    text: Optional[str] = None
    due_at: Optional[str] = None
    status: Optional[str] = None


class ExtractPayload(BaseModel):
    messages: List[Dict[str, Any]] = Field(default_factory=list)
    conversation_id: str = ""


class BatchPayload(BaseModel):
    name: str = ""
    prompt: str = ""
    cron: str = ""
    enabled: bool = True


class BatchPatch(BaseModel):
    name: Optional[str] = None
    prompt: Optional[str] = None
    cron: Optional[str] = None
    enabled: Optional[bool] = None


def _is_rate_limit(exc: Exception) -> bool:
    text = str(exc).lower()
    return "429" in text or "rate limit" in text or "too many requests" in text


def _github_get(url: str, timeout: int = 15) -> Any:
    """Fetch a public GitHub API URL without a token."""
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": "myJarvis-repo-watch",
            "Accept": "application/vnd.github+json",
        },
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:  # nosec B310 - https
        return json.loads(response.read().decode("utf-8"))


def _github_updates(prompt: str, days: int = 4) -> str:
    """Summarise recent commits and releases for the repos linked in *prompt*."""
    repos: List[str] = []
    for match in re.finditer(r"https://github\.com/([\w.-]+)/([\w.-]+)", prompt):
        repo = f"{match.group(1)}/{match.group(2).rstrip('.')}"
        if repo not in repos:
            repos.append(repo)
    if not repos:
        return "Geen repo's gevonden in de opdracht."

    since = datetime.now(timezone.utc) - timedelta(days=days)
    since_iso = since.strftime("%Y-%m-%dT%H:%M:%SZ")
    lines: List[str] = []
    for repo in repos:
        lines.append(f"## {repo}")
        found = 0
        try:
            releases = _github_get(
                f"https://api.github.com/repos/{repo}/releases?per_page=5"
            )
            for rel in releases if isinstance(releases, list) else []:
                published = str(rel.get("published_at") or "")
                if published and published >= since_iso:
                    title = str(rel.get("name") or rel.get("tag_name") or "").strip()
                    lines.append(f"- release {published[:10]}: {title[:140]}")
                    found += 1
        except Exception as exc:  # noqa: BLE001 - keep checking other repos
            lines.append(f"- releases ophalen mislukt: {exc}")
        try:
            commits = _github_get(
                f"https://api.github.com/repos/{repo}/commits"
                f"?per_page=10&since={urllib.parse.quote(since_iso)}"
            )
            for item in commits if isinstance(commits, list) else []:
                commit = item.get("commit") or {}
                message = str(commit.get("message") or "").splitlines()
                title = message[0].strip() if message else ""
                date = str((commit.get("committer") or {}).get("date") or "")
                if title:
                    lines.append(f"- commit {date[:10]}: {title[:140]}")
                    found += 1
        except Exception as exc:  # noqa: BLE001 - keep checking other repos
            lines.append(f"- commits ophalen mislukt: {exc}")
        if found == 0:
            lines.append(f"- Geen nieuwe commits of releases in de laatste {days} dagen.")
    return "\n".join(lines)


def _expand_prompt(prompt: str) -> str:
    """Fill the ``{{github_updates}}`` placeholder from the public GitHub API."""
    if "{{github_updates}}" not in prompt:
        return prompt
    try:
        return prompt.replace("{{github_updates}}", _github_updates(prompt))
    except Exception as exc:  # noqa: BLE001 - a failed fetch never kills the batch
        logger.warning("GitHub update fetch failed: %s", exc)
        return prompt.replace("{{github_updates}}", f"Ophalen mislukt: {exc}")


def _ask_model(prompt: str, port: int, model: str, timeout: int) -> str:
    body = json.dumps(
        {
            "model": model,
            "stream": False,
            "memory_context": False,
            "messages": [{"role": "user", "content": prompt}],
        }
    ).encode("utf-8")
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/v1/chat/completions",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:  # nosec B310 - loopback
            payload = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            body = exc.read().decode("utf-8", errors="replace")
            parsed = json.loads(body) if body else {}
            detail = str(parsed.get("detail") or parsed.get("error") or body)
        except Exception:  # noqa: BLE001
            detail = str(exc)
        raise RuntimeError(detail or str(exc)) from exc
    choices = payload.get("choices") or []
    if not choices:
        return ""
    return str((choices[0].get("message") or {}).get("content") or "")


def ask_local_server(
    prompt: str,
    port: int,
    model: str,
    timeout: int = _RUN_TIMEOUT,
    fallbacks: tuple[str, ...] = (),
) -> str:
    """Run one agent turn against this server and return the reply text.

    On a rate-limit error (HTTP 429) the remaining models are tried in order,
    so a scheduled batch is not lost when the main chat model is throttled.
    """
    prompt = _expand_prompt(prompt)
    models: List[str] = []
    for name in (model, *fallbacks):
        name = (name or "").strip()
        if name and name not in models:
            models.append(name)
    if not models:
        models = ["gpt-4o"]
    for index, active in enumerate(models):
        try:
            return _ask_model(prompt, port, active, timeout)
        except Exception as exc:  # noqa: BLE001
            has_next = index + 1 < len(models)
            if not has_next or not _is_rate_limit(exc):
                raise
            logger.warning(
                "Batch model %r is rate-limited; retrying with %r",
                active,
                models[index + 1],
            )
    return ""


class RoutineRunner:
    """Runs due batches in a background thread."""

    def __init__(self, app: Any) -> None:
        self._app = app
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._busy = threading.Event()

    # -- lifecycle -----------------------------------------------------------

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(
            target=self._loop, daemon=True, name="routine-runner"
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _loop(self) -> None:
        # Small delay so startup stays responsive.
        if self._stop.wait(5):
            return
        while not self._stop.is_set():
            try:
                self.run_due()
            except Exception:  # noqa: BLE001 - never kill the loop
                logger.debug("Routine runner tick failed", exc_info=True)
            if self._stop.wait(_TICK_SECONDS):
                return

    # -- work ----------------------------------------------------------------

    def _server_settings(self) -> tuple[int, str, tuple[str, ...]]:
        """Port, batch model and 429 fallbacks for scheduled batches.

        ``server.batch_model`` decouples batches from the chat model. When it
        is empty the chat model is used. Rate-limit fallbacks come from the
        configured fallback model and model ladder, then the chat model.
        """
        config = getattr(self._app.state, "config", None)
        server = getattr(config, "server", None)
        intelligence = getattr(config, "intelligence", None)
        port = int(getattr(server, "port", 8000) or 8000)
        model = str(getattr(server, "model", "") or "gpt-4o")
        batch_model = str(getattr(server, "batch_model", "") or "").strip()
        primary = batch_model or model
        fallbacks: List[str] = []
        fallback = str(getattr(intelligence, "fallback_model", "") or "").strip()
        if fallback:
            fallbacks.append(fallback)
        for name in str(getattr(intelligence, "model_ladder", "") or "").split(","):
            name = name.strip()
            if name:
                fallbacks.append(name)
        if primary != model:
            fallbacks.append(model)
        return port, primary, tuple(fallbacks)

    def run_due(self) -> None:
        if self._busy.is_set():
            return
        store = _store()
        due = store.due_batches()
        if not due:
            return

        self._busy.set()
        try:
            port, model, fallbacks = self._server_settings()
            for batch in due:
                if self._stop.is_set():
                    return
                started = _iso_now()
                try:
                    result = ask_local_server(
                        batch["prompt"], port, model, fallbacks=fallbacks
                    )
                    store.record_run(
                        batch["id"], result, bool(result.strip()), started_at=started
                    )
                    logger.info("Batch '%s' finished (%d chars)", batch["name"], len(result))
                except Exception as exc:  # noqa: BLE001 - record and continue
                    store.record_run(
                        batch["id"], "", False, error=str(exc), started_at=started
                    )
                    logger.warning("Batch '%s' failed: %s", batch["name"], exc)
        finally:
            self._busy.clear()

    def run_batch_now(self, batch: Dict[str, Any]) -> Dict[str, Any]:
        """Run one batch and return its stored result."""
        port, model, fallbacks = self._server_settings()
        started = _iso_now()
        try:
            result = ask_local_server(
                batch["prompt"], port, model, fallbacks=fallbacks
            )
            success = bool(result.strip())
            error = ""
        except Exception as exc:  # noqa: BLE001
            result, success, error = "", False, str(exc)
        _store().record_run(
            batch["id"], result, success, error=error, started_at=started
        )
        return {"success": success, "result": result, "error": error}


def create_routines_router() -> APIRouter:
    router = APIRouter(tags=["routines"])

    # -- reminders -----------------------------------------------------------

    @router.get("/v1/reminders")
    async def list_reminders(include_done: bool = False):
        return {"reminders": _store().list_reminders(include_done=include_done)}

    @router.post("/v1/reminders")
    async def create_reminder(payload: ReminderPayload):
        try:
            reminder = _store().add_reminder(
                payload.text,
                due_at=payload.due_at,
                source="manual",
                conversation_id=payload.conversation_id,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"reminder": reminder}

    @router.patch("/v1/reminders/{reminder_id}")
    async def patch_reminder(reminder_id: str, payload: ReminderPatch):
        reminder = _store().update_reminder(
            reminder_id,
            status=payload.status,
            text=payload.text,
            due_at=payload.due_at,
        )
        if reminder is None:
            raise HTTPException(status_code=404, detail="Reminder not found")
        return {"reminder": reminder}

    @router.delete("/v1/reminders/{reminder_id}")
    async def delete_reminder(reminder_id: str):
        if not _store().delete_reminder(reminder_id):
            raise HTTPException(status_code=404, detail="Reminder not found")
        return {"deleted": reminder_id}

    @router.post("/v1/reminders/extract")
    async def extract_reminders(payload: ExtractPayload, request: Request):
        """Ask the model which action items sit in a conversation."""
        if not payload.messages:
            return {"reminders": [], "created": 0}
        import asyncio

        transcript = "\n".join(
            f"{str(m.get('role', 'user'))}: {str(m.get('content', ''))[:2000]}"
            for m in payload.messages[-40:]
        )
        prompt = (
            "Read the conversation and list the concrete follow-up actions that "
            "the user asked for or promised to do. Skip small talk. Reply with a "
            "JSON array only, like "
            '[{"text": "...", "due_at": "2026-01-05T09:00:00+00:00" or null}]. '
            "Use the same language as the conversation. Today is "
            f"{datetime.now(timezone.utc).isoformat(timespec='seconds')}.\n\n"
            f"{transcript}"
        )
        app = request.app
        config = getattr(getattr(app, "state", None), "config", None)
        port = getattr(getattr(config, "server", None), "port", 8000) or 8000
        model = getattr(getattr(config, "server", None), "model", "") or "gpt-4o"
        try:
            raw = await asyncio.to_thread(ask_local_server, prompt, port, model, 120)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=502, detail=f"Extraction failed: {exc}") from exc

        found = parse_reminder_json(raw)
        store = _store()
        created = [
            store.add_reminder(
                item["text"],
                due_at=item.get("due_at"),
                source="chat",
                conversation_id=payload.conversation_id,
            )
            for item in found
        ]
        return {"reminders": created, "created": len(created)}

    # -- batches -------------------------------------------------------------

    @router.get("/v1/batches")
    async def list_batches():
        return {"batches": _store().list_batches()}

    @router.post("/v1/batches")
    async def create_batch(payload: BatchPayload):
        try:
            batch = _store().create_batch(
                payload.name, payload.prompt, payload.cron, enabled=payload.enabled
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"batch": batch}

    @router.patch("/v1/batches/{batch_id}")
    async def patch_batch(batch_id: str, payload: BatchPatch):
        try:
            batch = _store().update_batch(
                batch_id,
                name=payload.name,
                prompt=payload.prompt,
                cron=payload.cron,
                enabled=payload.enabled,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if batch is None:
            raise HTTPException(status_code=404, detail="Batch not found")
        return {"batch": batch}

    @router.delete("/v1/batches/{batch_id}")
    async def delete_batch(batch_id: str):
        if not _store().delete_batch(batch_id):
            raise HTTPException(status_code=404, detail="Batch not found")
        return {"deleted": batch_id}

    @router.get("/v1/batches/{batch_id}/runs")
    async def batch_runs(batch_id: str, limit: int = 20):
        return {"runs": _store().list_runs(batch_id, limit=limit)}

    @router.post("/v1/batches/{batch_id}/run")
    async def run_batch(batch_id: str, request: Request):
        import asyncio

        batch = _store().get_batch(batch_id)
        if batch is None:
            raise HTTPException(status_code=404, detail="Batch not found")
        runner = getattr(request.app.state, "routine_runner", None)
        if runner is None:
            runner = RoutineRunner(request.app)
        outcome = await asyncio.to_thread(runner.run_batch_now, batch)
        return {"batch": _store().get_batch(batch_id), **outcome}

    return router
