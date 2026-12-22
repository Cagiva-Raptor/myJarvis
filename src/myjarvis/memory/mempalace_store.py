"""MemPalace integration: verbatim conversation storage and semantic recall.

MemPalace (https://github.com/MemPalace/mempalace) stores conversation
history as verbatim text (drawers) in wings and rooms, indexed with a local
embedding model. This module wraps the small part Jarvis needs:

* :meth:`MemPalaceMemory.add_exchange` files one chat exchange verbatim.
* :meth:`MemPalaceMemory.search` finds relevant memories for a query.

All MemPalace imports are lazy so Jarvis keeps working when the package is
not installed. Errors are logged and never break chat or memory extraction.
"""

from __future__ import annotations

import logging
import threading
from datetime import datetime
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)

# Maximum characters per drawer. Longer exchanges are split into chunks.
_MAX_CHUNK_CHARS = 4000


class MemPalaceMemory:
    """Thin wrapper around a local MemPalace palace."""

    def __init__(
        self,
        *,
        palace_path: str = "",
        wing: str = "jarvis",
        room: str = "conversations",
        embedding_model: str = "embeddinggemma",
        added_by: str = "myjarvis",
    ) -> None:
        self._palace_path_override = (palace_path or "").strip()
        self._wing = (wing or "jarvis").strip() or "jarvis"
        self._room = (room or "conversations").strip() or "conversations"
        self._embedding_model = (embedding_model or "").strip()
        self._added_by = added_by
        self._lock = threading.Lock()
        self._collection: Any = None
        self._palace_path: str = ""
        self._ready = False

    # -- setup ---------------------------------------------------------------

    def _ensure_ready(self) -> None:
        """Open the palace on first use (idempotent). Imports lazily."""
        if self._ready:
            return
        from mempalace.config import MempalaceConfig
        from mempalace.palace import get_collection

        cfg = MempalaceConfig(
            palace_path=self._palace_path_override or None,
        )
        cfg.init()
        if self._embedding_model:
            current = str(getattr(cfg, "_file_config", {}).get("embedding_model", ""))
            if not current:
                cfg.set_embedding_model(self._embedding_model)
            cfg = MempalaceConfig(
                palace_path=self._palace_path_override or None,
            )
        self._palace_path = cfg.palace_path
        self._collection = get_collection(palace_path=self._palace_path, create=True)
        self._ready = True
        logger.info("MemPalace palace ready at %s (wing=%s)", self._palace_path, self._wing)

    # -- write ---------------------------------------------------------------

    def add_exchange(
        self,
        user_text: str,
        assistant_text: str = "",
        *,
        room: Optional[str] = None,
    ) -> bool:
        """File one exchange verbatim into the palace. Fail-open: never raises."""
        user_text = (user_text or "").strip()
        assistant_text = (assistant_text or "").strip()
        if not user_text and not assistant_text:
            return False
        if user_text and assistant_text:
            content = f"Gebruiker: {user_text}\n\nJarvis: {assistant_text}"
        elif user_text:
            content = f"Gebruiker: {user_text}"
        else:
            content = f"Jarvis: {assistant_text}"
        try:
            with self._lock:
                self._ensure_ready()
                self._upsert(content, room=room)
            return True
        except Exception:  # noqa: BLE001 — memory capture must never break chat
            logger.warning("MemPalace add_exchange failed", exc_info=True)
            return False

    def _upsert(self, content: str, *, room: Optional[str] = None) -> None:
        from mempalace.config import canonical_wing, sanitize_content, sanitize_name
        from mempalace.ids import ID_RECIPE, make_drawer_id_from_content
        from mempalace.timeutil import utc_now_iso

        wing = canonical_wing(self._wing, "wing")
        room_name = sanitize_name(room or self._room, "room")
        content = sanitize_content(content)
        now = utc_now_iso()
        source_file = f"myjarvis-chat-{datetime.now().strftime('%Y-%m-%d')}.txt"
        parent_id = make_drawer_id_from_content(wing, room_name, content)

        chunks = _split_chunks(content, _MAX_CHUNK_CHARS)
        base_meta = {
            "wing": wing,
            "room": room_name,
            "source_file": source_file,
            "added_by": self._added_by,
            "filed_at": now,
            "id_recipe": ID_RECIPE,
        }
        if len(chunks) == 1:
            ids = [parent_id]
            metadatas = [{**base_meta, "chunk_index": 0}]
        else:
            ids = [f"{parent_id}_chunk_{i:06d}" for i in range(len(chunks))]
            metadatas = [
                {**base_meta, "chunk_index": i, "parent_drawer_id": parent_id}
                for i in range(len(chunks))
            ]
        self._collection.upsert(ids=ids, documents=chunks, metadatas=metadatas)

    # -- read ----------------------------------------------------------------

    def search(
        self,
        query: str,
        *,
        top_k: int = 5,
        wing: Optional[str] = None,
        room: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """Return memories relevant to *query*, best first. Fail-open."""
        query = (query or "").strip()
        if not query:
            return []
        try:
            from mempalace.searcher import search_memories

            with self._lock:
                self._ensure_ready()
                result = search_memories(
                    query=query,
                    palace_path=self._palace_path,
                    wing=wing or self._wing,
                    room=room,
                    n_results=max(1, int(top_k)),
                )
            if not isinstance(result, dict) or result.get("error"):
                if isinstance(result, dict) and result.get("error"):
                    logger.debug("MemPalace search error: %s", result.get("error"))
                return []
            return list(result.get("results") or [])
        except Exception:  # noqa: BLE001 — recall is best-effort
            logger.debug("MemPalace search failed", exc_info=True)
            return []


def _split_chunks(text: str, limit: int) -> List[str]:
    """Split *text* into chunks of at most *limit* characters."""
    if len(text) <= limit:
        return [text]
    chunks: List[str] = []
    remaining = text
    while len(remaining) > limit:
        cut = remaining.rfind("\n", 0, limit)
        if cut < limit // 2:
            cut = limit
        chunks.append(remaining[:cut])
        remaining = remaining[cut:]
    if remaining:
        chunks.append(remaining)
    return chunks


_DEFAULT_STORE: Optional[MemPalaceMemory] = None
_DEFAULT_KEY: Optional[tuple] = None


def search_mempalace_default(query: str, top_k: int = 5) -> List[Dict[str, Any]]:
    """Search MemPalace using the configured ``[memory]`` settings.

    The store (and its embedding model) is cached per settings so repeated
    tool calls do not reload the model.
    """
    global _DEFAULT_STORE, _DEFAULT_KEY
    try:
        from myjarvis.core.config import load_config

        mem = getattr(load_config(), "memory", None)
        if mem is None or not getattr(mem, "mempalace_enabled", False):
            return []
        key = (
            getattr(mem, "mempalace_palace_path", ""),
            getattr(mem, "mempalace_wing", "jarvis"),
            getattr(mem, "mempalace_embedding_model", ""),
        )
        if _DEFAULT_STORE is None or _DEFAULT_KEY != key:
            _DEFAULT_STORE = MemPalaceMemory(
                palace_path=key[0], wing=key[1], embedding_model=key[2]
            )
            _DEFAULT_KEY = key
        return _DEFAULT_STORE.search(query, top_k=top_k)
    except Exception:  # noqa: BLE001
        return []


__all__ = ["MemPalaceMemory", "search_mempalace_default"]
