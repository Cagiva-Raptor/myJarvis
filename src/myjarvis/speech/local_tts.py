"""Local, multilingual text-to-speech through Supertonic 3.

No API credits involved: one 99M-parameter ONNX model (``supertonic-3``) speaks
Dutch, English, Spanish and 28 other languages on CPU, so there is no
per-language routing and no PyTorch/MPS state that grows between replies.

Leak guards (this backend used to balloon to ~8 GB and wedge the machine):

* a worker that times out, sends garbage or dies is **killed**, not left
  generating in the background;
* text is split into sentence-sized chunks before it reaches the model;
* each request has a hard 90 s budget, and a request that cannot get the worker
  fails fast instead of queueing behind a stuck one.
"""

from __future__ import annotations

import base64
import json
import logging
import os
import select
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Dict, List, Optional

from myjarvis.core.registry import TTSRegistry
from myjarvis.speech.tts import TTSBackend, TTSResult

logger = logging.getLogger(__name__)

_WORKERS_DIR = Path(__file__).resolve().parent / "workers"

_DEFAULT_PYTHON = "~/.local/share/supertonic-tts/.venv/bin/python"
_PYTHON_ENV = "MYJARVIS_SUPERTONIC_PYTHON"

SUPERTONIC_VOICES = tuple(f"M{i}" for i in range(1, 6)) + tuple(
    f"F{i}" for i in range(1, 6)
)
DEFAULT_VOICE = os.environ.get("MYJARVIS_SUPERTONIC_VOICE", "M1")

# ISO-639-1 codes the supertonic-3 checkpoint speaks. Anything else falls back
# to "na", which renders language-agnostically instead of guessing.
SUPPORTED_LANGUAGES = frozenset(
    """
    en ko ja ar bg cs da de el es et fi fr hi hr hu id it lt lv nl pl pt ro ru
    sk sl sv tr uk vi
    """.split()
)
FALLBACK_LANGUAGE = "na"

REQUEST_TIMEOUT = 90.0  # seconds per synthesis request
STARTUP_TIMEOUT = 600.0  # the first start may download the model (~400 MB)
MAX_TEXT_CHARS = 6000

DUTCH = "nl"

_DUTCH_WORDS = {
    "de",
    "het",
    "een",
    "ik",
    "je",
    "jij",
    "niet",
    "van",
    "dat",
    "wat",
    "hoe",
    "waarom",
    "voor",
    "met",
    "zijn",
    "kan",
    "kun",
    "mij",
    "mijn",
    "wij",
    "jullie",
    "ook",
    "nog",
    "maar",
    "wel",
    "geen",
    "dit",
    "deze",
    "heb",
    "hebt",
    "heeft",
    "graag",
    "even",
    "hier",
    "daar",
    "omdat",
    "goed",
    "morgen",
    "vandaag",
    "als",
    "dan",
    "worden",
    "wordt",
    "bij",
}
_SPANISH_WORDS = {
    "el",
    "los",
    "las",
    "una",
    "que",
    "por",
    "para",
    "con",
    "pero",
    "como",
    "está",
    "estás",
    "muy",
    "también",
    "hay",
    "puedo",
    "quiero",
    "gracias",
    "hola",
    "hoy",
    "mañana",
    "porque",
    "cuando",
    "donde",
}


def _tokens(text: str) -> List[str]:
    cleaned = "".join(ch.lower() if ch.isalpha() else " " for ch in text)
    return [word for word in cleaned.split() if word]


def detect_language(text: str) -> str:
    """Cheap nl/en/es guess for when the caller did not pass a language."""
    words = _tokens(text)
    if not words:
        return "en"
    lower = text.lower()
    if any(flag in lower for flag in "¿¡ñ"):
        return "es"
    dutch = sum(1 for word in words if word in _DUTCH_WORDS)
    spanish = sum(1 for word in words if word in _SPANISH_WORDS)
    # Dutch-only digraphs are a strong tell ("ij", "aa", "oe", "uu", "sch").
    dutch += sum(
        0.5
        for word in words
        if any(pair in word for pair in ("ij", "aa", "oe", "uu", "sch"))
    )
    if dutch >= 2 and dutch > spanish:
        return DUTCH
    if spanish >= 2 and spanish > dutch:
        return "es"
    return "en"


class _WorkerError(RuntimeError):
    pass


class _Worker:
    """One long-lived Python worker speaking line-delimited JSON."""

    def __init__(
        self, name: str, script: str, timeout: float = REQUEST_TIMEOUT
    ) -> None:
        self.name = name
        self._script = _WORKERS_DIR / script
        self._timeout = timeout
        self._proc: Optional[subprocess.Popen[str]] = None
        self._lock = threading.Lock()
        self._info: Dict[str, object] = {}
        self._log = None
        self._log_path: Optional[Path] = None

    @property
    def python(self) -> str:
        raw = os.environ.get(_PYTHON_ENV, "") or _DEFAULT_PYTHON
        return os.path.expanduser(raw)

    def healthy(self) -> bool:
        return Path(self.python).exists() and self._script.exists()

    def _start(self) -> None:
        if self._proc is not None and self._proc.poll() is None:
            return
        if not self.healthy():
            raise _WorkerError(
                f"{self.name} worker unavailable (python: {self.python})"
            )
        logger.info("Starting %s TTS worker: %s", self.name, self.python)
        # Model loading and generation progress go to a log next to the other
        # temp files, so a broken engine can be diagnosed without a terminal.
        log_path = Path(tempfile.gettempdir()) / f"myjarvis-tts-{self.name}.log"
        self._log_path = log_path
        self._log = open(log_path, "w", buffering=1)  # noqa: SIM115 - lives with the worker
        # The worker runs in its own Supertonic venv, possibly on a different
        # Python version. PYTHONHOME/PYTHONPATH from the server (set by the
        # macOS launcher) would point it at the server's stdlib and make it
        # exit before startup with "No module named 'encodings'".
        worker_env = {
            key: value
            for key, value in os.environ.items()
            if key not in ("PYTHONHOME", "PYTHONPATH")
        }
        worker_env["PYTHONUNBUFFERED"] = "1"
        self._proc = subprocess.Popen(
            [self.python, str(self._script)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=self._log,
            text=True,
            bufsize=1,
            env=worker_env,
        )
        hello = self._read_line(timeout=STARTUP_TIMEOUT)
        if not hello.get("ready"):
            self.close()
            raise _WorkerError(f"{self.name} worker did not start: {hello}")
        self._info = hello
        logger.info("%s TTS worker ready (voices: %s)", self.name, hello.get("voices"))

    def _read_line(self, timeout: float) -> Dict[str, object]:
        proc = self._proc
        if proc is None or proc.stdout is None:
            raise _WorkerError(f"{self.name} worker is not running")
        ready, _, _ = select.select([proc.stdout], [], [], timeout)
        if not ready:
            raise _WorkerError(f"{self.name} worker timed out")
        line = proc.stdout.readline()
        if not line:
            detail = self._exit_detail()
            raise _WorkerError(f"{self.name} worker exited{detail}")
        try:
            return json.loads(line)
        except json.JSONDecodeError as exc:
            raise _WorkerError(
                f"{self.name} worker sent invalid JSON: {line[:200]}"
            ) from exc

    def _exit_detail(self) -> str:
        """Return the last error line from the worker log, if there is one."""
        if self._log_path is None or not self._log_path.exists():
            return ""
        try:
            lines = [
                ln.strip()
                for ln in self._log_path.read_text(errors="replace").splitlines()
                if ln.strip()
            ]
        except OSError:
            return ""
        for line in reversed(lines):
            if "Error" in line or "error" in line:
                return f": {line}"
        return f": {lines[-1]}" if lines else ""

    def request(self, payload: Dict[str, object], timeout: float) -> Dict[str, object]:
        # Never queue behind a stuck worker: the caller gets a clean error and
        # the process is killed below.
        if not self._lock.acquire(timeout=timeout):
            raise _WorkerError(f"{self.name} worker busy")
        try:
            self._start()
            assert self._proc is not None and self._proc.stdin is not None
            try:
                self._proc.stdin.write(json.dumps(payload) + "\n")
                self._proc.stdin.flush()
                return self._read_line(timeout)
            except (_WorkerError, BrokenPipeError, OSError) as exc:
                # A wedged worker holds the model and possibly a huge partial
                # generation in memory. Kill it so the next call starts clean.
                logger.warning("Restarting %s TTS worker after: %s", self.name, exc)
                self.close()
                if isinstance(exc, _WorkerError):
                    raise
                raise _WorkerError(f"{self.name} worker pipe closed: {exc}") from exc
        finally:
            self._lock.release()

    @property
    def sample_rate(self) -> int:
        try:
            return int(self._info.get("sample_rate") or 44100)  # type: ignore[arg-type]
        except (TypeError, ValueError):
            return 44100

    def close(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
            proc.terminate()
            proc.wait(timeout=10)
        except Exception:  # noqa: BLE001 - best effort shutdown
            try:
                proc.kill()
            except Exception:  # noqa: BLE001 - already gone
                pass
        finally:
            # Reap the child so a killed worker cannot linger as a zombie.
            try:
                proc.wait(timeout=5)
            except Exception:  # noqa: BLE001 - best effort
                pass
            if self._log is not None:
                self._log.close()
                self._log = None


@TTSRegistry.register("local")
class LocalLanguageTTSBackend(TTSBackend):
    """Speak every supported language with one local Supertonic 3 model."""

    backend_id = "local"

    def __init__(self) -> None:
        self._supertonic = _Worker(
            "supertonic", "supertonic_worker.py", timeout=REQUEST_TIMEOUT
        )

    def synthesize(
        self,
        text: str,
        *,
        voice_id: str = "",
        speed: float = 1.0,
        output_format: str = "wav",
        language: Optional[str] = None,
    ) -> TTSResult:
        text = (text or "").strip()
        if not text:
            raise ValueError("text is empty")
        if len(text) > MAX_TEXT_CHARS:
            text = text[:MAX_TEXT_CHARS]

        lang = (language or "").strip().lower() or detect_language(text)
        if lang not in SUPPORTED_LANGUAGES:
            lang = FALLBACK_LANGUAGE
        voice = voice_id if voice_id in SUPERTONIC_VOICES else DEFAULT_VOICE

        reply = self._supertonic.request(
            {"text": text, "language": lang, "voice": voice, "speed": speed or 1.0},
            timeout=REQUEST_TIMEOUT,
        )
        if not reply.get("ok"):
            raise _WorkerError(f"supertonic: {reply.get('error')}")

        return TTSResult(
            audio=base64.b64decode(str(reply.get("audio_b64", ""))),
            format="wav",
            duration_seconds=float(reply.get("duration_s") or 0.0),
            voice_id=str(reply.get("voice_id") or voice),
            sample_rate=int(reply.get("sample_rate") or self._supertonic.sample_rate),
            metadata={
                "backend": "supertonic",
                "language": lang,
                "chunks": reply.get("chunks"),
            },
        )

    def available_voices(self) -> List[str]:
        return list(SUPERTONIC_VOICES)

    def health(self) -> bool:
        return self._supertonic.healthy()

    def close(self) -> None:
        self._supertonic.close()


__all__ = ["LocalLanguageTTSBackend", "detect_language"]
