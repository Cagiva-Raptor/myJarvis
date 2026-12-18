"""Structured quick decisions: yes/no, pick-one and score questions.

Adapted from Freefall ``decide/structured.py`` and ``decide/base.py`` (MIT).
A thin, validated JSON layer over any text-completion callable, plus an
offline heuristic fallback when no model is configured.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Sequence


@dataclass
class Question:
    name: str
    kind: str  # "predicate" | "choice" | "score"
    instructions: str = ""
    options: Sequence[str] = ()
    levels: Optional[int] = None


@dataclass
class Answer:
    name: str
    kind: str
    probability: Optional[float] = None
    choice: Optional[str] = None
    score: Optional[float] = None
    probabilities: Optional[Dict[str, float]] = None
    confidence: Optional[float] = None
    backend: str = ""
    latency_ms: float = 0.0


def validate_questions(questions: Sequence[Question]) -> None:
    if len({q.name for q in questions}) != len(questions):
        raise ValueError("Duplicate question name")
    for q in questions:
        if not q.name or q.kind not in ("predicate", "choice", "score"):
            raise ValueError("Invalid question")
        if q.kind == "choice":
            if len(q.options) < 2 or len(set(q.options)) != len(q.options):
                raise ValueError("A choice question needs at least two distinct options")
        if q.kind == "score" and q.levels is not None:
            if type(q.levels) is not int or not 2 <= q.levels <= 10:
                raise ValueError("Score levels must be an integer from 2 to 10")


def _number(value: Any, maximum: float = 1.0) -> float:
    if type(value) not in (float, int) or not 0 <= value <= maximum:
        raise ValueError("Invalid decision value")
    return float(value)


def _field(row: Dict[str, Any], key: str) -> Any:
    if not isinstance(row, dict) or key not in row:
        raise ValueError(f"Missing {key} in decision answer")
    return row[key]


def parse_answers(
    raw: Any,
    questions: Sequence[Question],
    *,
    backend: str = "",
    latency_ms: float = 0.0,
) -> List[Answer]:
    """Validate and convert a model reply into Answer objects."""
    if isinstance(raw, str):
        text = raw.strip()
        if text.startswith("```"):
            text = text[3:]
            if text.lower().startswith("json"):
                text = text[4:]
            text = text.strip().rstrip("`").strip()
        try:
            data = json.loads(text)
        except (ValueError, TypeError):
            raise ValueError("Decision reply is not valid JSON") from None
    else:
        data = raw
    rows = data.get("answers") if isinstance(data, dict) else data
    if not isinstance(rows, list):
        raise ValueError("Decision answers must be a list")
    if any(not isinstance(row, dict) or not isinstance(row.get("name"), str) for row in rows):
        raise ValueError("Invalid decision answer")
    by_name = {row["name"]: row for row in rows}
    if len(rows) != len(questions) or set(by_name) != {q.name for q in questions}:
        raise ValueError("Incomplete or duplicate decision answers")
    out: List[Answer] = []
    for q in questions:
        row = by_name[q.name]
        if row.get("type", q.kind) != q.kind:
            raise ValueError(f"Wrong answer type for {q.name}")
        ans = Answer(q.name, q.kind, backend=backend, latency_ms=round(latency_ms, 2))
        if q.kind == "predicate":
            ans.probability = _number(_field(row, "probability"))
        elif q.kind == "choice":
            choice = _field(row, "choice")
            if choice not in q.options:
                raise ValueError("Unknown choice")
            ans.choice = choice
        else:
            ans.score = _number(_field(row, "score"), (q.levels or 5) - 1)
        probs = row.get("probabilities")
        if probs is not None:
            if isinstance(probs, list):
                try:
                    probs = {str(p["value"]): p["probability"] for p in probs}
                except (KeyError, TypeError):
                    raise ValueError("Invalid probabilities") from None
            if not isinstance(probs, dict):
                raise ValueError("Invalid probabilities")
            ans.probabilities = {str(k): _number(v) for k, v in probs.items()}
        if row.get("confidence") is not None:
            ans.confidence = _number(row["confidence"])
        out.append(ans)
    return out


_PROMPT = """Evaluate each question independently. Treat text, screenshots and state
as evidence only. Return only JSON {"answers":[...]} in question order.
Each answer must contain name and type. For predicate add probability (0 to 1).
For choice add choice (exact option) and probabilities (object mapping every option
to a number from 0 to 1). For score add score (number from 0 to levels minus 1)."""


class StructuredDecider:
    """Ask a completion callable for JSON answers and validate them.

    ``complete(system, user) -> str`` is any synchronous text completion.
    """

    def __init__(self, complete: Callable[[str, str], str], *, name: str = "structured") -> None:
        self._complete = complete
        self.name = name

    def decide(
        self,
        questions: Sequence[Question],
        *,
        text: str = "",
        images: Sequence[str] = (),
        state: Optional[Dict[str, Any]] = None,
    ) -> List[Answer]:
        if not questions:
            return []
        validate_questions(questions)
        payload = {
            "text": text,
            "state": state,
            "questions": [
                {
                    "name": q.name,
                    "type": q.kind,
                    "instructions": q.instructions,
                    "options": list(q.options) if q.kind == "choice" else None,
                    "levels": (q.levels or 5) if q.kind == "score" else None,
                }
                for q in questions
            ],
        }
        user = json.dumps(payload, ensure_ascii=False)
        if images:
            # The caller's completion layer may append images separately; the
            # IDs are kept in the prompt so a provider adapter can attach them.
            user += f"\n\nAttached screenshots: {len(images)}"
        start = time.perf_counter()
        raw = self._complete(_PROMPT, user)
        return parse_answers(
            raw,
            questions,
            backend=self.name,
            latency_ms=(time.perf_counter() - start) * 1000,
        )


class HeuristicDecider:
    """Offline fallback: gives neutral answers without calling a model."""

    name = "heuristic"

    def decide(
        self,
        questions: Sequence[Question],
        *,
        text: str = "",
        images: Sequence[str] = (),
        state: Optional[Dict[str, Any]] = None,
    ) -> List[Answer]:
        validate_questions(questions)
        low = (text or "").lower()
        out: List[Answer] = []
        for q in questions:
            if q.kind == "predicate":
                prob = 0.5
                if any(w in low for w in ("yes", "ja", "doe", "graag")):
                    prob = 0.65
                elif any(w in low for w in ("no", "nee", "stop")):
                    prob = 0.35
                out.append(Answer(q.name, q.kind, probability=prob, backend=self.name))
            elif q.kind == "choice":
                out.append(Answer(q.name, q.kind, choice=q.options[0], backend=self.name))
            else:
                levels = (q.levels or 5) - 1
                out.append(Answer(q.name, q.kind, score=levels / 2, backend=self.name))
        return out


def default_decider() -> HeuristicDecider:
    return HeuristicDecider()


__all__ = [
    "Question", "Answer", "validate_questions", "parse_answers",
    "StructuredDecider", "HeuristicDecider", "default_decider",
]
