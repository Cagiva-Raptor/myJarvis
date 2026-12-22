"""Observation generation: consolidate multiple facts into higher-level beliefs.

An observation is a deduplicated, evidence-grounded belief derived from
related facts. New evidence may strengthen, extend, or contradict an
observation. Consolidation runs after fact extraction.
"""

from __future__ import annotations

import json
import logging
import re
import uuid
from typing import Any, List, Optional

from myjarvis.core.types import Message, Role
from myjarvis.memory.hindsight_store import LocalObservationStore
from myjarvis.memory.types import Observation

logger = logging.getLogger(__name__)

_DEFAULT_SYSTEM_PROMPT = (
    "You are a memory consolidation engine. Given a list of facts about a user, "
    "produce 1-3 higher-level observations (beliefs/insights) that synthesize "
    "related facts. Each observation should be a concise statement. "
    "Respond with ONLY a JSON array of objects with 'text' (string), "
    "'entity' (primary subject, or empty string), and 'source_indices' (list of "
    "fact indices this observation is based on)."
)


class ObservationGenerator:
    """Generate observations from a list of facts using the LLM."""

    def __init__(
        self,
        engine: Any,
        model: str,
        *,
        temperature: float = 0.2,
        max_tokens: int = 512,
    ) -> None:
        self._engine = engine
        self._model = model
        self._temperature = temperature
        self._max_tokens = max_tokens

    def generate(self, facts: List[str]) -> List[Observation]:
        """Return observations derived from *facts*. Never raises."""
        if not facts:
            return []

        facts_text = "\n".join(f"{i}. {f}" for i, f in enumerate(facts))
        messages = [
            Message(role=Role.SYSTEM, content=_DEFAULT_SYSTEM_PROMPT),
            Message(role=Role.USER, content=f"Facts:\n{facts_text}"),
        ]

        try:
            result = self._engine.generate(
                messages, model=self._model, temperature=self._temperature, max_tokens=self._max_tokens
            )
        except Exception:
            logger.debug("Observation generation failed", exc_info=True)
            return []

        if isinstance(result, dict):
            content = result.get("content", "") or ""
        else:
            content = str(result)

        return self._parse(content, facts)

    def _parse(self, content: str, facts: List[str]) -> List[Observation]:
        obs_list: List[Observation] = []
        match = re.search(r"\[.*\]", content, re.DOTALL)
        if match:
            try:
                parsed = json.loads(match.group(0))
                if isinstance(parsed, list):
                    for item in parsed:
                        if isinstance(item, dict):
                            text = str(item.get("text", "")).strip()
                            entity = str(item.get("entity", "")).strip()
                            indices = item.get("source_indices", [])
                            if not isinstance(indices, list):
                                indices = []
                            indices = [int(i) for i in indices if isinstance(i, (int, str)) and str(i).isdigit()]
                            quotes = [facts[i] for i in indices if 0 <= i < len(facts)]
                            if text:
                                obs_list.append(
                                    Observation(
                                        id=str(uuid.uuid4()),
                                        text=text,
                                        entity=entity,
                                        proof_count=len(indices),
                                        source_fact_indices=indices,
                                        source_quotes=quotes,
                                        confidence=1.0,
                                    )
                                )
            except (json.JSONDecodeError, ValueError):
                pass

        # Fallback: treat each line as an observation
        if not obs_list:
            for line in content.splitlines():
                line = line.strip()
                line = re.sub(r"^\s*(?:[-*•]|\d+[.)])\s*", "", line)
                if line and len(line) > 10:
                    obs_list.append(
                        Observation(
                            id=str(uuid.uuid4()),
                            text=line,
                            entity="",
                            proof_count=0,
                            confidence=0.5,
                        )
                    )

        return obs_list


def consolidate_observations(
    facts: List[str],
    store: LocalObservationStore,
    generator: ObservationGenerator,
) -> List[Observation]:
    """Generate observations from facts and persist them."""
    new_obs = generator.generate(facts)
    persisted = []
    for obs in new_obs:
        persisted.append(store.add(obs))
    return persisted


__all__ = ["ObservationGenerator", "consolidate_observations"]
