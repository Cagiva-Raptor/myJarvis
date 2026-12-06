"""whisper.cpp speech-to-text backend (fully local, no API credits)."""

from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import List, Optional

from myjarvis.core.registry import SpeechRegistry
from myjarvis.speech._stubs import SpeechBackend, TranscriptionResult

logger = logging.getLogger(__name__)

_BINARY_CANDIDATES = (
    "/opt/homebrew/bin/whisper-cli",
    "/opt/homebrew/bin/whisper-cpp",
    "/usr/local/bin/whisper-cli",
    "/usr/local/bin/whisper-cpp",
)

_DETECTED_LANGUAGE = re.compile(
    r"auto-detected language:\s*([a-z]{2,3})\s*(?:\(p\s*=\s*([0-9.]+)\))?"
)

_FFMPEG_CANDIDATES = (
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
)


def _resolve_ffmpeg() -> Optional[str]:
    """Find ffmpeg even when the server started without Homebrew on PATH."""
    override = os.environ.get("MYJARVIS_FFMPEG", "").strip()
    if override:
        return override
    found = shutil.which("ffmpeg")
    if found:
        return found
    return next((path for path in _FFMPEG_CANDIDATES if os.access(path, os.X_OK)), None)


_MODEL_DIRS = (
    Path.home() / "tools" / "whisper-models",
    Path.home() / "Library" / "Application Support" / "whisper.cpp" / "models",
    Path("/opt/homebrew/share/whisper.cpp/models"),
    Path.home() / "whisper.cpp" / "models",
)


@SpeechRegistry.register("whisper-cpp")
class WhisperCppBackend(SpeechBackend):
    """Local speech-to-text through the whisper.cpp ``whisper-cli`` binary."""

    backend_id = "whisper-cpp"

    def __init__(
        self,
        model_size: str = "base",
        binary: Optional[str] = None,
        model_path: Optional[str] = None,
        preferred_language: Optional[str] = None,
        min_confidence: float = 0.75,
    ) -> None:
        self._model_size = model_size
        self._binary = binary or self._resolve_binary()
        self._model_path = model_path or self._resolve_model(model_size)
        # Language to fall back to when auto-detection is unsure. Used for the
        # second pass only; it never overrides a confident detection.
        self._preferred_language = (preferred_language or "").strip().lower() or None
        self._min_confidence = min_confidence
        self._last_error: Optional[str] = None

    @staticmethod
    def _resolve_binary() -> Optional[str]:
        override = os.environ.get("MYJARVIS_WHISPER_CLI", "").strip()
        if override:
            return override
        found = shutil.which("whisper-cli") or shutil.which("whisper-cpp")
        if found:
            return found
        return next(
            (path for path in _BINARY_CANDIDATES if os.access(path, os.X_OK)), None
        )

    @staticmethod
    def _resolve_model(model_size: str) -> Optional[str]:
        override = os.environ.get("MYJARVIS_WHISPER_MODEL", "").strip()
        if override:
            return override

        wanted = f"ggml-{model_size}.bin"
        for directory in _MODEL_DIRS:
            candidate = directory / wanted
            if candidate.is_file():
                return str(candidate)

        # The configured size may not be downloaded; any real Whisper model
        # beats falling back to the paid API, so take the best one available.
        preference = ("small", "base", "medium", "large-v3", "tiny")
        for size in preference:
            for directory in _MODEL_DIRS:
                candidate = directory / f"ggml-{size}.bin"
                if candidate.is_file():
                    logger.warning(
                        "Whisper model %r not found; using %s instead",
                        wanted,
                        candidate,
                    )
                    return str(candidate)
        return None

    def transcribe(
        self,
        audio: bytes,
        *,
        format: str = "wav",
        language: Optional[str] = None,
    ) -> TranscriptionResult:
        """Transcribe audio bytes with whisper.cpp."""
        if not self._binary:
            self._last_error = "whisper-cli not found (brew install whisper-cpp)"
            raise RuntimeError(self._last_error)
        if not self._model_path:
            self._last_error = "No ggml Whisper model found"
            raise RuntimeError(self._last_error)

        suffix = f".{format.lstrip('.')}"
        with tempfile.TemporaryDirectory(prefix="jarvis-stt-") as tmpdir:
            source = Path(tmpdir) / f"input{suffix}"
            source.write_bytes(audio)
            wav_path = self._to_wav(source, Path(tmpdir) / "audio.wav")

            if language:
                text, detected, probability = self._run_once(wav_path, language)
                detected = detected or language
            else:
                text, detected, probability = self._run_once(wav_path, "auto")
                # Short clips are exactly where auto-detection lies: 1.7 s of
                # "Hallo, wie ben je?" is heard as English (p≈0.58) and then
                # rendered as an English hallucination. When the detection is
                # not confident, ask again in the preferred language; a
                # confident detection is never overridden.
                unsure = probability is None or probability < self._min_confidence
                if (
                    self._preferred_language
                    and unsure
                    and detected != self._preferred_language
                ):
                    retry_text, _, _ = self._run_once(
                        wav_path, self._preferred_language
                    )
                    if retry_text.strip():
                        text = retry_text
                        detected = self._preferred_language
                        probability = None

        self._last_error = None
        return TranscriptionResult(
            text=text,
            language=detected or language or None,
            confidence=probability,
            duration_seconds=0.0,
            segments=[],
        )

    def _run_once(
        self, wav_path: Path, language: str
    ) -> tuple[str, Optional[str], Optional[float]]:
        """Run whisper-cli once and return (text, detected language, confidence)."""
        cmd = [
            self._binary or "",
            "-m",
            self._model_path or "",
            "-f",
            str(wav_path),
            "-nt",
            "-l",
            language,
        ]
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=300,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            self._last_error = "whisper-cli timed out"
            raise RuntimeError(self._last_error) from exc
        except OSError as exc:
            self._last_error = f"Could not run whisper-cli: {exc}"
            raise RuntimeError(self._last_error) from exc

        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip().splitlines()
            self._last_error = detail[-1] if detail else f"exit code {proc.returncode}"
            raise RuntimeError(f"whisper-cli failed: {self._last_error}")

        text = " ".join(
            line.strip() for line in proc.stdout.splitlines() if line.strip()
        ).strip()

        # whisper.cpp reports the auto-detected language (with its probability)
        # on stderr; pass it on so callers can route voices by language.
        detected: Optional[str] = None
        probability: Optional[float] = None
        match = _DETECTED_LANGUAGE.search(proc.stderr or "")
        if match:
            detected = match.group(1)
            try:
                probability = float(match.group(2))
            except (TypeError, ValueError):
                probability = None
        return text, detected, probability

    @staticmethod
    def _to_wav(source: Path, target: Path) -> Path:
        """Normalise any recorded format to 16 kHz mono PCM for whisper.cpp."""
        ffmpeg = _resolve_ffmpeg()
        if ffmpeg is None:
            if source.suffix.lower() == ".wav":
                return source
            raise RuntimeError("ffmpeg is required to transcribe non-WAV audio")

        proc = subprocess.run(
            [
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                str(source),
                "-ar",
                "16000",
                "-ac",
                "1",
                "-c:a",
                "pcm_s16le",
                str(target),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0 or not target.is_file():
            raise RuntimeError(f"ffmpeg could not decode audio: {proc.stderr.strip()}")
        return target

    def health(self) -> bool:
        """The backend is ready when both the binary and a model exist."""
        if self._binary and self._model_path and Path(self._model_path).is_file():
            self._last_error = None
            return True
        if not self._binary:
            self._last_error = "whisper-cli not found"
        elif not self._model_path:
            self._last_error = "No ggml Whisper model found"
        return False

    def last_error(self) -> Optional[str]:
        return self._last_error

    def supported_formats(self) -> List[str]:
        return ["wav", "mp3", "m4a", "ogg", "flac", "webm", "mp4", "aiff", "caf"]
