"""Lazily resolved defaults for dependency-backed tools.

Some tools (memory_*, retrieval, knowledge_*) need a backend or store that is
normally injected by the caller. When a caller instantiates them from the
registry without wiring those dependencies — ``jarvis serve`` builds its tool
list that way — the tools used to fail with "No memory backend configured"
even though the same databases were filled by the connectors.

These helpers resolve the same defaults the CLI uses, so a registry-built tool
works instead of silently refusing.
"""

from __future__ import annotations

import logging
from typing import Any, Optional

logger = logging.getLogger(__name__)


def default_memory_backend() -> Optional[Any]:
    """Open the configured memory backend (``~/.myjarvis/memory.db``)."""
    try:
        import myjarvis.tools.storage  # noqa: F401  # register backends
        from myjarvis.core.config import load_config
        from myjarvis.core.registry import MemoryRegistry

        cfg = load_config()
        key = cfg.memory.default_backend
        if not MemoryRegistry.contains(key):
            logger.warning("Memory backend %r is not registered", key)
            return None
        return MemoryRegistry.create(key, db_path=cfg.memory.db_path)
    except Exception:
        logger.warning("Could not open the default memory backend", exc_info=True)
        return None


def default_knowledge_store() -> Optional[Any]:
    """Open the knowledge store filled by the connectors (``knowledge.db``)."""
    try:
        from myjarvis.connectors.store import KnowledgeStore
        from myjarvis.core.config import DEFAULT_CONFIG_DIR

        path = DEFAULT_CONFIG_DIR / "knowledge.db"
        if not path.exists():
            return None
        return KnowledgeStore(str(path))
    except Exception:
        logger.warning("Could not open the default knowledge store", exc_info=True)
        return None
