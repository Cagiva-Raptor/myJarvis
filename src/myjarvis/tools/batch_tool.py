"""BatchManage tool — list, create, edit, delete and run scheduled batches.

Batches are named prompts that run on a cron schedule. This tool gives the
agent the same actions as the Dashboard panel and the ``/v1/batches`` API.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional

from myjarvis.core.paths import get_config_path
from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.routines import RoutineStore
from myjarvis.tools._stubs import BaseTool, ToolSpec


def _server_base() -> str:
    """Loopback base URL of the running server, read from config.toml."""
    host, port = "127.0.0.1", 8000
    try:
        import tomllib

        path = get_config_path()
        if path.exists():
            doc = tomllib.loads(path.read_text())
            server = doc.get("server") or {}
            host = str(server.get("host", host) or host)
            port = int(server.get("port", port) or port)
    except Exception:  # noqa: BLE001 - fall back to the defaults
        pass
    if host in ("0.0.0.0", "::"):
        host = "127.0.0.1"
    return f"http://{host}:{port}"


def _post_json(url: str, timeout: float) -> Any:
    request = urllib.request.Request(
        url, data=b"{}", headers={"Content-Type": "application/json"}, method="POST"
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:  # nosec B310
        return json.loads(response.read().decode("utf-8"))


def _find_batch(batches: List[Dict[str, Any]], key: str) -> Dict[str, Any] | None:
    """Find a batch by exact id, else by unique (partial) name."""
    key = (key or "").strip()
    if not key:
        return None
    for batch in batches:
        if batch["id"] == key:
            return batch
    lowered = key.lower()
    exact = [b for b in batches if str(b["name"]).lower() == lowered]
    if len(exact) == 1:
        return exact[0]
    partial = [b for b in batches if lowered in str(b["name"]).lower()]
    if len(partial) == 1:
        return partial[0]
    return None


def _format_batch(batch: Dict[str, Any], show_result: bool = True) -> str:
    state = "enabled" if batch.get("enabled") else "paused"
    lines = [
        f"{batch['name']} (id {batch['id']}) — {state}, cron `{batch['cron']}`",
        f"  prompt: {batch['prompt']}",
        f"  next run: {batch.get('next_run') or '—'}, last run: {batch.get('last_run') or '—'}, "
        f"runs: {batch.get('run_count', 0)}, status: {batch.get('last_status') or '—'}",
    ]
    if show_result and batch.get("last_result"):
        lines.append(f"  last result: {batch['last_result']}")
    return "\n".join(lines)


@ToolRegistry.register("batch_manage")
class BatchManageTool(BaseTool):
    """Manage the scheduled batches (list, create, update, delete, run)."""

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="batch_manage",
            description=(
                "List, create, edit, pause/resume, delete and run now the scheduled "
                "batches (named prompts that run on a cron schedule, e.g. a periodic "
                "mail check). Actions: list, get, create, update, delete, run, runs."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["list", "get", "create", "update", "delete", "run", "runs"],
                        "description": "Action to perform.",
                    },
                    "id": {
                        "type": "string",
                        "description": "Batch id or (partial) batch name for get/update/delete/run/runs.",
                    },
                    "name": {
                        "type": "string",
                        "description": "Batch name (for create, or the new name for update).",
                    },
                    "prompt": {
                        "type": "string",
                        "description": "Prompt the agent runs for this batch (for create/update).",
                    },
                    "cron": {
                        "type": "string",
                        "description": (
                            "Cron schedule (5 fields), e.g. '*/5 * * * *' for every "
                            "5 minutes or '0 7 * * *' for daily 07:00 UTC."
                        ),
                    },
                    "enabled": {
                        "type": "boolean",
                        "description": "true to enable, false to pause (for create/update).",
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Max runs to list for action 'runs' (default 5).",
                    },
                },
                "required": ["action"],
            },
            category="routines",
        )

    def execute(self, **params: Any) -> ToolResult:
        action = str(params.get("action") or "list").strip().lower()
        store = RoutineStore()
        try:
            if action == "list":
                return self._list(store)
            if action == "create":
                return self._create(store, params)
            if action in ("get", "update", "delete", "run", "runs"):
                return self._by_id(store, action, params)
        except ValueError as exc:
            return ToolResult(tool_name="batch_manage", success=False, content=str(exc))
        return ToolResult(
            tool_name="batch_manage", success=False, content=f"Unknown action: {action}"
        )

    def _list(self, store: RoutineStore) -> ToolResult:
        batches = store.list_batches()
        if not batches:
            return ToolResult(
                tool_name="batch_manage", success=True, content="No batches yet."
            )
        text = "\n\n".join(_format_batch(b, show_result=False) for b in batches)
        return ToolResult(
            tool_name="batch_manage",
            success=True,
            content=text,
            metadata={"batches": batches},
        )

    def _create(self, store: RoutineStore, params: Dict[str, Any]) -> ToolResult:
        name = str(params.get("name") or "").strip()
        prompt = str(params.get("prompt") or "").strip()
        cron = str(params.get("cron") or "").strip()
        enabled = params.get("enabled", True)
        if enabled is None:
            enabled = True
        if not name or not prompt or not cron:
            raise ValueError("create needs 'name', 'prompt' and 'cron'")
        batch = store.create_batch(name, prompt, cron, enabled=bool(enabled))
        return ToolResult(
            tool_name="batch_manage",
            success=True,
            content=f"Created batch:\n{_format_batch(batch, show_result=False)}",
            metadata={"batch": batch},
        )

    def _by_id(
        self, store: RoutineStore, action: str, params: Dict[str, Any]
    ) -> ToolResult:
        key = str(params.get("id") or params.get("name") or "").strip()
        batches = store.list_batches()
        batch = _find_batch(batches, key)
        if batch is None:
            names = ", ".join(f"{b['name']} ({b['id']})" for b in batches) or "none"
            raise ValueError(f"Batch not found: {key!r}. Known batches: {names}")
        batch_id = batch["id"]

        if action == "get":
            return ToolResult(
                tool_name="batch_manage",
                success=True,
                content=_format_batch(batch),
                metadata={"batch": batch},
            )

        if action == "update":
            updates: Dict[str, Any] = {}
            if params.get("name") is not None:
                updates["name"] = params.get("name")
            if params.get("prompt") is not None:
                updates["prompt"] = params.get("prompt")
            if params.get("cron"):
                updates["cron"] = params.get("cron")
            if params.get("enabled") is not None:
                updates["enabled"] = params.get("enabled")
            if not updates:
                raise ValueError("update needs at least one of: name, prompt, cron, enabled")
            updated = store.update_batch(batch_id, **updates)
            return ToolResult(
                tool_name="batch_manage",
                success=True,
                content=f"Updated batch:\n{_format_batch(updated, show_result=False)}",
                metadata={"batch": updated},
            )

        if action == "delete":
            store.delete_batch(batch_id)
            return ToolResult(
                tool_name="batch_manage",
                success=True,
                content=f"Deleted batch '{batch['name']}' ({batch_id}).",
                metadata={"deleted": batch_id},
            )

        if action == "runs":
            limit = int(params.get("limit") or 5)
            runs = store.list_runs(batch_id, limit=max(1, min(limit, 50)))
            if not runs:
                return ToolResult(
                    tool_name="batch_manage",
                    success=True,
                    content=f"No runs recorded for '{batch['name']}'.",
                )
            lines = []
            for run in runs:
                status = "ok" if run.get("success") else "error"
                detail = run.get("error") or (run.get("result") or "")[:1500]
                lines.append(
                    f"- {run.get('finished_at') or run.get('started_at')} — {status}"
                    + (f": {detail}" if detail else "")
                )
            return ToolResult(
                tool_name="batch_manage",
                success=True,
                content=f"Recent runs of '{batch['name']}':\n" + "\n".join(lines),
                metadata={"runs": runs},
            )

        # action == "run": run it now through the local server, like the UI does.
        try:
            payload = _post_json(f"{_server_base()}/v1/batches/{batch_id}/run", timeout=330)
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:500]
            raise ValueError(f"Running batch failed (HTTP {exc.code}): {detail}")
        except (urllib.error.URLError, OSError) as exc:
            raise ValueError(f"Local server is not reachable: {exc}")
        if payload.get("success"):
            text = str(payload.get("result") or "").strip() or "(empty reply)"
            return ToolResult(
                tool_name="batch_manage",
                success=True,
                content=f"Ran '{batch['name']}':\n{text}",
                metadata={"result": payload},
            )
        error = str(payload.get("error") or "unknown error")
        return ToolResult(
            tool_name="batch_manage",
            success=False,
            content=f"Batch '{batch['name']}' failed: {error}",
            metadata={"result": payload},
        )
