"""Parakeet speech-to-text backend on transcribe.cpp (local, GGUF, Metal).

Uses the same engine and model family as Handy: a Parakeet TDT 0.6B v3 GGUF
model (``parakeet-tdt-0.6b-v3-Q4_K_M.gguf``) run through the transcribe.cpp
CLI. Both live under the Jarvis data dir:

* ``~/.myjarvis/engines/transcribe-cpp/transcribe-cpp``
* ``~/.myjarvis/models/parakeet-*.gguf``

Whisper.cpp stays the fallback backend when this engine or model is missing.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import List, Optional

from myjarvis.core.paths import get_config_dir
from myjarvis.core.registry import SpeechRegistry
from myjarvis.speech._stubs import SpeechBackend, TranscriptionResult
from myjarvis.speech.audio_utils import (
    _MIN_AUDIO_PEAK,
    _MIN_SPEECH_DURATION_SECONDS,
    _analyze_wav,
    _to_wav,
)


def _engine_dirs() -> List[Path]:
    dirs = [
        get_config_dir() / "engines" / "transcribe-cpp",
        Path.home() / ".myjarvis" / "engines" / "transcribe-cpp",
    ]
    return dirs


def _model_dirs() -> List[Path]:
    return [
        get_config_dir() / "models",
        Path.home() / ".myjarvis" / "models",
    ]


@SpeechRegistry.register("parakeet")
class ParakeetCppBackend(SpeechBackend):
    """Local speech-to-text through the transcribe.cpp CLI and a Parakeet GGUF."""

    backend_id = "parakeet"

    def __init__(
        self,
        binary: Optional[str] = None,
        model_path: Optional[str] = None,
        preferred_language: Optional[str] = None,
        stt_language: Optional[str] = None,
    ) -> None:
        self._binary = binary or self._resolve_binary()
        self._model_path = model_path or self._resolve_model()
        env_lang = os.environ.get("MYJARVIS_STT_LANGUAGE", "").strip().lower() or None
        self._stt_language = (stt_language or env_lang or preferred_language or "").strip().lower() or None
        self._preferred_language = (preferred_language or self._stt_language or "").strip().lower() or None
        self._last_error: Optional[str] = None

    @staticmethod
    def _resolve_binary() -> Optional[str]:
        override = os.environ.get("MYJARVIS_PARAKEEET_BIN", "").strip()
        if override:
            return override
        found = shutil.which("transcribe-cpp") or shutil.which("opencode-voice-transcribe")
        if found:
            return found
        for directory in _engine_dirs():
            for name in ("transcribe-cpp", "opencode-voice-transcribe"):
                candidate = directory / name
                if candidate.is_file() and os.access(candidate, os.X_OK):
                    return str(candidate)
        return None

    @staticmethod
    def _resolve_model() -> Optional[str]:
        override = os.environ.get("MYJARVIS_PARAKEEET_MODEL", "").strip()
        if override:
            return override
        for directory in _model_dirs():
            if not directory.is_dir():
                continue
            # Prefer the multilingual v3 model; take any Parakeet GGUF else.
            candidates = sorted(directory.glob("parakeet*.gguf"))
            preferred = [c for c in candidates if "v3" in c.name.lower()]
            for candidate in preferred + candidates:
                if candidate.is_file():
                    return str(candidate)
        return None

    def transcribe(
        self,
        audio: bytes,
        *,
        format: str = "wav",
        language: Optional[str] = None,
    ) -> TranscriptionResult:
        """Transcribe audio bytes with Parakeet on transcribe.cpp."""
        if not self._binary:
            self._last_error = "transcribe-cpp binary not found"
            raise RuntimeError(self._last_error)
        if not self._model_path:
            self._last_error = "No Parakeet GGUF model found"
            raise RuntimeError(self._last_error)

        suffix = f".{format.lstrip('.')}"
        with tempfile.TemporaryDirectory(prefix="jarvis-stt-") as tmpdir:
            source = Path(tmpdir) / f"input{suffix}"
            source.write_bytes(audio)
            wav_path = _to_wav(source, Path(tmpdir) / "audio.wav")
            duration, peak = _analyze_wav(wav_path)
            if duration < _MIN_SPEECH_DURATION_SECONDS or peak < _MIN_AUDIO_PEAK:
                self._last_error = None
                return TranscriptionResult(
                    text="",
                    language=language or None,
                    confidence=None,
                    duration_seconds=duration,
                    segments=[],
                )
            # Handy does NOT pass a language hint: Parakeet detects the
            # language automatically. Passing --language can cause the model
            # to mishear Dutch as Russian. So we never pass a language hint.
            text = self._run_once(wav_path, None)
            effective_language = None
            # If the result still contains Cyrillic, retry once more without
            # any hint (should be the same, but guards against flukes).
            if any('\u0400' <= ch <= '\u04ff' for ch in text):
                retry = self._run_once(wav_path, None)
                if retry.strip() and not any('\u0400' <= ch <= '\u04ff' for ch in retry):
                    text = retry

        self._last_error = None
        return TranscriptionResult(
            text=text,
            language=effective_language or _script_language(text),
            confidence=None,
            duration_seconds=duration,
            segments=[],
        )

    def _run_once(self, wav_path: Path, language: Optional[str]) -> str:
        cmd = [
            self._binary or "",
            "--model",
            self._model_path or "",
            "--file",
            str(wav_path),
        ]
        if language:
            cmd.extend(["--language", language])
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=300,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            self._last_error = "transcribe-cpp timed out"
            raise RuntimeError(self._last_error) from exc
        except OSError as exc:
            self._last_error = f"Could not run transcribe-cpp: {exc}"
            raise RuntimeError(self._last_error) from exc

        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip().splitlines()
            tail = " ".join(detail[-3:]) if detail else f"exit code {proc.returncode}"
            self._last_error = tail
            raise RuntimeError(f"transcribe-cpp failed: {tail}")

        return " ".join(
            line.strip() for line in proc.stdout.splitlines() if line.strip()
        ).strip()

    def health(self) -> bool:
        """Ready when both the transcribe-cpp binary and a Parakeet model exist."""
        if self._binary and self._model_path and Path(self._model_path).is_file():
            self._last_error = None
            return True
        if not self._binary:
            self._last_error = "transcribe-cpp binary not found"
        elif not self._model_path:
            self._last_error = "No Parakeet GGUF model found"
        return False

    def last_error(self) -> Optional[str]:
        return self._last_error

    def supported_formats(self) -> List[str]:
        return ["wav", "mp3", "m4a", "ogg", "flac", "webm", "mp4", "aiff", "caf"]


def _script_language(text: str) -> Optional[str]:
    """Language hint from the script alone: Cyrillic means Russian output."""
    if any("\u0400" <= ch <= "\u04ff" for ch in text):
        return "ru"
    return None
