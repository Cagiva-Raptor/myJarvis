"""Mark HTTP requests that come from the Mac that runs the server.

Screen control (open apps, click, type, scroll) acts on the Mac desktop.
It must only run for clients on that same Mac: the browser at localhost /
127.0.0.1 and the Tauri app both talk to the backend on loopback. A HUD or
browser on another device reaches the server over the LAN or through a tunnel
(Tailscale serve, reverse proxy), so its Host header or proxy headers show
that it is not local.
"""

from __future__ import annotations

import ipaddress
from contextvars import ContextVar, Token
from typing import Any, Optional

LOCAL_ONLY_MESSAGE = "Screen control only works on the Mac itself."

_local_client: ContextVar[Optional[bool]] = ContextVar(
    "myjarvis_local_client", default=None
)

# Headers added by a reverse proxy (Tailscale serve, nginx, Cloudflare).
# Hitting the server directly from this Mac never carries them.
_PROXY_HEADERS = (
    "x-forwarded-for",
    "x-forwarded-host",
    "x-real-ip",
    "forwarded",
    "tailscale-user-login",
    "tailscale-funnel-request",
)


def _is_loopback_host(value: str) -> bool:
    host = (value or "").strip().lower()
    if not host:
        return False
    if host.startswith("["):
        end = host.find("]")
        host = host[1:end] if end > 0 else host[1:]
    elif host.count(":") == 1:
        host = host.split(":", 1)[0]
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def is_local_request(request: Any) -> bool:
    """True when *request* comes directly from this Mac on loopback."""
    headers = getattr(request, "headers", None) or {}
    for name in _PROXY_HEADERS:
        if headers.get(name):
            return False
    if not _is_loopback_host(headers.get("host", "")):
        return False
    client = getattr(request, "client", None)
    client_host = getattr(client, "host", "") if client is not None else ""
    return _is_loopback_host(str(client_host))


def is_local_client() -> bool:
    """True when the current request (if any) comes from this Mac.

    Outside an HTTP request (CLI, MCP, tests) there is no remote client, so
    the answer is True.
    """
    value = _local_client.get()
    return True if value is None else value


def set_local_client(value: Optional[bool]) -> Token:
    """Set the locality flag for the current context and return its token."""
    return _local_client.set(value)


def reset_local_client(token: Token) -> None:
    _local_client.reset(token)


class LocalClientMiddleware:
    """ASGI middleware that records per request whether the client is local."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: dict, receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        from starlette.requests import Request

        token = _local_client.set(is_local_request(Request(scope)))
        try:
            await self.app(scope, receive, send)
        finally:
            _local_client.reset(token)


__all__ = [
    "LOCAL_ONLY_MESSAGE",
    "LocalClientMiddleware",
    "is_local_client",
    "is_local_request",
    "reset_local_client",
    "set_local_client",
]
