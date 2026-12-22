"""Shared memory data structures for Jarvis's long-term memory system.

Hindsight-inspired: facts, entities, observations, mental models, directives.
All structures are small, JSON-serializable dataclasses.
"""

from __future__ import annotations

import time
from dataclasses import asdict, dataclass, field
from typing import Any, List, Optional


@dataclass(slots=True)
class Fact:
    """A single durable memory entry (atomic fact)."""

    text: str
    source: str = ""
    created_at: float = 0.0
    trust: str = ""
    # Entity names referenced by this fact (for graph linking).
    entities: List[str] = field(default_factory=list)
    # Observation IDs that this fact supports.
    observation_ids: List[str] = field(default_factory=list)

    @property
    def trusted_for_recall(self) -> bool:
        recallable = {"", "auto", "trusted"}
        return (self.trust or "").strip().lower() in recallable


@dataclass(slots=True)
class Entity:
    """A named entity (person, place, concept) linked to facts."""

    name: str
    entity_type: str = "concept"  # person, place, org, concept
    aliases: List[str] = field(default_factory=list)
    fact_indices: List[int] = field(default_factory=list)
    created_at: float = 0.0
    updated_at: float = 0.0

    def matches(self, name: str) -> bool:
        lowered = name.strip().lower()
        if lowered == self.name.strip().lower():
            return True
        return lowered in [a.strip().lower() for a in self.aliases]


@dataclass(slots=True)
class Observation:
    """A consolidated, deduplicated belief derived from multiple facts."""

    id: str
    text: str
    entity: str = ""  # primary entity this observation is about
    proof_count: int = 0
    source_fact_indices: List[int] = field(default_factory=list)
    source_quotes: List[str] = field(default_factory=list)
    consolidated_at: float = 0.0
    updated_at: float = 0.0
    confidence: float = 1.0


@dataclass(slots=True)
class MentalModel:
    """A curated standing answer to a frequently asked question."""

    id: str
    query: str
    answer: str
    source_query: str = ""
    created_at: float = 0.0
    updated_at: float = 0.0
    refresh_count: int = 0


@dataclass(slots=True)
class Directive:
    """An explicit rule that applies to reflect (e.g. 'always cite sources')."""

    id: str
    text: str
    tags: List[str] = field(default_factory=list)
    active: bool = True
    created_at: float = 0.0


@dataclass(slots=True)
class MemoryUnit:
    """A unified memory unit combining fact + entities + metadata."""

    id: str
    text: str
    fact_index: int = -1
    entities: List[str] = field(default_factory=list)
    observation_ids: List[str] = field(default_factory=list)
    created_at: float = 0.0
    trust: str = ""
    metadata: dict = field(default_factory=dict)


__all__ = [
    "Fact",
    "Entity",
    "Observation",
    "MentalModel",
    "Directive",
    "MemoryUnit",
]
