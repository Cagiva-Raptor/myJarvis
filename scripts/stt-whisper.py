#!/usr/bin/env python3
"""Whisper-transcriptie voor de STT-benchmark. Draait in de whisper-venv.

Gebruik:  whisper-venv/bin/python scripts/stt-whisper.py <model-map> <taal|->
          <wav> [<wav> ...]
Schrijft per bestand één JSON-regel: {"file": ..., "text": ...}.
"""

import json
import sys
import wave

import numpy as np
from faster_whisper import WhisperModel


def load_wav(path: str) -> np.ndarray:
    with wave.open(path, "rb") as w:
        raw = w.readframes(w.getnframes())
        channels = w.getnchannels()
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1)
    return audio


def main() -> int:
    model_dir, language, files = sys.argv[1], sys.argv[2], sys.argv[3:]
    model = WhisperModel(model_dir, device="cpu", compute_type="int8")
    for path in files:
        segments, _ = model.transcribe(
            load_wav(path), language=None if language == "-" else language, beam_size=5
        )
        text = " ".join(seg.text.strip() for seg in segments).strip()
        print(json.dumps({"file": path, "text": text}, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
