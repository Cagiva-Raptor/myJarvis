"""REST endpoints for the proactive-agent approval queue."""

from __future__ import annotations

import logging
from typing import Any, Dict, Optional

from myjarvis.tools.approval_scopes import available_scopes, describe, remember
from myjarvis.tools.approval_store import (
    STATUS_APPROVED,
    STATUS_DENIED,
    STATUS_EXECUTED,
    ApprovalStore,
    PendingAction,
)

try:
    from fastapi import APIRouter, Body, HTTPException
except ImportError:
    raise ImportError("fastapi is required for approval routes")

logger = logging.getLogger(__name__)

router = APIRouter()

# Set by tests to a temp DB. In production it stays None and the shared store
# is used, so a tool call queued by the executor shows up in this list.
_store: Optional[ApprovalStore] = None


def _get_store() -> ApprovalStore:
    """Return the shared store, so queued tool calls appear in this list."""
    if _store is not None:
        return _store
    from myjarvis.tools.approval_store import get_store

    return get_store()


def _serialize(action: PendingAction) -> Dict[str, Any]:
    tool_name = ""
    arguments: Dict[str, Any] = {}
    if action.action_type == "tool_call" and isinstance(action.payload, dict):
        tool_name = str(action.payload.get("tool") or "")
        arguments = action.payload.get("arguments") or {}
    scopes = available_scopes(tool_name, arguments) if tool_name else []
    return {
        "id": action.id,
        "action_type": action.action_type,
        "description": action.description,
        "payload": action.payload,
        "permission_key": action.permission_key,
        "tier": action.tier,
        "status": action.status,
        "created_at": action.created_at,
        "expires_at": action.expires_at,
        "scopes": scopes,
    }


@router.get("/v1/desktop/stop")
async def get_desktop_stop() -> Dict[str, Any]:
    from myjarvis.tools.desktop_safe import is_stopped, is_view_only

    return {"stopped": is_stopped(), "view_only": is_view_only()}


@router.get("/v1/desktop/judge")
async def get_desktop_judge() -> Dict[str, Any]:
    from myjarvis.tools.desktop_judge import load_config

    return load_config()


@router.post("/v1/desktop/judge")
async def set_desktop_judge(body: Optional[Dict[str, Any]] = Body(default=None)) -> Dict[str, Any]:
    from myjarvis.tools.desktop_judge import save_config

    return save_config(dict(body or {}))


@router.post("/v1/desktop/stop")
async def set_desktop_stop(body: Optional[Dict[str, Any]] = Body(default=None)) -> Dict[str, Any]:
    from myjarvis.tools.desktop_safe import is_stopped, set_stop

    active = bool((body or {}).get("active", True))
    set_stop(active)
    if active:
        _get_store().expire_stale()
        for pending in _get_store().list_pending():
            if pending.action_type == "desktop_control":
                _get_store().update_status(pending.id, "denied", reason="emergency stop")
    return {"stopped": is_stopped()}


@router.get("/v1/approvals/pending")
async def list_pending_approvals() -> Dict[str, Any]:
    store = _get_store()
    store.expire_stale()
    actions = store.list_pending()
    return {"actions": [_serialize(a) for a in actions], "count": len(actions)}


@router.post("/v1/approvals/{action_id}/approve")
async def approve_action(
    action_id: str,
    body: Optional[Dict[str, Any]] = Body(default=None),
) -> Dict[str, Any]:
    store = _get_store()
    action = store.get_action(action_id)
    if action is None:
        raise HTTPException(status_code=404, detail="Action not found")

    scope = str((body or {}).get("scope") or "once")
    reason = str((body or {}).get("reason") or "").strip()
    permission_key: Optional[str] = None
    if action.action_type == "tool_call" and scope != "once":
        tool_name = str((action.payload or {}).get("tool") or "")
        arguments = (action.payload or {}).get("arguments") or {}
        try:
            permission_key = remember(store, tool_name, arguments, scope)
        except (ValueError, KeyError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        logger.info("Action %s approved with scope %s (%s)", action_id, scope,
                    describe(permission_key or ""))

    created_path: Optional[str] = None
    tool_output: Optional[str] = None
    if action.action_type == "tool_call":
        tool_output = await _run_tool_action(action.payload)
    if action.action_type == "desktop_control":
        from myjarvis.tools.desktop_safe import is_stopped
        from myjarvis.tools.desktop_control import DesktopControlTool

        if is_stopped():
            raise HTTPException(status_code=409, detail="Emergency stop is on; action not run")
        payload = dict(action.payload or {})
        result_tool = DesktopControlTool().execute(**payload)
        tool_output = result_tool.content if result_tool.success else f"FAILED: {result_tool.content}"
    if action.action_type == "create_tool":
        try:
            from myjarvis.tools.tool_creation import create_tool_from_payload

            created_path = create_tool_from_payload(action.payload)
            logger.info("Created tool from approval %s at %s", action_id, created_path)
        except Exception as exc:
            logger.warning("Failed to create tool for %s: %s", action_id, exc)
            raise HTTPException(status_code=500, detail=f"Tool creation failed: {exc}")

    store.update_status(action_id, STATUS_APPROVED, reason=reason or None)
    if created_path is not None or tool_output is not None:
        store.update_status(action_id, STATUS_EXECUTED)
    logger.info("Action %s approved via UI", action_id)
    result: Dict[str, Any] = {"status": "approved", "id": action_id, "scope": scope}
    if reason:
        result["reason"] = reason
    if permission_key:
        result["remembered"] = {"key": permission_key, "label": describe(permission_key)}
    if created_path is not None:
        result["created_path"] = created_path
    if tool_output is not None:
        result["output"] = tool_output
    return result


async def _run_tool_action(payload: Dict[str, Any]) -> str:
    """Run a queued tool call after the user approved it."""
    import asyncio

    from myjarvis.core.registry import ToolRegistry

    name = str(payload.get("tool") or "")
    params = payload.get("arguments") or {}
    if not name:
        raise HTTPException(status_code=400, detail="Approval has no tool name")
    tool_cls = ToolRegistry.get(name)
    if tool_cls is None:
        raise HTTPException(status_code=404, detail=f"Unknown tool: {name}")

    def run() -> str:
        result = tool_cls().execute(**(params if isinstance(params, dict) else {}))
        return str(result.content)

    try:
        return await asyncio.to_thread(run)
    except Exception as exc:  # noqa: BLE001 - surfaced to the user
        logger.warning("Approved tool call %s failed: %s", name, exc)
        raise HTTPException(status_code=500, detail=f"Tool call failed: {exc}") from exc


@router.post("/v1/approvals/{action_id}/deny")
async def deny_action(
    action_id: str,
    body: Optional[Dict[str, Any]] = Body(default=None),
) -> Dict[str, Any]:
    store = _get_store()
    action = store.get_action(action_id)
    if action is None:
        raise HTTPException(status_code=404, detail="Action not found")
    reason = str((body or {}).get("reason") or "").strip()
    store.update_status(action_id, STATUS_DENIED, reason=reason or None)
    logger.info("Action %s denied via UI", action_id)
    result: Dict[str, Any] = {"status": "denied", "id": action_id}
    if reason:
        result["reason"] = reason
    return result


__all__ = ["router"]
