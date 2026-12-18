"""Libra text-to-speech backend (Sauron bridge, local HTTP server).

Talks to ``libra_server.py`` on 127.0.0.1:8783. The server loads its model on
the first synthesis only, so ``health()`` just asks for the voice list.
"""

from __future__ import annotations

import io
import logging
import os
import subprocess
import threading
import time
import wave
from pathlib import Path
from typing import List
from urllib.parse import urlparse

import httpx

from myjarvis.core.registry import TTSRegistry
from myjarvis.speech.tts import TTSBackend, TTSResult

logger = logging.getLogger(__name__)

_DEFAULT_URL = "http://127.0.0.1:8783"
_DEFAULT_VOICE = "nina"

# The Libra sidecar ships with the Sauron bridge. It is a separate process on
# its own venv (the model needs a newer Python), so start it when voice output
# asks for it and nothing is listening yet.
_HOME = Path.home()
_SIDECAR_PYTHON = _HOME / ".local/share/libra-tts-mcp/.venv/bin/python"
_SIDECAR_SCRIPTS = (
    _HOME / "Projects/Sauron/bridge/libra_server.py",
    _HOME / "opencode/Sauron/bridge/libra_server.py",
)
_ensure_lock = threading.Lock()
_ensure_attempted = False


@TTSRegistry.register("libra")
class LibraTTSBackend(TTSBackend):
    """Libra TTS via the local Sauron bridge."""

    backend_id = "libra"

    def __init__(self, *, base_url: str = "", timeout: float = 120.0) -> None:
        self._base_url = (
            base_url or os.environ.get("MYJARVIS_LIBRA_URL", "") or _DEFAULT_URL
        ).rstrip("/")
        self._timeout = timeout

    def synthesize(
        self,
        text: str,
        *,
        voice_id: str = "",
        speed: float = 1.0,
        output_format: str = "wav",
        language: str = "",
    ) -> TTSResult:
        voices = self._voices()
        # A voice from the settings that Libra does not know falls back to the
        # default voice, so an old setting never breaks speech.
        voice = voice_id if voice_id in voices else _DEFAULT_VOICE

        resp = httpx.post(
            f"{self._base_url}/synthesize",
            json={"text": text, "voice": voice},
            timeout=self._timeout,
        )
        resp.raise_for_status()
        audio = resp.content

        sample_rate, duration = 24000, 0.0
        try:
            with wave.open(io.BytesIO(audio), "rb") as wav:
                sample_rate = wav.getframerate()
                duration = wav.getnframes() / float(wav.getframerate() or 1)
        except wave.Error:
            logger.debug("Libra returned a non-WAV body", exc_info=True)

        return TTSResult(
            audio=audio,
            format="wav",
            duration_seconds=duration,
            voice_id=voice,
            sample_rate=sample_rate,
            metadata={"backend": "libra"},
        )

    def available_voices(self) -> List[str]:
        return self._voices()

    def health(self) -> bool:
        self._ensure_server()
        return bool(self._voices())

    def _voices(self) -> List[str]:
        try:
            resp = httpx.get(f"{self._base_url}/voices", timeout=2.0)
            resp.raise_for_status()
            return list(resp.json().get("voices", []))
        except Exception:
            return []

    def _ensure_server(self) -> None:
        """Start the Libra sidecar once when nothing answers on its port."""
        global _ensure_attempted
        if _ensure_attempted or self._voices():
            return
        with _ensure_lock:
            if _ensure_attempted:
                return
            _ensure_attempted = True
            script = self._sidecar_script()
            python = Path(
                os.environ.get("MYJARVIS_LIBRA_PYTHON", "") or _SIDECAR_PYTHON
            ).expanduser()
            if script is None or not python.exists():
                logger.debug("Libra sidecar not installed; voices stay unavailable")
                return
            port = urlparse(self._base_url).port or 8783
            log_path = _HOME / "Library/Logs/sauron-libra.log"
            try:
                log_path.parent.mkdir(parents=True, exist_ok=True)
                log = open(log_path, "ab")
                # The server runs with Python env vars for its own venv (for
                # example from launchd). The sidecar has its own Python, so
                # these must not leak into it or it fails to start.
                env = {
                    k: v
                    for k, v in os.environ.items()
                    if k
                    not in {
                        "PYTHONHOME",
                        "PYTHONPATH",
                        "PYTHONEXECUTABLE",
                        "VIRTUAL_ENV",
                        "__PYVENV_LAUNCHER__",
                    }
                }
                subprocess.Popen(
                    [str(python), str(script), str(port)],
                    cwd=str(script.parent),
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    env=env,
                    start_new_session=True,
                )
            except Exception:
                logger.debug("Could not start the Libra sidecar", exc_info=True)
                return
            for _ in range(20):
                if self._voices():
                    logger.info("Started the Libra sidecar on port %s", port)
                    return
                time.sleep(0.25)

    @staticmethod
    def _sidecar_script() -> Path | None:
        override = os.environ.get("MYJARVIS_LIBRA_SCRIPT", "")
        if override:
            path = Path(override).expanduser()
            return path if path.exists() else None
        for candidate in _SIDECAR_SCRIPTS:
            if candidate.exists():
                return candidate
        return None
