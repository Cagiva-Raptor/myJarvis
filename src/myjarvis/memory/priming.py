"""AI Priming: fixed notes that are loaded before a task.

A priming note is a markdown file in ``<config-dir>/priming``. The file name and
an optional ``tags: word, word`` line decide when the note applies: it is used
when one of those words appears in the request. Notes in an ``always``
subfolder, or whose name starts with ``_``, apply to every request.

The loader is deliberately small: no index, no database and no model call. A
note is either relevant or it is not.
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Iterable, List, Sequence

MAX_PRIMING_CHARS = 1200
MAX_PRIMING_NOTES = 2

_STOPWORDS = {
    "aan",
    "als",
    "and",
    "are",
    "bij",
    "but",
    "can",
    "dan",
    "dat",
    "deze",
    "die",
    "dit",
    "een",
    "for",
    "het",
    "hoe",
    "how",
    "ich",
    "kan",
    "met",
    "niet",
    "nog",
    "not",
    "ook",
    "the",
    "this",
    "van",
    "voor",
    "was",
    "wat",
    "when",
    "which",
    "with",
    "you",
    "your",
    "zijn",
}


def priming_dir(config: object | None = None) -> Path:
    """Return the priming directory: env override, then ``<config-dir>/priming``."""
    override = os.environ.get("MYJARVIS_PRIMING_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    from myjarvis.core.paths import get_config_dir

    return get_config_dir() / "priming"


def _keywords(text: str) -> List[str]:
    words = re.findall(r"[a-z0-9]{3,}", (text or "").lower())
    return [word for word in words if word not in _STOPWORDS]


def _note_tags(text: str) -> List[str]:
    match = re.search(r"^tags?\s*:\s*(.+)$", text, flags=re.IGNORECASE | re.MULTILINE)
    if not match:
        return []
    return [
        part.strip().lower()
        for part in re.split(r"[,;]", match.group(1))
        if part.strip()
    ]


def _note_applies(relpath: Path, text: str, query_words: Iterable[str]) -> bool:
    stem = relpath.stem.lower()
    if stem.startswith("_") or relpath.parts[0].lower() == "always":
        return True
    query = set(query_words)
    candidates = {stem, *stem.replace("-", " ").replace("_", " ").split()}
    candidates.update(_note_tags(text))
    return any(word in query for word in candidates if len(word) >= 3)


def _iter_notes(directory: Path) -> Sequence[Path]:
    if not directory.is_dir():
        return []
    return sorted(path for path in directory.rglob("*.md") if path.is_file())


def load_priming(
    query: str,
    *,
    directory: Path | str | None = None,
    config: object | None = None,
    max_chars: int = MAX_PRIMING_CHARS,
    max_notes: int = MAX_PRIMING_NOTES,
) -> str:
    """Return a priming block for *query*, or an empty string.

    Always-notes come first, then matching notes in file-name order. The block
    is cut at ``max_chars`` so one long note cannot flood the prompt.
    """
    root = Path(directory).expanduser() if directory else priming_dir(config)
    notes = _iter_notes(root)
    if not notes:
        return ""

    query_words = _keywords(query)
    selected: List[tuple[Path, str]] = []
    for path in notes:
        try:
            text = path.read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if not text:
            continue
        if _note_applies(path.relative_to(root), text, query_words):
            selected.append((path.relative_to(root), text))
        if len(selected) >= max_notes:
            break

    if not selected:
        return ""

    parts: List[str] = ["Priming notes for this task. Use them when relevant:"]
    for relpath, text in selected:
        parts.append(f"### {relpath.stem.replace('-', ' ').replace('_', ' ')}")
        parts.append(text)
    block = "\n\n".join(parts)
    if len(block) > max_chars:
        block = block[:max_chars].rsplit("\n", 1)[0] + "\n[...]"
    return block


__all__ = ["MAX_PRIMING_CHARS", "load_priming", "priming_dir"]
