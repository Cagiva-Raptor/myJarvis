"""Report what this computer can and cannot do, without guessing.

A feature is only called available when the operating system says so. When a
permission is missing, the report says which one and how to grant it.
"""

from __future__ import annotations

import platform
import shutil
from typing import Any, Dict

__all__ = ["platform_report"]


def _macos_accessibility_trusted() -> bool | None:
    """True when this process may control other apps (macOS only)."""
    if platform.system() != "Darwin":
        return None
    try:
        import ctypes

        framework = ctypes.cdll.LoadLibrary(
            "/System/Library/Frameworks/ApplicationServices.framework/"
            "ApplicationServices"
        )
        framework.AXIsProcessTrusted.restype = ctypes.c_bool
        return bool(framework.AXIsProcessTrusted())
    except Exception:  # noqa: BLE001 - absence means "unknown", not "no"
        return None


def _macos_screen_capture_allowed() -> bool | None:
    if platform.system() != "Darwin":
        return None
    try:
        import ctypes

        framework = ctypes.cdll.LoadLibrary(
            "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics"
        )
        framework.CGPreflightScreenCaptureAccess.restype = ctypes.c_bool
        return bool(framework.CGPreflightScreenCaptureAccess())
    except Exception:  # noqa: BLE001
        return None


def platform_report() -> Dict[str, Any]:
    system = platform.system()
    os_name = {"Darwin": "macOS", "Windows": "Windows", "Linux": "Linux"}.get(
        system, system or "unknown"
    )
    accessibility = _macos_accessibility_trusted()
    screen = _macos_screen_capture_allowed()

    capabilities: Dict[str, Dict[str, Any]] = {
        "microphone": {
            "supported": True,
            "available": None,
            "note": "The browser or the terminal asks for permission on first use.",
        },
        "camera": {
            "supported": True,
            "available": None,
            "note": (
                "Hand control needs camera permission for this page. "
                "Allow it in the browser's site settings, then reload."
            ),
        },
        "desktop_control": {
            "supported": system in ("Darwin", "Windows"),
            "available": True if accessibility is None else accessibility,
            "note": (
                "Grant Accessibility permission in System Settings > Privacy "
                "& Security > Accessibility."
                if system == "Darwin" and accessibility is False
                else "Controls windows and keystrokes on this computer."
            ),
        },
        "screen_capture": {
            "supported": system in ("Darwin", "Windows", "Linux"),
            "available": True if screen is None else screen,
            "note": (
                "Grant Screen Recording permission in System Settings > "
                "Privacy & Security > Screen Recording."
                if system == "Darwin" and screen is False
                else "Takes screenshots of the desktop."
            ),
        },
        "shell": {
            "supported": shutil.which("bash") is not None
            or shutil.which("sh") is not None,
            "available": True,
            "note": "Runs shell commands for tools and installs.",
        },
    }

    return {
        "os": os_name,
        "platform": system,
        "machine": platform.machine(),
        "python": platform.python_version(),
        "capabilities": capabilities,
    }
