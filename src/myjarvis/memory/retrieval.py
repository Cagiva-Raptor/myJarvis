"""Four-way retrieval and reranking for long-term memory.

Implements Hindsight-inspired retrieval:
1. Semantic: keyword/overlap-based similarity (no vector DB needed).
2. Keyword (BM25-lite): exact term matching.
3. Graph: entity-linked facts.
4. Temporal: recent facts first.

Candidates are fused via reciprocal rank fusion and reranked.
"""

from __future__ import annotations

import math
import re
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional, Set, Tuple

from myjarvis.memory.hindsight_store import LocalEntityStore, LocalObservationStore
from myjarvis.memory.types import Entity, Fact, Observation


def _tokenize(text: str) -> List[str]:
    return re.findall(r"[a-z0-9]{2,}", (text or "").lower())


def _overlap_score(query_tokens: Set[str], doc_tokens: Set[str]) -> float:
    if not query_tokens or not doc_tokens:
        return 0.0
    intersection = len(query_tokens & doc_tokens)
    union = len(query_tokens | doc_tokens)
    return intersection / union if union > 0 else 0.0


class FourWayRetriever:
    """Retrieve facts using four complementary strategies."""

    def __init__(
        self,
        facts: List[Fact],
        entities: List[Entity],
        observations: List[Observation],
    ) -> None:
        self._facts = facts
        self._entities = entities
        self._observations = observations
        self._entity_map: Dict[str, Entity] = {e.name.lower(): e for e in entities}

    def retrieve(
        self,
        query: str,
        top_k: int = 5,
        *,
        time_window_days: Optional[int] = None,
    ) -> List[Tuple[Fact, float, str]]:
        """Return (fact, score, strategy) tuples, fused and reranked."""
        query_tokens = set(_tokenize(query))

        # Strategy 1: Semantic (overlap)
        semantic_scores: List[Tuple[int, float]] = []
        for idx, fact in enumerate(self._facts):
            score = _overlap_score(query_tokens, set(_tokenize(fact.text)))
            semantic_scores.append((idx, score))

        # Strategy 2: Keyword (BM25-lite: term frequency)
        keyword_scores: List[Tuple[int, float]] = []
        for idx, fact in enumerate(self._facts):
            doc_tokens = _tokenize(fact.text)
            score = sum(1.0 for t in query_tokens if t in doc_tokens)
            # Normalize by doc length
            if doc_tokens:
                score = score / math.sqrt(len(doc_tokens))
            keyword_scores.append((idx, score))

        # Strategy 3: Graph (entity-linked)
        graph_scores: List[Tuple[int, float]] = []
        # Find entities mentioned in query
        query_entities = [e for e in self._entities if e.name.lower() in query.lower() or any(a.lower() in query.lower() for a in e.aliases)]
        linked_indices: Set[int] = set()
        for ent in query_entities:
            linked_indices.update(ent.fact_indices)
        for idx, fact in enumerate(self._facts):
            score = 1.0 if idx in linked_indices else 0.0
            # Also check if fact text contains any query entity name
            for ent in query_entities:
                if ent.name.lower() in fact.text.lower():
                    score = max(score, 0.8)
            graph_scores.append((idx, score))

        # Strategy 4: Temporal (recent first)
        temporal_scores: List[Tuple[int, float]] = []
        now = time.time() if False else None
        import time as _time

        now = _time.time()
        for idx, fact in enumerate(self._facts):
            age_days = (now - fact.created_at) / 86400.0 if fact.created_at > 0 else 365.0
            # Exponential decay: recent = high score
            score = math.exp(-age_days / 30.0)  # 30-day half-life-ish
            if time_window_days is not None and age_days > time_window_days:
                score = 0.0
            temporal_scores.append((idx, score))

        # Reciprocal Rank Fusion
        rrf_k = 60
        fused: Dict[int, float] = {}
        for scores in [semantic_scores, keyword_scores, graph_scores, temporal_scores]:
            ranked = sorted(scores, key=lambda x: -x[1])
            for rank, (idx, _) in enumerate(ranked):
                fused[idx] = fused.get(idx, 0.0) + 1.0 / (rrf_k + rank + 1)

        # Reranking: boost by observation support
        obs_boost: Dict[int, float] = {}
        for obs in self._observations:
            for fi in obs.source_fact_indices:
                obs_boost[fi] = obs_boost.get(fi, 0.0) + obs.confidence * 0.1

        for idx in fused:
            fused[idx] += obs_boost.get(idx, 0.0)

        # Sort and return top_k
        sorted_indices = sorted(fused.keys(), key=lambda i: -fused[i])
        results: List[Tuple[Fact, float, str]] = []
        for idx in sorted_indices[:top_k]:
            if fused[idx] > 0:
                # Determine dominant strategy
                strategy = "fused"
                results.append((self._facts[idx], fused[idx], strategy))

        return results


def rerank(
    results: List[Tuple[Fact, float, str]],
    query: str,
    *,
    top_k: int = 5,
) -> List[Tuple[Fact, float, str]]:
    """Rerank results using a simple relevance boost."""
    query_tokens = set(_tokenize(query))
    reranked = []
    for fact, score, strategy in results:
        # Boost if fact text directly contains query terms
        fact_tokens = set(_tokenize(fact.text))
        direct_match = len(query_tokens & fact_tokens) / max(len(query_tokens), 1)
        new_score = score * (1 + direct_match * 0.5)
        reranked.append((fact, new_score, strategy))
    reranked.sort(key=lambda x: -x[1])
    return reranked[:top_k]


__all__ = ["FourWayRetriever", "rerank"]
