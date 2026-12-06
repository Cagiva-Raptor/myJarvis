"""Long-lived Supertonic 3 TTS worker.

Runs inside the Supertonic virtualenv (``MYJARVIS_SUPERTONIC_PYTHON``) and
speaks a line-delimited JSON protocol on stdin/stdout. One 99M-parameter ONNX
model speaks every supported language, so there is no per-language process and
no PyTorch/MPS state that can grow between replies.
"""

from __future__ import annotations

import base64
import gc
import json
import os
import re
import sys
import tempfile

SAMPLE_RATE = 44100
MAX_CHUNK = 280  # characters per synthesis chunk
MAX_TEXT = 6000  # hard cap per request (~2-3 minutes of speech)
DEFAULT_VOICE = os.environ.get("MYJARVIS_SUPERTONIC_VOICE", "M1")
STEPS = int(os.environ.get("MYJARVIS_SUPERTONIC_STEPS", "8"))
CHUNK_SILENCE = 0.18  # seconds of silence between chunks
VOICES = tuple(f"M{i}" for i in range(1, 6)) + tuple(f"F{i}" for i in range(1, 6))


def _send(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


_SENTENCE_END = re.compile(r"(?<=[.!?…:;])\s+|\n+")


def _chunks(text: str, limit: int = MAX_CHUNK) -> list[str]:
    """Split *text* on sentence boundaries, then hard-wrap long sentences.

    Bounded chunks keep a single generation short, which is the difference
    between a bounded amount of work and a multi-gigabyte blow-up.
    """
    chunks: list[str] = []
    for sentence in _SENTENCE_END.split(text):
        sentence = sentence.strip()
        while len(sentence) > limit:
            cut = sentence.rfind(" ", 0, limit)
            cut = cut if cut > 0 else limit
            chunks.append(sentence[:cut].strip())
            sentence = sentence[cut:].strip()
        if sentence:
            chunks.append(sentence)
    return chunks


def main() -> None:
    import numpy as np
    import soundfile as sf
    from supertonic import TTS

    tts = TTS(auto_download=True)
    styles: dict[str, object] = {}

    def style_for(name: str):
        if name not in styles:
            styles[name] = tts.get_voice_style(voice_name=name)
        return styles[name]

    # Load the default voice eager so the first real request is not the one
    # paying for the style lookup.
    style_for(DEFAULT_VOICE)

    _send(
        {
            "ready": True,
            "voices": list(VOICES),
            "sample_rate": SAMPLE_RATE,
            "device": "cpu",
        }
    )

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as exc:
            _send({"ok": False, "error": f"bad request: {exc}"})
            continue

        if req.get("op") == "ping":
            _send({"ok": True, "pong": True})
            continue

        text = (req.get("text") or "").strip()[:MAX_TEXT]
        if not text:
            _send({"ok": False, "error": "empty text"})
            continue

        voice = req.get("voice") or DEFAULT_VOICE
        if voice not in VOICES:
            voice = DEFAULT_VOICE
        lang = req.get("language") or "na"
        try:
            speed = float(req.get("speed") or 1.0)
        except (TypeError, ValueError):
            speed = 1.0
        speed = min(2.0, max(0.7, speed))

        path = None
        pieces: list = []
        try:
            chunks = _chunks(text)
            for chunk in chunks:
                wav, _ = tts.synthesize(
                    text=chunk,
                    voice_style=style_for(voice),
                    total_steps=STEPS,
                    speed=speed,
                    max_chunk_length=MAX_CHUNK,
                    lang=lang,
                )
                pieces.append(np.asarray(wav).reshape(-1))
            audio = pieces[0]
            if len(pieces) > 1:
                gap = np.zeros(int(SAMPLE_RATE * CHUNK_SILENCE), dtype=audio.dtype)
                parts = [pieces[0]]
                for piece in pieces[1:]:
                    parts.extend((gap, piece))
                audio = np.concatenate(parts)

            handle, path = tempfile.mkstemp(suffix=".wav", prefix="supertonic-")
            os.close(handle)
            sf.write(path, audio, SAMPLE_RATE, subtype="PCM_16")
            with open(path, "rb") as fh:
                data = fh.read()
            _send(
                {
                    "ok": True,
                    "audio_b64": base64.b64encode(data).decode("ascii"),
                    "sample_rate": SAMPLE_RATE,
                    "voice_id": voice,
                    "duration_s": round(len(audio) / SAMPLE_RATE, 3),
                    "chunks": len(chunks),
                    "language": lang,
                }
            )
        except Exception as exc:  # noqa: BLE001 - report to the parent process
            _send({"ok": False, "error": f"{type(exc).__name__}: {exc}"})
        finally:
            if path and os.path.exists(path):
                try:
                    os.unlink(path)
                except OSError:
                    pass
            pieces.clear()
            gc.collect()


if __name__ == "__main__":
    main()
