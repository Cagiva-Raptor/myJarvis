"""Multi-engine wrapper — routes requests to the right backend by model name."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator, Sequence
from typing import Any, Dict, List

from myjarvis.core.types import Message
from myjarvis.engine._base import InferenceEngine
from myjarvis.engine._stubs import StreamChunk

logger = logging.getLogger(__name__)


class MultiEngine(InferenceEngine):
    """Wraps multiple engines and routes by model name.

    Models from each engine are discovered via ``list_models()``.
    When ``generate()`` or ``stream()`` is called, the model name
    is looked up to find which engine owns it.
    """

    engine_id = "multi"

    def __init__(self, engines: list[tuple[str, InferenceEngine]]) -> None:
        self._engines = engines
        self._model_map: Dict[str, InferenceEngine] = {}
        self._model_key_map: Dict[str, str] = {}
        self._refresh_map()

    def _refresh_map(self) -> None:
        self._model_map.clear()
        self._model_key_map.clear()
        # Non-cloud engines take precedence over the cloud engine: an
        # OpenAI-compatible backend (Copilot, LM Studio, Ollama) may serve
        # gpt-/claude- model IDs that would otherwise be claimed by the
        # cloud engine and mis-routed to OpenAI/Anthropic.
        for key, engine in self._engines:
            if key == "cloud":
                continue
            try:
                for model_id in engine.list_models():
                    if model_id not in self._model_map:
                        self._model_map[model_id] = engine
                        self._model_key_map[model_id] = key
            except Exception as exc:
                logger.debug("Failed to list models for %s: %s", key, exc)
        # Cloud engine fills in only models not already owned.
        for key, engine in self._engines:
            if key != "cloud":
                continue
            try:
                for model_id in engine.list_models():
                    if model_id not in self._model_map:
                        self._model_map[model_id] = engine
                        self._model_key_map[model_id] = key
            except Exception as exc:
                logger.debug("Failed to list models for %s: %s", key, exc)

    _CLOUD_PREFIXES = ("gpt-", "o1-", "o3-", "o4-", "claude-", "gemini-", "openrouter/")

    def _engine_for(self, model: str) -> InferenceEngine:
        """Find the engine that owns a model, refreshing the map once if needed."""
        engine = self._model_map.get(model)
        if engine is not None:
            return engine
        # Refresh and retry (a new model may have been pulled)
        self._refresh_map()
        engine = self._model_map.get(model)
        if engine is not None:
            return engine
        # Do NOT auto-route cloud-prefixed models to the cloud engine when a
        # non-cloud backend is configured: an OpenAI-compatible backend
        # (Copilot, LM Studio, Ollama) may serve these IDs and the cloud
        # route would mis-direct them to OpenAI/Anthropic.
        # Only fall back to cloud when no non-cloud engine is present.
        non_cloud = [k for k, _ in self._engines if k != "cloud"]
        if not non_cloud:
            if any(model.startswith(p) for p in self._CLOUD_PREFIXES):
                for key, eng in self._engines:
                    if key == "cloud":
                        logger.info("Routing cloud model %r to cloud engine", model)
                        return eng
        # Non-cloud models: do NOT silently fall back to cloud. A transient
        # vLLM outage during a long agentic run would otherwise route every
        # call to cloud, producing confusing "invalid model ID" errors
        # across all tasks.
        raise ValueError(
            f"Model {model!r} not found in any engine "
            f"(known: {', '.join(sorted(self._model_map.keys())) or '<none>'}). "
            f"Check that the expected backend (e.g. vLLM server) is reachable."
        )

    def generate(
        self,
        messages: Sequence[Message],
        *,
        model: str,
        temperature: float = 0.7,
        max_tokens: int = 1024,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        return self._engine_for(model).generate(
            messages,
            model=model,
            temperature=temperature,
            max_tokens=max_tokens,
            **kwargs,
        )

    async def stream(
        self,
        messages: Sequence[Message],
        *,
        model: str,
        temperature: float = 0.7,
        max_tokens: int = 1024,
        **kwargs: Any,
    ) -> AsyncIterator[str]:
        async for token in self._engine_for(model).stream(
            messages,
            model=model,
            temperature=temperature,
            max_tokens=max_tokens,
            **kwargs,
        ):
            yield token

    async def stream_full(
        self,
        messages: Sequence[Message],
        *,
        model: str,
        **kwargs: Any,
    ) -> AsyncIterator["StreamChunk"]:
        """Delegate stream_full() to the engine that owns the model."""
        engine = self._engine_for(model)
        async for chunk in engine.stream_full(messages, model=model, **kwargs):
            yield chunk

    def list_models(self) -> List[str]:
        self._refresh_map()
        return list(self._model_map.keys())

    def engine_key_for(self, model: str) -> str | None:
        """Return the registry key of the engine advertising *model*."""
        key = self._model_key_map.get(model)
        if key is not None:
            return key
        self._refresh_map()
        return self._model_key_map.get(model)

    def health(self) -> bool:
        return any(engine.health() for _key, engine in self._engines)

    def close(self) -> None:
        for _key, engine in self._engines:
            engine.close()


__all__ = ["MultiEngine"]
