"""Persistent stores for Hindsight-inspired memory structures.

Entities, observations, mental models, and directives are persisted as
JSONL files alongside the fact store. Each store is self-contained, thread-safe,
and follows the same atomic-write pattern as LocalFactStore.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import time
import uuid
from abc import ABC, abstractmethod
from contextlib import contextmanager
from dataclasses import asdict
from pathlib import Path
from typing import Any, List, Optional

from myjarvis.core.paths import get_config_dir
from myjarvis.memory.types import Entity, Observation, MentalModel, Directive

if sys.platform != "win32":
    import fcntl


def _lock_path_for(path: Path) -> Path:
    return path.with_suffix(path.suffix + ".lock")


@contextmanager
def _cross_process_lock(lock_path: Path):
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    f = open(lock_path, "a+b")
    try:
        if sys.platform == "win32":
            import msvcrt

            f.seek(0, os.SEEK_END)
            if f.tell() == 0:
                f.write(b"\0")
                f.flush()
            while True:
                f.seek(0)
                try:
                    msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    import time as _t

                    _t.sleep(0.01)
        else:
            fcntl.flock(f.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            if sys.platform == "win32":
                import msvcrt

                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(f.fileno(), fcntl.LOCK_UN)
    finally:
        f.close()


def _load_jsonl(path: Path) -> List[dict]:
    if not path.exists():
        return []
    items = []
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            items.append(json.loads(line))
        except (json.JSONDecodeError, ValueError):
            continue
    return items


def _flush_jsonl(path: Path, items: List[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = "".join(json.dumps(item, ensure_ascii=False) + "\n" for item in items)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(path.parent), prefix=path.name + ".", suffix=".tmp"
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as tmp_f:
            tmp_f.write(payload)
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


class LocalEntityStore:
    """JSONL store for entities."""

    def __init__(self, path: str | None = None):
        self._path = Path(path).expanduser() if path else get_config_dir() / "memory_entities.jsonl"
        self._lock = threading.Lock()
        self._entities: List[Entity] = self._load()

    def _load(self) -> List[Entity]:
        items = _load_jsonl(self._path)
        out = []
        for obj in items:
            out.append(
                Entity(
                    name=str(obj.get("name", "")),
                    entity_type=str(obj.get("entity_type", "concept")),
                    aliases=list(obj.get("aliases", []) or []),
                    fact_indices=list(obj.get("fact_indices", []) or []),
                    created_at=float(obj.get("created_at", 0.0) or 0.0),
                    updated_at=float(obj.get("updated_at", 0.0) or 0.0),
                )
            )
        return out

    def _flush(self):
        _flush_jsonl(self._path, [asdict(e) for e in self._entities])

    def add_or_update(self, entity: Entity) -> Entity:
        with self._lock, _cross_process_lock(_lock_path_for(self._path)):
            self._entities = self._load()
            # Find existing by name
            existing = None
            for e in self._entities:
                if e.matches(entity.name):
                    existing = e
                    break
            if existing:
                # Merge
                existing.aliases = list(set(existing.aliases + entity.aliases))
                existing.fact_indices = list(set(existing.fact_indices + entity.fact_indices))
                existing.updated_at = time.time()
                if entity.entity_type and entity.entity_type != "concept":
                    existing.entity_type = entity.entity_type
                self._flush()
                return existing
            entity.created_at = time.time()
            entity.updated_at = time.time()
            self._entities.append(entity)
            self._flush()
            return entity

    def get(self, name: str) -> Optional[Entity]:
        with self._lock:
            self._entities = self._load()
            for e in self._entities:
                if e.matches(name):
                    return e
            return None

    def list_all(self) -> List[Entity]:
        with self._lock:
            self._entities = self._load()
            return list(self._entities)

    def find_by_fact_index(self, idx: int) -> List[Entity]:
        with self._lock:
            self._entities = self._load()
            return [e for e in self._entities if idx in e.fact_indices]

    def clear(self) -> int:
        with self._lock, _cross_process_lock(_lock_path_for(self._path)):
            removed = len(self._entities)
            self._entities = []
            if self._path.exists():
                try:
                    self._path.unlink()
                except OSError:
                    self._flush()
        return removed


class LocalObservationStore:
    """JSONL store for observations."""

    def __init__(self, path: str | None = None):
        self._path = Path(path).expanduser() if path else get_config_dir() / "memory_observations.jsonl"
        self._lock = threading.Lock()
        self._observations: List[Observation] = self._load()

    def _load(self) -> List[Observation]:
        items = _load_jsonl(self._path)
        out = []
        for obj in items:
            out.append(
                Observation(
                    id=str(obj.get("id", "")),
                    text=str(obj.get("text", "")),
                    entity=str(obj.get("entity", "")),
                    proof_count=int(obj.get("proof_count", 0) or 0),
                    source_fact_indices=list(obj.get("source_fact_indices", []) or []),
                    source_quotes=list(obj.get("source_quotes", []) or []),
                    consolidated_at=float(obj.get("consolidated_at", 0.0) or 0.0),
                    updated_at=float(obj.get("updated_at", 0.0) or 0.0),
                    confidence=float(obj.get("confidence", 1.0) or 1.0),
                )
            )
        return out

    def _flush(self):
        _flush_jsonl(self._path, [asdict(o) for o in self._observations])

    def add(self, obs: Observation) -> Observation:
        with self._lock, _cross_process_lock(_lock_path_for(self._path)):
            self._observations = self._load()
            if not obs.id:
                obs.id = str(uuid.uuid4())
            now = time.time()
            if not obs.consolidated_at:
                obs.consolidated_at = now
            obs.updated_at = now
            self._observations.append(obs)
            self._flush()
            return obs

    def update(self, obs_id: str, **kwargs) -> Optional[Observation]:
        with self._lock, _cross_process_lock(_lock_path_for(self._path)):
            self._observations = self._load()
            for o in self._observations:
                if o.id == obs_id:
                    for k, v in kwargs.items():
                        if hasattr(o, k):
                            setattr(o, k, v)
                    o.updated_at = time.time()
                    self._flush()
                    return o
            return None

    def get_by_entity(self, entity: str) -> List[Observation]:
        with self._lock:
            self._observations = self._load()
            return [o for o in self._observations if o.entity.lower() == entity.lower()]

    def list_all(self) -> List[Observation]:
        with self._lock:
            self._observations = self._load()
            return list(self._observations)

    def clear(self) -> int:
        with self._lock, _cross_process_lock(_lock_path_for(self._path)):
            removed = len(self._observations)
            self._observations = []
            if self._path.exists():
                try:
                    self._path.unlink()
                except OSError:
                    self._flush()
        return removed


class LocalMentalModelStore:
    """JSONL store for mental models."""

    def __init__(self, path: str | None = None):
        self._path = Path(path).expanduser() if path else get_config_dir() / "memory_mental_models.jsonl"
        self._lock = threading.Lock()
        self._models: List[MentalModel] = self._load()

    def _load(self) -> List[MentalModel]:
        items = _load_jsonl(self._path)
        out = []
        for obj in items:
            out.append(
                MentalModel(
                    id=str(obj.get("id", "")),
                    query=str(obj.get("query", "")),
                    answer=str(obj.get("answer", "")),
                    source_query=str(obj.get("source_query", "")),
                    created_at=float(obj.get("created_at", 0.0) or 0.0),
                    updated_at=float(obj.get("updated_at", 0.0) or 0.0),
                    refresh_count=int(obj.get("refresh_count", 0) or 0),
                )
            )
        return out

    def _flush(self):
        _flush_jsonl(self._path, [asdict(m) for m in self._models])

    def add(self, model: MentalModel) -> MentalModel:
        with self._lock, _cross_process_lock(_lock_path_for(self._path)):
            self._models = self._load()
            if not model.id:
                model.id = str(uuid.uuid4())
            now = time.time()
            if not model.created_at:
                model.created_at = now
            model.updated_at = now
            self._models.append(model)
            self._flush()
            return model

    def get(self, query: str) -> Optional[MentalModel]:
        with self._lock:
            self._models = self._load()
            for m in self._models:
                if m.query.lower() == query.lower() or m.source_query.lower() == query.lower():
                    return m
            return None

    def list_all(self) -> List[MentalModel]:
        with self._lock:
            self._models = self._load()
            return list(self._models)

    def clear(self) -> int:
        with self._lock, _cross_process_lock(_lock_path_for(self._path)):
            removed = len(self._models)
            self._models = []
            if self._path.exists():
                try:
                    self._path.unlink()
                except OSError:
                    self._flush()
        return removed


class LocalDirectiveStore:
    """JSONL store for directives."""

    def __init__(self, path: str | None = None):
        self._path = Path(path).expanduser() if path else get_config_dir() / "memory_directives.jsonl"
        self._lock = threading.Lock()
        self._directives: List[Directive] = self._load()

    def _load(self) -> List[Directive]:
        items = _load_jsonl(self._path)
        out = []
        for obj in items:
            out.append(
                Directive(
                    id=str(obj.get("id", "")),
                    text=str(obj.get("text", "")),
                    tags=list(obj.get("tags", []) or []),
                    active=bool(obj.get("active", True)),
                    created_at=float(obj.get("created_at", 0.0) or 0.0),
                )
            )
        return out

    def _flush(self):
        _flush_jsonl(self._path, [asdict(d) for d in self._directives])

    def add(self, directive: Directive) -> Directive:
        with self._lock, _cross_process_lock(_lock_path_for(self._path)):
            self._directives = self._load()
            if not directive.id:
                directive.id = str(uuid.uuid4())
            if not directive.created_at:
                directive.created_at = time.time()
            self._directives.append(directive)
            self._flush()
            return directive

    def get_active(self, tags: Optional[List[str]] = None) -> List[Directive]:
        with self._lock:
            self._directives = self._load()
            result = [d for d in self._directives if d.active]
            if tags:
                tag_set = set(t.lower() for t in tags)
                # Untagged directives apply globally; tagged ones apply on match
                filtered = []
                for d in result:
                    if not d.tags:
                        filtered.append(d)
                    elif tag_set & set(t.lower() for t in d.tags):
                        filtered.append(d)
                return filtered
            return [d for d in result if not d.tags]

    def list_all(self) -> List[Directive]:
        with self._lock:
            self._directives = self._load()
            return list(self._directives)

    def clear(self) -> int:
        with self._lock, _cross_process_lock(_lock_path_for(self._path)):
            removed = len(self._directives)
            self._directives = []
            if self._path.exists():
                try:
                    self._path.unlink()
                except OSError:
                    self._flush()
        return removed


__all__ = [
    "LocalEntityStore",
    "LocalObservationStore",
    "LocalMentalModelStore",
    "LocalDirectiveStore",
]
