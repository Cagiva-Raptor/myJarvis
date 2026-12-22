"""Native persistent long-term memory for myJarvis.

This package provides the automatic memory service that extracts durable facts
from conversations in the background and persists them across sessions. It is
started and stopped as part of the ``jarvis serve`` / ``jarvis chat`` lifecycle
and configured via the ``[memory]`` section of ``config.toml``.
"""

from __future__ import annotations

from myjarvis.memory.entities import EntityExtractor
from myjarvis.memory.extractor import FactExtractor
from myjarvis.memory.hindsight_store import (
    LocalDirectiveStore,
    LocalEntityStore,
    LocalMentalModelStore,
    LocalObservationStore,
)
from myjarvis.memory.observations import ObservationGenerator
from myjarvis.memory.reflect import Reflector
from myjarvis.memory.retrieval import FourWayRetriever, rerank
from myjarvis.memory.service import (
    MemoryService,
    build_memory_service,
    publish_completed_exchange,
)
from myjarvis.memory.store import (
    Fact,
    FactStore,
    LocalFactStore,
    create_fact_store,
    load_configured_facts,
)
from myjarvis.memory.types import (
    Directive,
    Entity,
    MentalModel,
    Observation,
)

__all__ = [
    "Fact",
    "FactStore",
    "FactExtractor",
    "LocalFactStore",
    "MemoryService",
    "build_memory_service",
    "create_fact_store",
    "load_configured_facts",
    "publish_completed_exchange",
]
