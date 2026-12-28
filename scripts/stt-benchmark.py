#!/usr/bin/env python3
"""STT benchmark: run a speech model over labelled WAV files.

Map met opnames: elk <naam>.wav met een <naam>.txt (de verwachte tekst).
Gebruik:  python3 scripts/stt-benchmark.py <set-map> [--engine parakeet|whisper]
          [--language nl|en]

Engines:
  parakeet  de app-backend (transcribe-cpp CLI). De taalhint wordt hier niet gebruikt.
  whisper   faster-whisper (whisper-small, in ~/.myjarvis/stt-bench/whisper-venv).
            --language stuurt de taal mee; zonder --language detecteert Whisper zelf.

Elke run wordt bewaard in <set-map>/results/ als JSON, zodat resultaten per
microfoon, taal en engine bij de opnames blijven.
"""

from __future__ import annotations

import argparse
import glob
import json
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

CLI = Path.home() / ".myjarvis/engines/transcribe-cpp/transcribe-cpp"
MODEL = Path.home() / ".myjarvis/models/parakeet-tdt-0.6b-v3-Q4_K_M.gguf"
BENCH = Path.home() / ".myjarvis/stt-bench"
WHISPER_PY = BENCH / "whisper-venv/bin/python"
WHISPER_MODEL = glob.glob(
    str(
        Path.home()
        / ".cache/huggingface/hub/models--Systran--faster-whisper-small/snapshots/*"
    )
)
HERE = Path(__file__).resolve().parent
CYRILLIC = re.compile("[\u0400-\u04ff]")


def norm(text: str) -> str:
    return re.sub(r"[^\w\s]", "", text.lower()).strip()


def parakeet(wav: Path) -> str:
    cmd = [str(CLI), "--model", str(MODEL), "--file", str(wav)]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300, check=False)
    if proc.returncode != 0:
        return f"<fout {proc.returncode}>"
    return " ".join(line.strip() for line in proc.stdout.splitlines() if line.strip())


def whisper_batch(wavs: list[Path], language: str | None) -> dict[str, str]:
    if not WHISPER_MODEL:
        raise SystemExit("faster-whisper-small niet gevonden in de Hugging Face-cache.")
    cmd = [
        str(WHISPER_PY),
        str(HERE / "stt-whisper.py"),
        WHISPER_MODEL[0],
        language or "-",
        *map(str, wavs),
    ]
    proc = subprocess.run(
        cmd, capture_output=True, text=True, timeout=1800, check=False
    )
    if proc.returncode != 0:
        raise SystemExit(f"whisper faalde: {proc.stderr.strip()[-400:]}")
    out = {}
    for line in proc.stdout.splitlines():
        if line.strip():
            row = json.loads(line)
            out[Path(row["file"]).name] = row["text"]
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("folder", type=Path)
    parser.add_argument("--engine", choices=["parakeet", "whisper"], default="parakeet")
    parser.add_argument("--language", default=None)
    args = parser.parse_args()

    pairs = [(w, w.with_suffix(".txt")) for w in sorted(args.folder.glob("*.wav"))]
    pairs = [(w, t) for w, t in pairs if t.exists()]
    if not pairs:
        print("Geen <naam>.wav + <naam>.txt paren gevonden.", file=sys.stderr)
        return 1

    outputs = (
        whisper_batch([w for w, _ in pairs], args.language)
        if args.engine == "whisper"
        else {}
    )

    now = datetime.now()
    items = []
    print(f"{'opname':<28} {'verwacht':<24} {'STT':<24} ok  cyr")
    for wav, txt in pairs:
        expected = txt.read_text(encoding="utf-8").strip()
        got = outputs.get(wav.name, "") if args.engine == "whisper" else parakeet(wav)
        ok = norm(got) == norm(expected)
        has_cyr = bool(CYRILLIC.search(got))
        items.append(
            {
                "file": wav.name,
                "expected": expected,
                "stt": got,
                "exact": ok,
                "cyrillic": has_cyr,
            }
        )
        print(
            f"{wav.name:<28} {expected:<24} {got:<24} "
            f"{'✔' if ok else '✘'}   {'⚠' if has_cyr else ''}"
        )

    total = len(items)
    exact = sum(i["exact"] for i in items)
    cyr = sum(i["cyrillic"] for i in items)
    print(
        f"\nengine: {args.engine}  exact: {exact}/{total}  "
        f"cyrillisch: {cyr}/{total}  taal: {args.language or 'auto'}"
    )

    results_dir = args.folder / "results"
    results_dir.mkdir(exist_ok=True)
    out = results_dir / f"{now:%Y%m%d-%H%M%S}-{args.engine}.json"
    out.write_text(
        json.dumps(
            {
                "time": now.isoformat(timespec="seconds"),
                "device": args.folder.parent.name,
                "language": args.folder.name,
                "engine": args.engine,
                "hint": args.language,
                "exact": exact,
                "total": total,
                "cyrillic": cyr,
                "items": items,
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    print(f"Resultaat opgeslagen: {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
