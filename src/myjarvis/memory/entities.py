"""Entity extraction and linking for long-term memory.

Extracts named entities (people, places, organizations, concepts) from text
using the LLM, resolves aliases (e.g. "Alice" ↔ "Alice Chen"), and links
facts to entities for graph-based retrieval.
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any, List, Optional

from myjarvis.core.types import Message, Role
from myjarvis.memory.hindsight_store import LocalEntityStore
from myjarvis.memory.types import Entity

logger = logging.getLogger(__name__)

_DEFAULT_SYSTEM_PROMPT = (
    "Extract named entities from the text. Return a JSON array of objects "
    "with 'name' (string) and 'type' (one of: person, place, org, concept). "
    "Include people, organizations, places, and key concepts. "
    "Respond with ONLY a JSON array."
)


class EntityExtractor:
    """Extract entities from text using the LLM."""

    def __init__(
        self,
        engine: Any,
        model: str,
        *,
        temperature: float = 0.0,
        max_tokens: int = 256,
    ) -> None:
        self._engine = engine
        self._model = model
        self._temperature = temperature
        self._max_tokens = max_tokens

    def extract(self, text: str) -> List[Entity]:
        """Return entities found in *text*. Never raises."""
        text = (text or "").strip()
        if not text:
            return []

        messages = [
            Message(role=Role.SYSTEM, content=_DEFAULT_SYSTEM_PROMPT),
            Message(role=Role.USER, content=text),
        ]

        try:
            result = self._engine.generate(
                messages, model=self._model, temperature=self._temperature, max_tokens=self._max_tokens
            )
        except Exception:
            logger.debug("Entity extraction failed", exc_info=True)
            return []

        if isinstance(result, dict):
            content = result.get("content", "") or ""
        else:
            content = str(result)

        return self._parse(content)

    def _parse(self, content: str) -> List[Entity]:
        entities: List[Entity] = []
        seen: set[str] = set()
        match = re.search(r"\[.*\]", content, re.DOTALL)
        if match:
            try:
                parsed = json.loads(match.group(0))
                if isinstance(parsed, list):
                    for item in parsed:
                        if isinstance(item, dict):
                            name = str(item.get("name", "")).strip()
                            etype = str(item.get("type", "concept")).strip().lower()
                            if name and name.lower() not in seen:
                                seen.add(name.lower())
                                entities.append(Entity(name=name, entity_type=etype))
                        elif isinstance(item, str):
                            name = item.strip()
                            if name and name.lower() not in seen:
                                seen.add(name.lower())
                                entities.append(Entity(name=name, entity_type="concept"))
            except (json.JSONDecodeError, ValueError):
                pass

        # Fallback: simple capitalized word extraction
        if not entities:
            for word in re.findall(r"\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\b", content):
                if word.lower() not in seen and len(word) > 2:
                    seen.add(word.lower())
                    entities.append(Entity(name=word, entity_type="concept"))

        return entities


def resolve_alias(entity: Entity, existing: Optional[Entity]) -> Entity:
    """Merge *entity* into *existing* if they match, else return *entity*."""
    if existing is None:
        return entity
    if existing.matches(entity.name):
        existing.aliases = list(set(existing.aliases + [entity.name] + entity.aliases))
        if entity.entity_type and entity.entity_type != "concept":
            existing.entity_type = entity.entity_type
        return existing
    return entity


def link_facts_to_entities(
    facts: List[str],
    entities: List[Entity],
    store: LocalEntityStore,
) -> None:
    """Link extracted entities to facts and persist in the entity store."""
    for entity in entities:
        entity.fact_indices = []  # will be populated below
    for idx, fact_text in enumerate(facts):
        for entity in entities:
            if entity.name.lower() in fact_text.lower():
                entity.fact_indices.append(idx)
    for entity in entities:
        store.add_or_update(entity)


__all__ = ["EntityExtractor", "resolve_alias", "link_facts_to_entities"]
