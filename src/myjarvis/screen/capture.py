"""Screen capture with change detection and a single-app (private) mode.

Adapted from Freefall's capture/privacy ideas (MIT). Frames are downscaled
to a small thumbnail to detect change cheaply; unchanged frames are skipped.
In private mode only the frontmost app's window is captured.
"""

from __future__ import annotations

import base64
import io
import time
from dataclasses import dataclass
from typing import Optional

from myjarvis.screen import desktop

_THUMB = (32, 18)


@dataclass
class Frame:
    jpeg: bytes
    width: int
    height: int
    ts: float
    changed: bool
    region: Optional[tuple[int, int, int, int]]
    thumbnail: Optional[list[int]] = None

    def base64(self) -> str:
        return base64.b64encode(self.jpeg).decode("ascii")

    def metadata(self, include_image: bool = False) -> dict:
        data = {
            "width": self.width,
            "height": self.height,
            "ts": self.ts,
            "changed": self.changed,
            "region": list(self.region) if self.region else None,
            "bytes": len(self.jpeg),
        }
        if include_image:
            data["image_base64"] = self.base64()
            data["mime_type"] = "image/jpeg"
        return data


def _thumbnail(jpeg: bytes) -> tuple[Optional[list[int]], int, int]:
    try:
        from PIL import Image

        with Image.open(io.BytesIO(jpeg)) as im:
            width, height = im.size
            small = im.convert("L").resize(_THUMB)
            return list(small.tobytes()), width, height
    except Exception:
        return None, 0, 0


def _mean_diff(a: Optional[list[int]], b: Optional[list[int]]) -> float:
    if not a or not b or len(a) != len(b):
        return 255.0
    return sum(abs(x - y) for x, y in zip(a, b)) / len(a)


class ScreenCapture:
    """Capture the screen, skip unchanged frames, optionally mask other apps."""

    def __init__(
        self,
        *,
        private: bool = False,
        change_threshold: float = 2.0,
        excluded_apps: Optional[set[str]] = None,
    ) -> None:
        self.private = private
        self.change_threshold = change_threshold
        self.excluded_apps: set[str] = {a.strip().lower() for a in (excluded_apps or set()) if a.strip()}
        self._last_thumb: Optional[list[int]] = None
        self._last_frame: Optional[Frame] = None

    def is_excluded(self, app: Optional[str]) -> bool:
        if not app:
            return False
        return app.strip().lower() in self.excluded_apps

    @property
    def last_frame(self) -> Optional[Frame]:
        return self._last_frame

    def _region(self) -> Optional[tuple[int, int, int, int]]:
        if not self.private:
            return None
        bounds = desktop.front_window_bounds()
        if bounds is None:
            raise RuntimeError("Private mode: could not find the frontmost app window.")
        return bounds

    def capture(self, *, force: bool = False, include_unchanged: bool = False) -> Optional[Frame]:
        """Take a frame. Returns None when nothing changed and forced is off."""
        # Exclude-apps: never capture when the frontmost app is excluded.
        try:
            front = desktop.front_app() if desktop.is_macos() else ""
        except Exception:
            front = ""
        if self.is_excluded(front):
            return None
        # Never read password fields.
        try:
            if desktop.is_macos() and desktop.is_password_field_focused():
                return None
        except Exception:
            pass
        region = self._region()
        jpeg = desktop.screenshot_bytes(region)
        thumb, width, height = _thumbnail(jpeg)
        diff = _mean_diff(self._last_thumb, thumb) if not force else 255.0
        changed = force or self._last_thumb is None or diff >= self.change_threshold
        frame = Frame(
            jpeg=jpeg,
            width=width,
            height=height,
            ts=time.time(),
            changed=changed,
            region=region,
            thumbnail=thumb,
        )
        self._last_thumb = thumb
        if changed or include_unchanged:
            self._last_frame = frame
        if not changed and not include_unchanged:
            return None
        return frame


__all__ = ["Frame", "ScreenCapture"]
