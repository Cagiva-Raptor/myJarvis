"""Security middleware -- HTTP security headers and request guards."""

from __future__ import annotations

from typing import Any

__all__ = ["SECURITY_HEADERS", "create_security_middleware"]


def create_security_middleware() -> Any:
    """Create a FastAPI middleware that adds security headers.

    Returns a middleware class/callable, or None if FastAPI is not available.

    Headers added:
    - X-Content-Type-Options: nosniff
    - X-Frame-Options: DENY
    - X-XSS-Protection: 1; mode=block
    - Strict-Transport-Security: max-age=31536000; includeSubDomains
    - Referrer-Policy: strict-origin-when-cross-origin
    - Permissions-Policy: camera=(self), microphone=(self), geolocation=()

    The Globe page (/globe, /globe/*) is an iframe inside the app, so those
    responses allow framing by the same origin. The Tauri desktop app loads the
    Globe from the local server inside a tauri:// origin, so Tauri origins may
    frame it too. The Globe response also allows the external tiles, fonts and
    location access it needs.

    OPTIONS requests are passed through without headers so that
    CORS preflight is not blocked.
    """
    try:
        from starlette.middleware.base import BaseHTTPMiddleware
        from starlette.requests import Request
        from starlette.responses import Response
    except ImportError:
        return None

    class SecurityHeadersMiddleware(BaseHTTPMiddleware):
        async def dispatch(self, request: Request, call_next: Any) -> Response:
            # Let CORS preflight requests pass through without
            # security headers that would conflict with CORS.
            if request.method == "OPTIONS":
                return await call_next(request)

            response = await call_next(request)
            response.headers["X-Content-Type-Options"] = "nosniff"
            response.headers["X-Frame-Options"] = "DENY"
            response.headers["X-XSS-Protection"] = "1; mode=block"
            response.headers["Strict-Transport-Security"] = (
                "max-age=31536000; includeSubDomains"
            )
            response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
            # camera/microphone=(self): the chat UI records voice input and the
            # hand-control overlay uses the camera, both from this same origin.
            # An empty allowlist blocked the app's own features.
            response.headers["Permissions-Policy"] = (
                "camera=(self), microphone=(self), geolocation=()"
            )
            # media-src blob: lets the UI play synthesized speech, which arrives
            # as a blob URL; default-src alone refused it.
            # font-src/img-src data: let the bundled Geist font and the HUD's
            # inline SVG noise tile load; without them the console reports CSP
            # violations and the UI falls back to system fonts.
            path = request.url.path
            if path == "/globe" or path.startswith("/globe/"):
                # The Globe page is a bundled third-party map app shown in an
                # iframe on the Globe page of this UI. The desktop app frames
                # it from a tauri:// origin, so allow that in frame-ancestors
                # and drop X-Frame-Options (it cannot name a tauri:// origin).
                del response.headers["X-Frame-Options"]
                response.headers["Permissions-Policy"] = (
                    "camera=(self), microphone=(self), geolocation=(self)"
                )
                response.headers["Content-Security-Policy"] = (
                    "default-src 'self' 'unsafe-inline' 'unsafe-eval'; "
                    "script-src 'self' 'unsafe-inline' 'unsafe-eval' "
                    "'wasm-unsafe-eval' blob:; "
                    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
                    "connect-src 'self' http: https: ws: wss:; "
                    "media-src 'self' blob: https:; "
                    "font-src 'self' data: https://fonts.gstatic.com; "
                    "img-src 'self' data: blob: https:; "
                    "worker-src 'self' blob:; "
                    "frame-src 'self' data: blob: about:; "
                    "child-src 'self' data: blob: about:; "
                    "frame-ancestors 'self' tauri: http://tauri.localhost https://tauri.localhost"
                )
                return response
            response.headers["Content-Security-Policy"] = (
                "default-src 'self' 'unsafe-inline' 'unsafe-eval'; "
                "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; "
                "connect-src 'self' http: https: ws: wss:; "
                "media-src 'self' blob:; "
                "font-src 'self' data:; "
                "img-src 'self' data: blob:; "
                "frame-src 'self' data: blob: about:; "
                "child-src 'self' data: blob: about:"
            )
            return response

    return SecurityHeadersMiddleware


# Also export the header values as constants for testing
SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-XSS-Protection": "1; mode=block",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(self), microphone=(self), geolocation=()",
    "Content-Security-Policy": (
        "default-src 'self' 'unsafe-inline' 'unsafe-eval'; "
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; "
        "connect-src 'self' http: https: ws: wss:; "
        "media-src 'self' blob:; "
        "font-src 'self' data:; "
        "img-src 'self' data: blob:; "
        "frame-src 'self' data: blob: about:; "
        "child-src 'self' data: blob: about:"
    ),
}
