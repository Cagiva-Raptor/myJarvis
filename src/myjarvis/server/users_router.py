"""Auth, user management and sharing routes.

Login works two ways: a user name plus password, or the face check that the
browser already runs for the face mesh. A session is an opaque token in a
HttpOnly cookie and in the ``X-Jarvis-Session`` header, so the desktop shell
can send it too.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from myjarvis.core import users

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1", tags=["users"])

_COOKIE = "myjarvis_session"
_HEADER = "X-Jarvis-Session"


def _token(request: Request) -> str:
    return (request.headers.get(_HEADER) or request.cookies.get(_COOKIE) or "").strip()


def current_user(request: Request) -> Optional[Dict[str, Any]]:
    """Return the logged-in user for this request, or None."""
    cached = getattr(request.state, "user", None)
    if cached is not None:
        return cached
    user = users.session_user(_token(request))
    request.state.user = user
    return user


def _require(request: Request, permission: str) -> Dict[str, Any]:
    user = current_user(request)
    if user is None:
        raise HTTPException(status_code=401, detail="Log in first")
    if permission not in (user.get("permissions") or []):
        raise HTTPException(status_code=403, detail="You do not have access to this")
    return user


def _start_session(user: Dict[str, Any], response: Response) -> Dict[str, Any]:
    token = users.create_session(user["id"])
    response.set_cookie(
        _COOKIE,
        token,
        httponly=True,
        samesite="lax",
        max_age=users.SESSION_TTL_SECONDS,
        path="/",
    )
    return {"token": token, "user": user}


class LoginRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=80)
    password: str = Field(..., min_length=1, max_length=200)


class FaceLoginRequest(BaseModel):
    image: str
    threshold: float | None = None


class CreateUserRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=80)
    display_name: str = ""
    role: str = "member"
    password: str = ""
    face_name: str = ""


class UpdateUserRequest(BaseModel):
    username: Optional[str] = None
    display_name: Optional[str] = None
    role: Optional[str] = None
    password: Optional[str] = None
    face_name: Optional[str] = None


class RolePermissionsRequest(BaseModel):
    permissions: List[str] = Field(default_factory=list)


class ShareRequest(BaseModel):
    resource_type: str = Field(..., min_length=1, max_length=40)
    resource_id: str = Field(..., min_length=1, max_length=200)
    user_id: str = Field(..., min_length=1, max_length=80)
    permission: str = "read"


# ── Auth ───────────────────────────────────────────────────────────────


@router.get("/auth/state")
async def auth_state(request: Request) -> Dict[str, Any]:
    """Tell the UI whether login is needed, and who is logged in."""
    count = await asyncio.to_thread(users.count_users)
    user = await asyncio.to_thread(current_user, request)
    return {
        "enabled": count > 0,
        "users": count,
        "user": user,
        "permissions": users.PERMISSION_LABELS,
    }


@router.post("/auth/login")
async def login(body: LoginRequest, response: Response) -> Dict[str, Any]:
    user = await asyncio.to_thread(users.verify_password, body.username, body.password)
    if user is None:
        raise HTTPException(status_code=401, detail="Wrong user name or password")
    return _start_session(user, response)


@router.post("/auth/face")
async def face_login(body: FaceLoginRequest, response: Response) -> Dict[str, Any]:
    """Log in with the face check from the camera."""
    from myjarvis.server.vision_routes import _decode_image, _embed
    from myjarvis.vision.faces import MATCH_THRESHOLD, get_face_store

    try:
        image = _decode_image(body.image)
        vector = await asyncio.to_thread(_embed, image)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - report the reason to the UI
        logger.exception("Face login embedding failed")
        raise HTTPException(status_code=503, detail=str(exc)) from exc

    threshold = MATCH_THRESHOLD if body.threshold is None else float(body.threshold)
    threshold = max(0.0, min(1.0, threshold))
    match = await asyncio.to_thread(get_face_store().best_match, vector, threshold)
    if not match.get("known"):
        raise HTTPException(status_code=401, detail="This face is not linked to a user")
    user = await asyncio.to_thread(users.find_user_by_face, match.get("name", ""))
    if user is None:
        raise HTTPException(
            status_code=401,
            detail=f"No user is linked to the face named {match.get('name', '')}",
        )
    payload = _start_session(user, response)
    payload["match"] = {"name": match.get("name", ""), "score": match.get("score", 0.0)}
    return payload


@router.get("/auth/me")
async def me(request: Request) -> Dict[str, Any]:
    user = current_user(request)
    if user is None:
        raise HTTPException(status_code=401, detail="Not logged in")
    return {"user": user}


@router.post("/auth/logout")
async def logout(request: Request, response: Response) -> Dict[str, Any]:
    users.delete_session(_token(request))
    response.delete_cookie(_COOKIE, path="/")
    return {"ok": True}


# ── Users and roles ────────────────────────────────────────────────────


@router.get("/users")
async def list_users(request: Request) -> Dict[str, Any]:
    _require(request, "users")
    return {"users": await asyncio.to_thread(users.list_users)}


@router.post("/users")
async def create_user(body: CreateUserRequest, request: Request) -> Dict[str, Any]:
    _require(request, "users")
    try:
        user = await asyncio.to_thread(
            users.create_user,
            username=body.username,
            display_name=body.display_name,
            role=body.role,
            password=body.password,
            face_name=body.face_name,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"user": user}


@router.patch("/users/{user_id}")
async def update_user(
    user_id: str, body: UpdateUserRequest, request: Request
) -> Dict[str, Any]:
    actor = _require(request, "users")
    if user_id == actor["id"] and body.role and body.role != actor["role"]:
        raise HTTPException(status_code=400, detail="You cannot change your own role")
    try:
        user = await asyncio.to_thread(
            users.update_user, user_id, body.model_dump(exclude_none=True)
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"user": user}


@router.delete("/users/{user_id}")
async def delete_user(user_id: str, request: Request) -> Dict[str, Any]:
    actor = _require(request, "users")
    if user_id == actor["id"]:
        raise HTTPException(
            status_code=400, detail="You cannot delete your own account"
        )
    if not await asyncio.to_thread(users.delete_user, user_id):
        raise HTTPException(status_code=404, detail="User not found")
    return {"ok": True}


@router.get("/roles")
async def list_roles(request: Request) -> Dict[str, Any]:
    _require(request, "users")
    return {
        "roles": await asyncio.to_thread(users.list_roles),
        "permissions": users.PERMISSION_LABELS,
    }


@router.put("/roles/{role}")
async def set_role_permissions(
    role: str, body: RolePermissionsRequest, request: Request
) -> Dict[str, Any]:
    _require(request, "users")
    return await asyncio.to_thread(users.set_role_permissions, role, body.permissions)


# ── Sharing ────────────────────────────────────────────────────────────


def _resource_catalog(user: Dict[str, Any]) -> List[Dict[str, Any]]:
    """One row per connector, with its owner and the users it is shared with."""
    from myjarvis.core.registry import ConnectorRegistry

    try:
        ConnectorRegistry.keys()
    except Exception:  # noqa: BLE001 - the catalog is best effort
        return []
    owners = {u["id"]: u for u in users.list_users()}
    shares = users.list_shares()
    by_resource: Dict[str, List[Dict[str, Any]]] = {}
    for share in shares:
        by_resource.setdefault(
            f"{share['resource_type']}:{share['resource_id']}", []
        ).append(share)
    rows: List[Dict[str, Any]] = []
    for connector_id in sorted(ConnectorRegistry.keys()):
        owner_id = users.resource_owner("connector", connector_id)
        if user.get("role") != "admin" and owner_id not in (None, user["id"]):
            shared = users.can_access("connector", connector_id, user)
            if not shared:
                continue
        row_shares = by_resource.get(f"connector:{connector_id}", [])
        rows.append(
            {
                "resource_type": "connector",
                "resource_id": connector_id,
                "owner_id": owner_id,
                "owner_name": owners.get(owner_id or "", {}).get(
                    "display_name", "Everyone"
                ),
                "shares": [
                    {
                        "user_id": s["user_id"],
                        "user_name": s["user_name"],
                        "permission": s["permission"],
                    }
                    for s in row_shares
                ],
            }
        )
    return rows


@router.get("/shares")
async def list_shares(request: Request) -> Dict[str, Any]:
    user = await asyncio.to_thread(current_user, request)
    if user is None:
        raise HTTPException(status_code=401, detail="Log in first")
    catalog = await asyncio.to_thread(_resource_catalog, user)
    shares = await asyncio.to_thread(
        users.list_shares, None if user.get("role") == "admin" else user["id"]
    )
    return {"resources": catalog, "shares": shares}


@router.post("/shares")
async def create_share(body: ShareRequest, request: Request) -> Dict[str, Any]:
    user = await asyncio.to_thread(current_user, request)
    if user is None:
        raise HTTPException(status_code=401, detail="Log in first")
    owner = await asyncio.to_thread(
        users.resource_owner, body.resource_type, body.resource_id
    )
    if owner is None:
        await asyncio.to_thread(
            users.claim_resource, body.resource_type, body.resource_id, user["id"]
        )
        owner = user["id"]
    if owner != user["id"] and user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="Only the owner can share this")
    try:
        share = await asyncio.to_thread(
            users.share_resource,
            body.resource_type,
            body.resource_id,
            owner,
            body.user_id,
            body.permission,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"share": share}


@router.delete("/shares")
async def delete_share(
    resource_type: str, resource_id: str, user_id: str, request: Request
) -> Dict[str, Any]:
    user = await asyncio.to_thread(current_user, request)
    if user is None:
        raise HTTPException(status_code=401, detail="Log in first")
    owner = await asyncio.to_thread(users.resource_owner, resource_type, resource_id)
    if owner not in (None, user["id"]) and user.get("role") != "admin":
        raise HTTPException(
            status_code=403, detail="Only the owner can stop sharing this"
        )
    if not await asyncio.to_thread(
        users.unshare_resource, resource_type, resource_id, user_id
    ):
        raise HTTPException(status_code=404, detail="Share not found")
    return {"ok": True}


__all__ = ["router", "current_user"]
