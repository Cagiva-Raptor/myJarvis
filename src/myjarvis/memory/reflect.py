"""Reflect: reason over memory to generate a synthesized answer.

Reflect runs an agentic reasoning loop: it searches for evidence (mental models
first, then observations, then raw facts), applies directives, and returns a
synthesized answer with citations to retrieved evidence.
"""

from __future__ import annotations

import logging
from typing import Any, List, Optional, Tuple

from myjarvis.core.types import Message, Role
from myjarvis.memory.hindsight_store import (
    LocalDirectiveStore,
    LocalMentalModelStore,
    LocalObservationStore,
)
from myjarvis.memory.retrieval import FourWayRetriever, rerank
from myjarvis.memory.types import Fact, MentalModel, Observation

logger = logging.getLogger(__name__)

_DEFAULT_REFLECT_SYSTEM = (
    "You are a memory-aware assistant. Given a question and retrieved memory "
    "evidence, synthesize a clear answer. Cite the evidence you used. "
    "If the evidence is insufficient, say so. Follow any directives provided."
)


class Reflector:
    """Reason over memory to answer a question."""

    def __init__(
        self,
        engine: Any,
        model: str,
        *,
        temperature: float = 0.3,
        max_tokens: int = 1024,
        max_iterations: int = 5,
    ) -> None:
        self._engine = engine
        self._model = model
        self._temperature = temperature
        self._max_tokens = max_tokens
        self._max_iterations = max_iterations

    def reflect(
        self,
        query: str,
        facts: List[Fact],
        observations: List[Observation],
        mental_models: List[MentalModel],
        directives: List[Any],
        *,
        retriever: Optional[FourWayRetriever] = None,
    ) -> str:
        """Return a synthesized answer with citations. Never raises."""
        try:
            # 1. Check mental models first
            mm_answer = self._check_mental_models(query, mental_models)
            if mm_answer:
                return mm_answer

            # 2. Retrieve evidence
            evidence_facts: List[Fact] = []
            if retriever is not None:
                results = retriever.retrieve(query, top_k=10)
                results = rerank(results, query, top_k=10)
                evidence_facts = [f for f, _, _ in results]
            else:
                # Fallback: simple overlap
                evidence_facts = facts[:10]

            # 3. Build evidence text
            evidence_parts = []
            for i, fact in enumerate(evidence_facts):
                evidence_parts.append(f"[{i+1}] {fact.text}")
            for obs in observations[:5]:
                evidence_parts.append(f"[obs] {obs.text}")

            evidence_text = "\n".join(evidence_parts) if evidence_parts else "(no evidence found)"

            # 4. Build directives text
            directive_text = ""
            if directives:
                directive_lines = [f"- {d.text}" for d in directives if getattr(d, "active", True)]
                if directive_lines:
                    directive_text = "Directives:\n" + "\n".join(directive_lines) + "\n\n"

            # 5. Generate answer
            messages = [
                Message(role=Role.SYSTEM, content=_DEFAULT_REFLECT_SYSTEM),
                Message(
                    role=Role.USER,
                    content=(
                        f"{directive_text}"
                        f"Question: {query}\n\n"
                        f"Evidence:\n{evidence_text}\n\n"
                        f"Provide a synthesized answer with citations [1], [2], etc."
                    ),
                ),
            ]

            result = self._engine.generate(
                messages, model=self._model, temperature=self._temperature, max_tokens=self._max_tokens
            )
            if isinstance(result, dict):
                return result.get("content", "") or ""
            return str(result)
        except Exception:
            logger.debug("Reflect failed", exc_info=True)
            return ""

    def _check_mental_models(self, query: str, mental_models: List[MentalModel]) -> Optional[str]:
        """Return a cached mental model answer if one matches."""
        query_lower = query.lower()
        for mm in mental_models:
            if mm.query.lower() in query_lower or query_lower in mm.query.lower():
                return mm.answer
        return None


__all__ = ["Reflector"]
