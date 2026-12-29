"""Route handlers for the OpenAI-compatible API server."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import uuid
import weakref
from dataclasses import replace
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from myjarvis.core.paths import get_config_dir
from myjarvis.core.types import Message, Role, ToolCall, ToolResult
from myjarvis.server.model_capabilities import is_embed_only_model
from myjarvis.server.models import (
    ChatCompletionChunk,
    ChatCompletionRequest,
    ChatCompletionResponse,
    Choice,
    ChoiceMessage,
    ComplexityInfo,
    DeltaMessage,
    ModelListResponse,
    ModelObject,
    StreamChoice,
    UsageInfo,
)

router = APIRouter()


@router.get("/v1/client/locality")
async def client_locality(request: Request) -> dict:
    from myjarvis.server.local_request import is_local_request

    return {"local": is_local_request(request)}


@router.post("/v1/chat/cancel")
async def cancel_chat(request: Request) -> dict:
    """Cancel an in-flight chat request by its client request_id."""
    from myjarvis.server.cancel import cancel_request

    try:
        body = await request.json()
    except Exception:
        body = {}
    request_id = str((body or {}).get("request_id") or "")
    return {"cancelled": cancel_request(request_id)}


def _run_with_cancel(fn, *args, cancel_event=None, **kwargs):
    """Run *fn* in a worker thread with a cooperative cancel event installed."""
    from myjarvis.agents.cancellation import reset_cancel_event, set_cancel_event

    token = set_cancel_event(cancel_event)
    try:
        return fn(*args, **kwargs)
    finally:
        reset_cancel_event(token)


def _agent_info_sse(info: dict[str, Any]) -> str:
    return f"event: agent_info\ndata: {json.dumps(info)}\n\n"


# One lock per agent instance. A chat request tracks tool calls by temporarily
# wrapping the shared agent's ``executor.execute``; without the lock two
# concurrent requests would overwrite each other's wrapper and each would see
# the other's tool events.
_TRACKING_LOCK_GUARD = threading.Lock()
_TRACKING_LOCKS: "weakref.WeakKeyDictionary[Any, threading.Lock]" = (
    weakref.WeakKeyDictionary()
)


def _agent_tracking_lock(agent) -> threading.Lock:
    """Return the shared tool-tracking lock for one agent instance."""
    with _TRACKING_LOCK_GUARD:
        lock = _TRACKING_LOCKS.get(agent)
        if lock is None:
            lock = threading.Lock()
            _TRACKING_LOCKS[agent] = lock
        return lock


def _to_messages(chat_messages) -> list[Message]:
    """Convert Pydantic ChatMessage objects to core Message objects."""
    messages = []
    for m in chat_messages:
        role = Role(m.role) if m.role in {r.value for r in Role} else Role.USER
        # sensor_context wordt geaccepteerd door het API-model maar niet als
        # metadata opgeslagen of in de prompt opgenomen (geen consumer).
        messages.append(
            Message(
                role=role,
                content=m.content or "",
                name=m.name,
                images=m.images or None,
                tool_calls=[
                    ToolCall(
                        id=tool_call.get("id", ""),
                        name=tool_call.get("function", {}).get("name", ""),
                        arguments=tool_call.get("function", {}).get("arguments", "{}"),
                    )
                    for tool_call in (m.tool_calls or [])
                ]
                or None,
                tool_call_id=m.tool_call_id,
            )
        )
    return messages


def _ensure_identity_prompt(messages: list[Message], app_config) -> list[Message]:
    """Return one leading system message, adding identity when needed.

    The desktop UI's chat backend posts only user/assistant turns to
    ``/v1/chat/completions`` (see ``frontend/.../Chat/InputArea.tsx``), so
    nothing grounds the model's identity. Without a system prompt the model
    answers from its training identity (e.g. "I'm Claude", "I am Qwen"),
    which is what #540 reported. The CLI paths inject this via
    ``SystemPromptBuilder`` / ``BaseAgent``; the engine-direct server paths
    did not. This mirrors the agent fallback in ``agents/_stubs.py``.

    If any caller-supplied message already carries a system role, the caller
    has supplied their own grounding and we do not add the server identity.
    All system messages are still folded into one leading entry because some
    chat templates reject multiple or mid-history system roles. Internally
    tagged memory context does not count as caller grounding.

    Resolution of the identity text: the config comes from ``app.state`` when
    wired, otherwise ``load_config()``; the prompt itself is assembled by
    ``SystemPromptBuilder`` from ``agent.default_system_prompt`` plus the
    persona files (SOUL.md/MEMORY.md/USER.md), matching
    ``_build_managed_system_prompt`` in ``agent_manager_routes.py``. Config
    resolution is wrapped so a broken/missing config degrades to "no
    injection" rather than crashing the endpoint, but the failure is logged
    (per REVIEW.md — never silently swallow).
    """

    def _is_caller_system_prompt(m: Message) -> bool:
        return m.role == Role.SYSTEM and not m.metadata.get("memory_context")

    system_messages = [message for message in messages if message.role == Role.SYSTEM]
    caller_supplied_system = any(
        _is_caller_system_prompt(message) for message in system_messages
    )
    identity_already_applied = any(
        message.metadata.get("myjarvis_identity_prompt") for message in system_messages
    )

    prompt = ""
    if not caller_supplied_system and not identity_already_applied:
        try:
            cfg = app_config
            if cfg is None:
                from myjarvis.core.config import load_config

                cfg = load_config()

            from myjarvis.prompt.builder import SystemPromptBuilder

            builder = SystemPromptBuilder(
                agent_template=cfg.agent.default_system_prompt or "",
                memory_files_config=getattr(cfg, "memory_files", None),
                system_prompt_config=getattr(cfg, "system_prompt", None),
            )
            prompt = builder.build()
        except Exception:
            logging.getLogger("myjarvis.server").debug(
                "Identity system prompt resolution failed; "
                "serving request without identity grounding",
                exc_info=True,
            )

    system_parts = []
    if prompt:
        system_parts.append(prompt)
    system_parts.extend(message.text for message in system_messages if message.text)
    non_system_messages = [
        message for message in messages if message.role != Role.SYSTEM
    ]

    if not system_parts:
        return non_system_messages

    if system_messages:
        first_system = system_messages[0]
        metadata = dict(first_system.metadata)
        if prompt:
            # Preserve the first system message's metadata while tagging the
            # server-built identity so BaseAgent does not build it a second
            # time if this normalized conversation later reaches agent code.
            metadata["myjarvis_identity_prompt"] = True
        combined_system = replace(
            first_system,
            content="\n\n".join(system_parts),
            metadata=metadata,
        )
    else:
        combined_system = Message(
            role=Role.SYSTEM,
            content=prompt,
            metadata={"myjarvis_identity_prompt": True},
        )

    return [combined_system, *non_system_messages]


@router.post("/v1/chat/completions")
async def chat_completions(request_body: ChatCompletionRequest, request: Request):
    """Handle chat completion requests (streaming and non-streaming)."""
    engine = request.app.state.engine
    agent = getattr(request.app.state, "agent", None)
    from myjarvis.core import runtime_model

    model = runtime_model.resolve_model(request_body.model)
    use_server_agent = (
        agent is not None
        and not request_body.tools
        and (not request_body.stream or bool(getattr(agent, "_tools", None)))
    )

    # Inject memory context into messages before dispatching
    config = getattr(request.app.state, "config", None)

    # Local-first routing: simple prompts and routine tool actions on a cloud
    # model can be handled by the local Guardian model instead.
    from myjarvis.server.agent_routing import decide_route

    selected_model = model
    route = decide_route(engine, model, request_body, config)
    model = route.model
    if route.routed:
        logging.getLogger("myjarvis.server").info(
            "Guardian-first routing: %s -> %s (%s)",
            selected_model,
            model,
            route.reason,
        )
    fallback_model = selected_model if route.routed else None
    fallback_engine = (
        _engine_key_for_model(engine, selected_model) or "cloud"
        if selected_model
        else "cloud"
    )
    memory_backend = getattr(request.app.state, "memory_backend", None)
    if (
        config is not None
        and config.agent.context_from_memory
        and request_body.memory_context is not False
        and request_body.messages
    ):
        try:
            from myjarvis.tools.storage.context import ContextConfig, inject_context

            memory_service = getattr(request.app.state, "memory_service", None)
            facts = memory_service.list_facts() if memory_service is not None else []
            # MemPalace recall: verbatim moments from earlier conversations.
            memories: list[str] = []

            # Extract query from the last user message. Skip memory context
            # injection when the message carries images (vision query) — the
            # text (e.g. "Wat is dit") is too vague and would pull in
            # irrelevant documents from the knowledge base.
            query_text = ""
            last_user_msg = None
            for m in reversed(request_body.messages):
                if m.role == "user":
                    last_user_msg = m
                    if m.content:
                        query_text = m.content
                    break
            has_images = (
                bool(getattr(last_user_msg, "images", None)) if last_user_msg else False
            )
            if has_images:
                query_text = ""

            if query_text:
                if memory_service is not None and hasattr(memory_service, "search_memories"):
                    try:
                        hits = memory_service.search_memories(
                            query_text, top_k=config.memory.context_top_k
                        )
                        memories = [
                            str(hit.get("text", "")).strip()
                            for hit in hits
                            if str(hit.get("text", "")).strip()
                        ]
                    except Exception:
                        memories = []
                messages = _to_messages(request_body.messages)
                # Direct engine paths need the server identity folded into
                # memory here so adapters receive one leading system message.
                # Agent paths build that same identity in BaseAgent; injecting
                # it at both layers duplicates the prompt around memory.
                if not use_server_agent:
                    messages = _ensure_identity_prompt(messages, config)
                ctx_cfg = ContextConfig(
                    top_k=config.memory.context_top_k,
                    min_score=config.memory.context_min_score,
                    max_context_tokens=config.memory.context_max_tokens,
                )
                # AI Priming: fixed notes from <config-dir>/priming that match
                # the request. A missing folder is a no-op.
                try:
                    from myjarvis.memory.priming import load_priming

                    priming = load_priming(query_text, config=config)
                except Exception:
                    priming = ""
                enriched = inject_context(
                    query_text,
                    messages,
                    memory_backend,
                    config=ctx_cfg,
                    facts=facts,
                    priming=priming,
                    memories=memories,
                )
                # Rebuild after identity/context merging so downstream engine
                # adapters always receive exactly one system message.
                from myjarvis.server.models import ChatMessage

                new_msgs = []
                for msg in enriched:
                    new_msgs.append(
                        ChatMessage(
                            role=msg.role.value,
                            content=msg.content,
                            name=msg.name,
                            tool_calls=[
                                {
                                    "id": tool_call.id,
                                    "type": "function",
                                    "function": {
                                        "name": tool_call.name,
                                        "arguments": tool_call.arguments,
                                    },
                                }
                                for tool_call in (msg.tool_calls or [])
                            ]
                            or None,
                            tool_call_id=getattr(msg, "tool_call_id", None),
                        )
                    )
                request_body.messages = new_msgs
        except Exception:
            logging.getLogger("myjarvis.server").debug(
                "Memory context injection failed",
                exc_info=True,
            )

    # Run complexity analysis on the last user message
    complexity_info = None
    query_text_for_complexity = ""
    for m in reversed(request_body.messages):
        if m.role == "user" and m.content:
            query_text_for_complexity = m.content
            break
    if query_text_for_complexity:
        try:
            from myjarvis.learning.routing.complexity import (
                adjust_tokens_for_model,
                score_complexity,
            )

            cr = score_complexity(query_text_for_complexity)
            suggested = adjust_tokens_for_model(
                cr.suggested_max_tokens,
                model,
            )
            complexity_info = ComplexityInfo(
                score=cr.score,
                tier=cr.tier,
                suggested_max_tokens=suggested,
            )
            # Bump max_tokens when complexity suggests more than what
            # the client requested — never reduce below the request value.
            if suggested > request_body.max_tokens:
                request_body.max_tokens = suggested
        except Exception:
            logging.getLogger("myjarvis.server").debug(
                "Complexity analysis failed",
                exc_info=True,
            )

    from myjarvis.server.cancel import register_request, release_request

    cancel_event = threading.Event()
    request_id = getattr(request_body, "request_id", None)
    if request_id:
        register_request(request_id, cancel_event)

    if request_body.stream:
        # When the client passes `tools`, stream the model's raw
        # OpenAI-compat function-calling decision directly from the engine
        # (bypassing the agent) — the streaming mirror of the non-streaming
        # #454 fix. Routing client-supplied tools through a server-side agent
        # would execute the agent's different tool set and drop the raw tool
        # call the caller expects (#414).
        #
        # Without client-supplied tools, keep streaming requests on the
        # configured server agent so its server-side tool loop is available
        # to the desktop UI and other stream:true clients (#735). Fall back to
        # direct token streaming when no tool-bearing agent is configured.
        if request_body.tools:
            release_request(request_id)
            return await _handle_stream_tools(
                engine,
                model,
                request_body,
                complexity_info,
                app_config=config,
                bus=getattr(request.app.state, "bus", None),
                memory_service=getattr(request.app.state, "memory_service", None),
            )
        if use_server_agent:
            try:
                return await _handle_agent_stream(
                    agent,
                    model,
                    request_body,
                    complexity_info,
                    trace_store=getattr(request.app.state, "trace_store", None),
                    bus=getattr(request.app.state, "bus", None),
                    memory_service=getattr(request.app.state, "memory_service", None),
                    agent_kind=route.agent,
                    agent_engine=route.engine,
                    agent_reason=route.reason,
                    selected_model=selected_model,
                    fallback_model=fallback_model,
                    fallback_engine=fallback_engine,
                    cancel_event=cancel_event,
                    request_id=request_id,
                    guardian_timeout=20.0 if route.routed else None,
                )
            except Exception:
                release_request(request_id)
                raise
        try:
            return await _handle_stream(
                engine,
                model,
                request_body,
                complexity_info,
                trace_store=getattr(request.app.state, "trace_store", None),
                app_config=config,
                bus=getattr(request.app.state, "bus", None),
                memory_service=getattr(request.app.state, "memory_service", None),
                agent_kind=route.agent,
                agent_engine=route.engine,
                agent_reason=route.reason,
                selected_model=selected_model,
                cancel_event=cancel_event,
                request_id=request_id,
            )
        except Exception:
            release_request(request_id)
            raise

    # Non-streaming: use agent if available, otherwise direct engine call.
    #
    # EXCEPTION: when the client explicitly passed `tools`, they're asking
    # for raw OpenAI-compat function-calling — return the model's
    # tool_call decision verbatim. Routing through `_handle_agent` would
    # call `agent.run(input_text)`, which IGNORES `request_body.tools`,
    # runs the agent's own internal tool loop with its own (different)
    # tool spec, and returns only `result.content` — so the model's
    # tool_calls vanish and the user sees a generic acknowledgement
    # (e.g. "Understood. If you have another request...") that the
    # agent's re-prompted LLM produced. See #414.
    #
    # If a future caller needs agent orchestration WITH client-supplied
    # tools (e.g. injecting MCP tools through this endpoint and wanting
    # the agent to execute them), add an explicit opt-in header rather
    # than removing this guard — silent re-routing is what produced #414.
    # ``_handle_agent`` (sync ``agent.run()``) and ``_handle_direct`` (sync
    # ``engine.generate()``) both make blocking upstream calls; run them in a
    # worker thread so a slow/wedged non-streaming request can't stall the
    # event loop and every other concurrent request with it.
    try:
        if use_server_agent:
            try:
                response = await asyncio.to_thread(
                    _run_with_cancel,
                    _handle_agent,
                    agent,
                    model,
                    request_body,
                    complexity_info,
                    trace_store=getattr(request.app.state, "trace_store", None),
                    bus=getattr(request.app.state, "bus", None),
                    cancel_event=cancel_event,
                )
            except Exception as exc:
                if route.routed and fallback_model and model != fallback_model:
                    logging.getLogger("myjarvis.server").warning(
                        "Guardian model %s failed (%s); falling back to %s",
                        model,
                        exc,
                        fallback_model,
                    )
                    cancel_event.set()
                    model = fallback_model
                    response = await asyncio.to_thread(
                        _run_with_cancel,
                        _handle_agent,
                        agent,
                        model,
                        request_body,
                        complexity_info,
                        trace_store=getattr(request.app.state, "trace_store", None),
                        bus=getattr(request.app.state, "bus", None),
                        cancel_event=cancel_event,
                    )
                else:
                    raise
        else:
            bus = getattr(request.app.state, "bus", None)
            response = await asyncio.to_thread(
                _handle_direct,
                engine,
                model,
                request_body,
                bus=bus,
                complexity_info=complexity_info,
                app_config=config,
            )
    finally:
        release_request(request_id)

    # Hand the completed exchange to the background memory service.
    _remember_exchange(
        getattr(request.app.state, "memory_service", None),
        query_text_for_complexity,
        response,
        bus=getattr(request.app.state, "bus", None),
        source="server.chat",
    )
    return response


def _response_content(response) -> str:
    """Extract assistant text from an OpenAI-compatible response object."""
    content = ""
    choices = getattr(response, "choices", None)
    if choices:
        content = getattr(choices[0].message, "content", "") or ""
    return content


def _record_completed_exchange(
    memory_service,
    user_text: str,
    assistant_text: str,
    *,
    bus=None,
    source: str = "server.chat",
) -> None:
    """Publish or submit a completed exchange without blocking a reply."""
    if not user_text:
        return
    try:
        if bus is not None:
            from myjarvis.memory import publish_completed_exchange

            publish_completed_exchange(
                bus,
                user_text,
                assistant_text,
                source=source,
            )
        elif memory_service is not None:
            memory_service.submit(user_text, assistant_text)
    except Exception:  # noqa: BLE001 — memory is best-effort, never fail a reply
        logging.getLogger("myjarvis.server").debug(
            "Memory submit failed",
            exc_info=True,
        )


def _remember_exchange(
    memory_service,
    user_text: str,
    response,
    *,
    bus=None,
    source: str = "server.chat",
) -> None:
    """Record a completed non-streaming exchange."""
    _record_completed_exchange(
        memory_service,
        user_text,
        _response_content(response),
        bus=bus,
        source=source,
    )


def _engine_key_for_model(engine: Any, model: str) -> str | None:
    """Resolve the engine that advertised *model* through wrapper layers."""
    from myjarvis.engine.multi import MultiEngine
    from myjarvis.security.guardrails import GuardrailsEngine
    from myjarvis.telemetry.instrumented_engine import InstrumentedEngine

    current = engine
    while current is not None:
        if isinstance(current, MultiEngine):
            return current.engine_key_for(model)
        if isinstance(current, InstrumentedEngine):
            current = current._inner
            continue
        if isinstance(current, GuardrailsEngine):
            current = current._engine
            continue
        engine_id = getattr(current, "engine_id", None)
        return engine_id if isinstance(engine_id, str) else None
    return None


def _uses_direct_cloud_router(engine: Any, model: str) -> bool:
    """Whether *model* should bypass the configured engine for direct cloud."""
    from myjarvis.engine.multi import MultiEngine
    from myjarvis.security.guardrails import GuardrailsEngine
    from myjarvis.telemetry.instrumented_engine import InstrumentedEngine

    # Unwrap to find the underlying MultiEngine (if any).
    cur = engine
    multi = None
    while cur is not None:
        if isinstance(cur, MultiEngine):
            multi = cur
            break
        if isinstance(cur, InstrumentedEngine):
            cur = cur._inner
            continue
        if isinstance(cur, GuardrailsEngine):
            cur = cur._engine
            continue
        break

    # If a non-cloud engine is configured (e.g. an OpenAI-compatible
    # backend like Copilot/LM Studio/Ollama), never bypass to the direct
    # cloud router. Copilot serves gpt-/claude- models over /chat/completions
    # and the cloud router would otherwise mis-route them to OpenAI/Anthropic.
    if multi is not None:
        non_cloud = [k for k, _ in multi._engines if k != "cloud"]
        if non_cloud:
            return False

    from myjarvis.server.cloud_router import is_cloud_model

    key = _engine_key_for_model(engine, model)
    if key is not None and key != "cloud":
        return False
    return is_cloud_model(model)


def _handle_direct(
    engine,
    model: str,
    req: ChatCompletionRequest,
    bus=None,
    complexity_info=None,
    app_config=None,
) -> ChatCompletionResponse:
    """Direct engine call without agent."""
    messages = _to_messages(req.messages)
    messages = _ensure_identity_prompt(messages, app_config)
    kwargs: dict[str, Any] = {}
    if req.tools:
        kwargs["tools"] = req.tools
    if bus:
        from myjarvis.telemetry.instrumented_engine import InstrumentedEngine
        from myjarvis.telemetry.wrapper import instrumented_generate

        # `app.state.engine` may already be an InstrumentedEngine (the
        # common case when telemetry is wired in). If we then wrap it
        # with `instrumented_generate`, BOTH layers fire a
        # TELEMETRY_RECORD per call:
        #
        #   - InstrumentedEngine.generate() publishes a FULL record
        #     (energy_joules, GPU stats, token_counting_version, ...).
        #   - instrumented_generate() publishes a BARE record (timing +
        #     tokens only; no energy meter, no version stamp).
        #
        # The doubled count was the dominant driver of the bimodal
        # Wh/token distribution on the public leaderboard.
        #
        # The fix below is NOT "unwrap and call instrumented_generate":
        # that would have replaced "doubled records" with "every
        # request emits only a bare record with no energy / no version",
        # which the leaderboard's `current_methodology_only=True` filter
        # would then drop entirely. Instead, when the engine is already
        # an InstrumentedEngine, skip the wrapper and call `generate`
        # directly — InstrumentedEngine publishes the full per-record
        # event itself with energy + version intact. Only fall back to
        # the lightweight wrapper for engines that aren't already
        # instrumented.
        if isinstance(engine, InstrumentedEngine):
            result = engine.generate(
                messages,
                model=model,
                temperature=req.temperature,
                max_tokens=req.max_tokens,
                **kwargs,
            )
        else:
            result = instrumented_generate(
                engine,
                messages,
                model=model,
                bus=bus,
                temperature=req.temperature,
                max_tokens=req.max_tokens,
                **kwargs,
            )
    else:
        result = engine.generate(
            messages,
            model=model,
            temperature=req.temperature,
            max_tokens=req.max_tokens,
            **kwargs,
        )
    content = result.get("content", "")
    usage = result.get("usage", {})

    choice_msg = ChoiceMessage(role="assistant", content=content)
    # Include tool calls if present
    tool_calls = result.get("tool_calls")
    if tool_calls:
        choice_msg.tool_calls = [
            {
                "id": tc.get("id", ""),
                "type": "function",
                "function": {
                    "name": tc.get("name", ""),
                    "arguments": tc.get("arguments", "{}"),
                },
            }
            for tc in tool_calls
        ]

    return ChatCompletionResponse(
        model=model,
        choices=[
            Choice(
                message=choice_msg,
                finish_reason=result.get("finish_reason", "stop"),
            )
        ],
        usage=UsageInfo(
            prompt_tokens=usage.get("prompt_tokens", 0),
            completion_tokens=usage.get("completion_tokens", 0),
            total_tokens=usage.get("total_tokens", 0),
        ),
        complexity=complexity_info,
    )


# _handle_agent runs on a worker thread (via asyncio.to_thread) for both
# the streaming and non-streaming routes, so concurrent requests against
# the same shared agent execute on real OS threads and can genuinely
# interleave. A lock per agent *instance* serializes the
# override-run-restore critical section below so one request's temporary
# `model` override can never be read as another's "original" value (#759).
# Key by object identity rather than by the agent itself: custom agents may be
# unhashable or may not support weak references.  The values are weak so this
# registry retains neither the agent nor an idle lock.  A caller keeps the lock
# alive from lookup through the full override/run/restore critical section.
_agent_model_locks: "weakref.WeakValueDictionary[int, threading.Lock]" = (
    weakref.WeakValueDictionary()
)
_agent_model_locks_guard = threading.Lock()


def _get_agent_model_lock(agent: Any) -> threading.Lock:
    """Return the lock serializing model overrides for *agent*, creating it
    on first use. One lock per agent instance, not global, so unrelated
    agents don't serialize against each other."""
    agent_id = id(agent)
    with _agent_model_locks_guard:
        lock = _agent_model_locks.get(agent_id)
        if lock is None:
            lock = threading.Lock()
            _agent_model_locks[agent_id] = lock
        return lock


def _handle_agent(
    agent,
    model: str,
    req: ChatCompletionRequest,
    complexity_info=None,
    *,
    trace_store=None,
    bus=None,
) -> ChatCompletionResponse:
    """Run through agent.

    When *trace_store* is set, the agent run is wrapped in a
    ``TraceCollector`` (mirroring ``system/orchestrator.py``) so every
    completion records a ``Trace`` to ``traces.db``. Previously this endpoint
    called ``agent.run()`` raw, so the server never produced traces:
    ``traces.db`` stayed empty and spec_search's cold-start gate
    (``check_readiness``, min 20 traces) could never open.
    """
    from myjarvis.agents._stubs import AgentContext

    # Last message is the input
    input_text = req.messages[-1].content if req.messages else ""
    input_images = req.messages[-1].images if req.messages else None

    # Build context from prior messages
    ctx = AgentContext()
    if len(req.messages) > 1:
        prior = _to_messages(req.messages[:-1])
        for m in prior:
            ctx.conversation.add(m)
    # Attach images so the agent forwards them to the vision-capable model.
    if input_images:
        ctx.metadata["images"] = list(input_images)

    # Override agent model for this request if the caller specified one.
    # Locked for the full override-run-restore cycle (#759): only the
    # override/restore lines racing wouldn't be enough, since agent.run()
    # itself reads self._model throughout the call.
    with _get_agent_model_lock(agent):
        original_model = agent._model
        if model:
            agent._model = model
        try:
            if trace_store is not None:
                from myjarvis.traces.collector import TraceCollector

                collector = TraceCollector(agent, store=trace_store, bus=bus)
                result = collector.run(input_text, context=ctx)
            else:
                result = agent.run(input_text, context=ctx)
        finally:
            agent._model = original_model

    usage = UsageInfo(
        prompt_tokens=result.metadata.get("prompt_tokens", 0),
        completion_tokens=result.metadata.get("completion_tokens", 0),
        total_tokens=result.metadata.get("total_tokens", 0),
    )

    # Surface the tools the agent actually ran so non-streaming clients
    # (and the persisted chat history) keep a real record of those actions.
    # AgentResult carries ToolResult entries; convert them to the OpenAI
    # tool_calls shape. Arguments are stored as a dict on ToolResult.metadata.
    response_tool_calls = None
    tool_results = getattr(result, "tool_results", None) or []
    if tool_results:
        response_tool_calls = []
        for idx, tool_result in enumerate(tool_results):
            name = getattr(tool_result, "tool_name", "") or getattr(
                tool_result, "name", ""
            )
            metadata = getattr(tool_result, "metadata", None) or {}
            arguments = metadata.get("arguments", "")
            if not isinstance(arguments, str):
                try:
                    arguments = json.dumps(arguments)
                except (TypeError, ValueError):
                    arguments = json.dumps(str(arguments))
            if arguments == "" or arguments == "null":
                arguments = "{}"
            tc_id = metadata.get("id") or metadata.get("tool_call_id") or f"call_{idx}"
            response_tool_calls.append(
                {
                    "id": tc_id,
                    "type": "function",
                    "function": {"name": name, "arguments": arguments},
                }
            )

    # Include audio metadata if the agent produced audio (e.g. morning digest)
    audio_meta = None
    audio_path = result.metadata.get("audio_path", "")
    if audio_path:
        from pathlib import Path

        from myjarvis.server.models import AudioMeta

        if Path(audio_path).exists():
            audio_meta = AudioMeta(url="/api/digest/audio")

    return ChatCompletionResponse(
        model=model,
        choices=[
            Choice(
                message=ChoiceMessage(
                    role="assistant",
                    content=result.content,
                    tool_calls=response_tool_calls,
                    audio=audio_meta,
                ),
                finish_reason="stop",
            )
        ],
        usage=usage,
        complexity=complexity_info,
    )


async def _handle_agent_stream(
    agent,
    model: str,
    req: ChatCompletionRequest,
    complexity_info=None,
    *,
    trace_store=None,
    bus=None,
    memory_service=None,
    agent_kind: str = "cloud",
    agent_engine: str = "",
    agent_reason: str = "",
    selected_model: str | None = None,
    fallback_model: str | None = None,
    fallback_engine: str = "",
    cancel_event: threading.Event | None = None,
    request_id: str | None = None,
    guardian_timeout: float | None = None,
):
    """Run the configured agent and return its result as an SSE response.

    Agents own the tool-execution loop, which is synchronous today.  Run that
    loop in a worker thread and stream its final answer once complete.  This
    keeps ``stream:true`` clients (including the desktop UI) on the same agent
    and configured toolkit as non-streaming requests instead of bypassing the
    agent and silently dropping server-side tools.

    The stream starts with an ``agent_info`` event naming the actual agent
    (cloud or local Guardian) and model.  Cancelling the request (Stop button,
    Escape, or client disconnect) sets ``cancel_event``; the agent loop and tool
    executor stop at the next safe point and the SSE stream files ``[DONE]``.

    Requests that explicitly supply OpenAI ``tools`` continue to use
    ``_handle_stream_tools`` so their raw tool-call deltas are preserved.
    """
    chunk_id = f"chatcmpl-{uuid.uuid4().hex[:12]}"
    query_text = ""
    for message in reversed(req.messages):
        if message.role == "user" and message.content:
            query_text = message.content
            break

    active_model = model
    active_kind = agent_kind
    active_engine = agent_engine or agent_kind
    active_reason = agent_reason
    active_selected = selected_model or model

    async def generate():
        nonlocal active_model, active_kind, active_engine, active_reason
        import json as _json
        import queue as _queue
        import time as _time

        from myjarvis.agents.cancellation import reset_cancel_event, set_cancel_event
        from myjarvis.server.cancel import release_request

        completed = False
        try:
            first_chunk = ChatCompletionChunk(
                id=chunk_id,
                model=active_model,
                choices=[StreamChoice(delta=DeltaMessage(role="assistant"))],
            )
            first_dict = _json.loads(first_chunk.model_dump_json())
            first_dict["telemetry"] = {
                "engine": active_engine,
                "model": active_model,
                "agent": active_kind,
            }
            yield f"data: {_json.dumps(first_dict)}\n\n"
            yield _agent_info_sse(
                {
                    "agent": active_kind,
                    "label": "Guardian agent" if active_kind == "guardian" else "Cloud agent",
                    "model": active_model,
                    "engine": active_engine,
                    "reason": active_reason,
                    "selected_model": active_selected,
                    "routed": active_kind != "cloud" or active_model != active_selected,
                }
            )

            attempt = 0
            response = None
            while response is None:
                attempt += 1
                # Mirror the agent's tool executions as SSE events while its
                # synchronous loop runs in a worker thread. Without them the
                # UI never learns what the agent ran, so the client cannot
                # send that record back on later turns and the model ends up
                # denying real actions.
                tool_events: "_queue.Queue[dict]" = _queue.Queue()
                executor = getattr(agent, "_executor", None)
                original_execute = getattr(executor, "execute", None)
                tracking = executor is not None and callable(original_execute)

                def _tracked_execute(tool_call):
                    if cancel_event is not None and cancel_event.is_set():
                        return ToolResult(
                            tool_name=getattr(tool_call, "name", ""),
                            content="Cancelled by user.",
                            success=False,
                        )
                    tool_name = getattr(tool_call, "name", "")
                    raw_args = getattr(tool_call, "arguments", "")
                    logging.getLogger("myjarvis.server").info(
                        "Tool start: %s args=%s", tool_name, str(raw_args)[:200]
                    )
                    try:
                        parsed_args = (
                            _json.loads(raw_args)
                            if isinstance(raw_args, str) and raw_args
                            else {}
                        )
                    except (TypeError, ValueError):
                        parsed_args = {"raw": raw_args}
                    tool_events.put(
                        {"type": "start", "tool": tool_name, "arguments": parsed_args}
                    )
                    started = _time.monotonic()
                    try:
                        result = original_execute(tool_call)
                    except Exception as tool_exc:
                        tool_events.put(
                            {
                                "type": "end",
                                "tool": tool_name,
                                "success": False,
                                "latency": (_time.monotonic() - started) * 1000,
                                "result": f"Error: {tool_exc}",
                            }
                        )
                        raise
                    end_event = {
                        "type": "end",
                        "tool": tool_name,
                        "success": bool(getattr(result, "success", False)),
                        "latency": (_time.monotonic() - started) * 1000,
                        "result": (getattr(result, "content", "") or "")[:4000],
                    }
                    metadata = getattr(result, "metadata", None)
                    if isinstance(metadata, dict) and metadata.get("audio_url"):
                        end_event["audio_url"] = metadata["audio_url"]
                    tool_events.put(end_event)
                    return result

                def _run_agent(model_for_run=active_model) -> Any:
                    """Run the agent with this request's tool events installed.

                    The whole install-run-restore cycle holds the agent's
                    tracking lock, so a second request waits instead of swapping
                    the wrapper under the first one. The wrapper is restored
                    before the lock is released.
                    """
                    token = set_cancel_event(cancel_event)
                    try:
                        with _agent_tracking_lock(agent):
                            if not tracking:
                                return _handle_agent(
                                    agent,
                                    model_for_run,
                                    req,
                                    complexity_info,
                                    trace_store=trace_store,
                                    bus=bus,
                                )
                            executor.execute = _tracked_execute
                            try:
                                return _handle_agent(
                                    agent,
                                    model_for_run,
                                    req,
                                    complexity_info,
                                    trace_store=trace_store,
                                    bus=bus,
                                )
                            finally:
                                executor.execute = original_execute
                    finally:
                        reset_cancel_event(token)

                try:
                    guardian_deadline = None
                    if (
                        guardian_timeout
                        and active_kind == "guardian"
                        and fallback_model
                        and active_model != fallback_model
                    ):
                        guardian_deadline = _time.monotonic() + float(guardian_timeout)
                    agent_task = asyncio.create_task(asyncio.to_thread(_run_agent))
                    cancelled = False
                    fallback_triggered = False
                    while True:
                        if cancel_event is not None and cancel_event.is_set():
                            cancelled = True
                            break
                        if guardian_deadline is not None and _time.monotonic() >= guardian_deadline:
                            logging.getLogger("myjarvis.server").warning(
                                "Guardian timed out after %s s; falling back to %s",
                                guardian_timeout,
                                fallback_model,
                            )
                            if cancel_event is not None:
                                cancel_event.set()
                            agent_task.cancel()
                            try:
                                await agent_task
                            except BaseException:  # noqa: BLE001
                                pass
                            if fallback_model and active_model != fallback_model and attempt == 1:
                                active_model = fallback_model
                                active_kind = "cloud"
                                active_engine = fallback_engine or "cloud"
                                active_reason = "Guardian te langzaam — teruggevallen op cloud"
                                guardian_deadline = None
                                yield _agent_info_sse(
                                    {
                                        "agent": active_kind,
                                        "label": "Cloud agent",
                                        "model": active_model,
                                        "engine": active_engine,
                                        "reason": active_reason,
                                        "selected_model": active_selected,
                                        "routed": False,
                                    }
                                )
                                fallback_triggered = True
                                break
                            # No fallback available: report and stop.
                            error_chunk = ChatCompletionChunk(
                                id=chunk_id,
                                model=active_model,
                                choices=[
                                    StreamChoice(
                                        delta=DeltaMessage(
                                            content="Sorry, the local model took too long.",
                                        ),
                                        finish_reason="stop",
                                    )
                                ],
                            )
                            yield f"data: {error_chunk.model_dump_json()}\n\n"
                            yield "data: [DONE]\n\n"
                            completed = True
                            return
                        if agent_task.done() and tool_events.empty():
                            break
                        try:
                            event = await asyncio.to_thread(
                                tool_events.get, True, 0.1
                            )
                        except _queue.Empty:
                            continue
                        event_name = (
                            "tool_call_start"
                            if event["type"] == "start"
                            else "tool_call_end"
                        )
                        payload = _json.dumps(
                            {
                                key: value
                                for key, value in event.items()
                                if key != "type"
                            }
                        )
                        yield f"event: {event_name}\ndata: {payload}\n\n"
                    if fallback_triggered:
                        continue
                    if cancelled:
                        def _consume_done(task):
                            try:
                                if not task.cancelled():
                                    task.exception()
                            except Exception:
                                pass

                        agent_task.add_done_callback(_consume_done)
                        yield "data: [DONE]\n\n"
                        completed = True
                        return
                    response = await agent_task
                except Exception as exc:
                    if cancel_event is not None and cancel_event.is_set():
                        yield "data: [DONE]\n\n"
                        completed = True
                        return
                    if (
                        fallback_model
                        and active_model != fallback_model
                        and attempt == 1
                    ):
                        logging.getLogger("myjarvis.server").warning(
                            "Guardian model %s failed (%s); falling back to %s",
                            active_model,
                            exc,
                            fallback_model,
                        )
                        active_model = fallback_model
                        active_kind = "cloud"
                        active_engine = fallback_engine or "cloud"
                        active_reason = (
                            "Guardian niet bereikbaar — teruggevallen op cloud"
                        )
                        yield _agent_info_sse(
                            {
                                "agent": active_kind,
                                "label": "Cloud agent",
                                "model": active_model,
                                "engine": active_engine,
                                "reason": active_reason,
                                "selected_model": active_selected,
                                "routed": False,
                            }
                        )
                        continue
                    logging.getLogger("myjarvis.server").error(
                        "Agent stream error: %s",
                        exc,
                        exc_info=True,
                    )
                    error_chunk = ChatCompletionChunk(
                        id=chunk_id,
                        model=active_model,
                        choices=[
                            StreamChoice(
                                delta=DeltaMessage(
                                    content=f"Sorry, an error occurred: {exc}",
                                ),
                                finish_reason="stop",
                            )
                        ],
                    )
                    yield f"data: {error_chunk.model_dump_json()}\n\n"
                    yield "data: [DONE]\n\n"
                    completed = True
                    return

            content = _response_content(response)
            if content:
                content_chunk = ChatCompletionChunk(
                    id=chunk_id,
                    model=active_model,
                    choices=[StreamChoice(delta=DeltaMessage(content=content))],
                )
                yield f"data: {content_chunk.model_dump_json()}\n\n"

            finish_chunk = ChatCompletionChunk(
                id=chunk_id,
                model=active_model,
                choices=[
                    StreamChoice(delta=DeltaMessage(), finish_reason="stop"),
                ],
            )
            finish_data = _json.loads(finish_chunk.model_dump_json())
            finish_data["usage"] = response.usage.model_dump()
            finish_data.setdefault("telemetry", {})
            finish_data["telemetry"].update(
                {
                    "engine": active_engine,
                    "model": active_model,
                    "agent": active_kind,
                }
            )
            if complexity_info is not None:
                finish_data["complexity"] = complexity_info.model_dump()
            yield f"data: {_json.dumps(finish_data)}\n\n"

            _record_completed_exchange(
                memory_service,
                query_text,
                content,
                bus=bus,
                source="server.chat.stream",
            )
            yield "data: [DONE]\n\n"
            completed = True
        finally:
            if not completed and cancel_event is not None:
                cancel_event.set()
            release_request(request_id)

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive"},
    )


async def _handle_stream_tools(
    engine,
    model: str,
    req: ChatCompletionRequest,
    complexity_info=None,
    *,
    app_config=None,
    bus=None,
    memory_service=None,
):
    """Stream a raw OpenAI-compat function-calling response via SSE.

    Used when the client passes `tools` together with `stream:true`.  Sources
    tool_calls from ``engine.stream_full()`` (which forwards the tools to the
    backend and parses tool_calls out of the streamed response) and emits them
    as SSE deltas, bypassing the agent entirely.  This is the streaming mirror
    of the non-streaming ``_handle_direct`` tool path.

    Engines without a tool-aware ``stream_full`` override fall back to the
    base-class default (content tokens + a ``stop`` finish_reason, no
    tool_calls) — identical to the prior plain-stream behaviour, so this never
    regresses non-tool-capable engines.
    """
    messages = _to_messages(req.messages)
    messages = _ensure_identity_prompt(messages, app_config)
    chunk_id = f"chatcmpl-{uuid.uuid4().hex[:12]}"
    use_cloud = _uses_direct_cloud_router(engine, model)
    telemetry_engine = (
        "cloud" if use_cloud else (_engine_key_for_model(engine, model) or "ollama")
    )
    query_text = ""
    for _m in reversed(req.messages):
        if _m.role == "user" and _m.content:
            query_text = _m.content
            break

    async def generate():
        full_content = ""
        # Send the role chunk first (OpenAI convention).
        first_chunk = ChatCompletionChunk(
            id=chunk_id,
            model=model,
            choices=[StreamChoice(delta=DeltaMessage(role="assistant"))],
        )
        yield f"data: {first_chunk.model_dump_json()}\n\n"

        finish_reason = "stop"
        try:
            async for sc in engine.stream_full(
                messages,
                model=model,
                temperature=req.temperature,
                max_tokens=req.max_tokens,
                tools=req.tools,
            ):
                if sc.content:
                    full_content += sc.content
                    content_chunk = ChatCompletionChunk(
                        id=chunk_id,
                        model=model,
                        choices=[StreamChoice(delta=DeltaMessage(content=sc.content))],
                    )
                    yield f"data: {content_chunk.model_dump_json()}\n\n"
                if sc.tool_calls:
                    tc_chunk = ChatCompletionChunk(
                        id=chunk_id,
                        model=model,
                        choices=[
                            StreamChoice(delta=DeltaMessage(tool_calls=sc.tool_calls))
                        ],
                    )
                    yield f"data: {tc_chunk.model_dump_json()}\n\n"
                if sc.finish_reason:
                    finish_reason = sc.finish_reason
        except Exception as exc:
            import logging

            logging.getLogger("myjarvis.server").error(
                "Tool stream error: %s",
                exc,
                exc_info=True,
            )
            error_chunk = ChatCompletionChunk(
                id=chunk_id,
                model=model,
                choices=[
                    StreamChoice(
                        delta=DeltaMessage(
                            content=f"\n\nError during generation: {exc}",
                        ),
                        finish_reason="stop",
                    )
                ],
            )
            yield f"data: {error_chunk.model_dump_json()}\n\n"
            yield "data: [DONE]\n\n"
            return

        import json as _json

        finish_data = ChatCompletionChunk(
            id=chunk_id,
            model=model,
            choices=[StreamChoice(delta=DeltaMessage(), finish_reason=finish_reason)],
        )
        finish_dict = _json.loads(finish_data.model_dump_json())
        # Tag the finish chunk with the engine label, matching _handle_stream
        # so UI/telemetry consumers see the same field on the tools path.
        finish_dict.setdefault("telemetry", {})
        finish_dict["telemetry"]["engine"] = telemetry_engine
        if complexity_info is not None:
            finish_dict["complexity"] = complexity_info.model_dump()
        yield f"data: {_json.dumps(finish_dict)}\n\n"
        if full_content:
            _record_completed_exchange(
                memory_service,
                query_text,
                full_content,
                bus=bus,
                source="server.chat.stream",
            )
        yield "data: [DONE]\n\n"

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive"},
    )


async def _handle_stream(
    engine,
    model: str,
    req: ChatCompletionRequest,
    complexity_info=None,
    *,
    trace_store=None,
    app_config=None,
    bus=None,
    memory_service=None,
    agent_kind: str = "cloud",
    agent_engine: str = "",
    agent_reason: str = "",
    selected_model: str | None = None,
    cancel_event: threading.Event | None = None,
    request_id: str | None = None,
):
    """Stream response using SSE format.

    This no-agent fallback streams straight from the engine, bypassing the
    ``TraceCollector``. When *trace_store* is set we accumulate the streamed
    tokens and record a minimal ``Trace`` once the stream completes
    successfully.
    """
    import time

    from myjarvis.server.agent_routing import classify_agent
    from myjarvis.server.cancel import release_request
    from myjarvis.server.cloud_router import stream_cloud, stream_local

    messages = _to_messages(req.messages)
    messages = _ensure_identity_prompt(messages, app_config)
    chunk_id = f"chatcmpl-{uuid.uuid4().hex[:12]}"

    # Last user message — recorded as the trace query.
    query_text = ""
    for _m in reversed(req.messages):
        if _m.role == "user" and _m.content:
            query_text = _m.content
            break

    # Route directly to the right backend — bypasses engine routing entirely
    # so broken MultiEngine state can never misdirect requests.
    use_cloud = _uses_direct_cloud_router(engine, model)
    telemetry_engine = (
        "cloud" if use_cloud else (_engine_key_for_model(engine, model) or "ollama")
    )

    async def generate():
        import json as _json

        started_at = time.time()
        full_content = ""
        # Start with the configured route, then correct it below if the
        # MultiEngine safety path deliberately bypasses that route.
        actual_telemetry_engine = telemetry_engine
        active_agent = agent_kind
        completed = False
        try:
            first_chunk = ChatCompletionChunk(
                id=chunk_id,
                model=model,
                choices=[
                    StreamChoice(
                        delta=DeltaMessage(role="assistant"),
                    )
                ],
            )
            first_dict = _json.loads(first_chunk.model_dump_json())
            first_dict["telemetry"] = {
                "engine": telemetry_engine,
                "model": model,
                "agent": agent_kind,
            }
            yield f"data: {_json.dumps(first_dict)}\n\n"
            yield _agent_info_sse(
                {
                    "agent": agent_kind,
                    "label": "Guardian agent" if agent_kind == "guardian" else "Cloud agent",
                    "model": model,
                    "engine": agent_engine or telemetry_engine,
                    "reason": agent_reason,
                    "selected_model": selected_model or model,
                    "routed": bool(selected_model and selected_model != model),
                }
            )

            def _iter_for(candidate: str):
                """Pick the token source for one model: cloud API or local engine."""
                if _uses_direct_cloud_router(engine, candidate):
                    return stream_cloud(
                        candidate, messages, req.temperature, req.max_tokens
                    )
                _use_local_fallback = False
                try:
                    from myjarvis.engine.multi import MultiEngine

                    _inner = getattr(engine, "_inner", engine)
                    if isinstance(_inner, MultiEngine):
                        _routed = _inner._engine_for(candidate)
                        if _routed is not None and getattr(_routed, "is_cloud", False):
                            _use_local_fallback = True
                except Exception:
                    pass
                if _use_local_fallback:
                    return stream_local(
                        candidate, messages, req.temperature, req.max_tokens
                    )
                return engine.stream(
                    messages,
                    model=candidate,
                    temperature=req.temperature,
                    max_tokens=req.max_tokens,
                )

            cancelled = False
            try:
                # Model ladder: try the chosen model, then the configured
                # fallbacks, as long as no text has been sent to the user yet.
                from myjarvis.core.model_ladder import model_ladder

                ladder = model_ladder(app_config, model)
                for candidate in ladder:
                    if cancel_event is not None and cancel_event.is_set():
                        cancelled = True
                        break
                    if _uses_direct_cloud_router(engine, candidate):
                        actual_telemetry_engine = telemetry_engine
                    elif candidate == model and use_cloud:
                        actual_telemetry_engine = telemetry_engine
                    else:
                        # The MultiEngine safety path may deliberately bypass a
                        # cloud-routed model to the local engine; report that as
                        # "ollama" so telemetry follows the backend that produced
                        # the tokens.
                        _local_fallback = False
                        try:
                            from myjarvis.engine.multi import MultiEngine

                            _inner = getattr(engine, "_inner", engine)
                            if isinstance(_inner, MultiEngine):
                                _routed = _inner._engine_for(candidate)
                                if _routed is not None and getattr(
                                    _routed, "is_cloud", False
                                ):
                                    _local_fallback = True
                        except Exception:
                            pass
                        if _local_fallback:
                            actual_telemetry_engine = "ollama"
                        else:
                            actual_telemetry_engine = (
                                _engine_key_for_model(engine, candidate) or "ollama"
                            )
                    active_agent = classify_agent(
                        actual_telemetry_engine,
                        candidate,
                        direct_cloud=use_cloud,
                    )
                    try:
                        async for token in _iter_for(candidate):
                            if cancel_event is not None and cancel_event.is_set():
                                cancelled = True
                                break
                            full_content += token
                            chunk = ChatCompletionChunk(
                                id=chunk_id,
                                model=model,
                                choices=[
                                    StreamChoice(
                                        delta=DeltaMessage(content=token),
                                    )
                                ],
                            )
                            yield f"data: {chunk.model_dump_json()}\n\n"
                        if cancelled:
                            break
                        break
                    except Exception as ladder_exc:
                        if full_content or candidate == ladder[-1]:
                            raise
                        logging.getLogger("myjarvis.server").warning(
                            "Model %s failed (%s); trying the next fallback",
                            candidate,
                            ladder_exc,
                        )
            except Exception as exc:
                # Surface errors as a content chunk so the frontend can
                # display them instead of silently failing.
                logging.getLogger("myjarvis.server").error(
                    "Stream error: %s",
                    exc,
                    exc_info=True,
                )
                error_chunk = ChatCompletionChunk(
                    id=chunk_id,
                    model=model,
                    choices=[
                        StreamChoice(
                            delta=DeltaMessage(
                                content=f"\n\nError during generation: {exc}",
                            ),
                            finish_reason="stop",
                        )
                    ],
                )
                yield f"data: {error_chunk.model_dump_json()}\n\n"
                yield "data: [DONE]\n\n"
                completed = True
                return

            if cancelled:
                yield "data: [DONE]\n\n"
                completed = True
                return

            # Record a trace for the completed stream (best-effort; never breaks
            # the response). Mirrors the agent path so streamed chats also
            # populate traces.db.
            if trace_store is not None and full_content:
                from myjarvis.traces.collector import record_response_trace

                record_response_trace(
                    trace_store,
                    query=query_text,
                    result=full_content,
                    model=model,
                    engine=actual_telemetry_engine,
                    started_at=started_at,
                    ended_at=time.time(),
                )

            if full_content:
                _record_completed_exchange(
                    memory_service,
                    query_text,
                    full_content,
                    bus=bus,
                    source="server.chat.stream",
                )

            # Send finish chunk with usage data if available
            finish_data = ChatCompletionChunk(
                id=chunk_id,
                model=model,
                choices=[
                    StreamChoice(
                        delta=DeltaMessage(),
                        finish_reason="stop",
                    )
                ],
            )
            finish_dict = _json.loads(finish_data.model_dump_json())

            # Tag the finish chunk with the backend that actually yielded tokens,
            # including the explicit local fallback around a stale MultiEngine map.
            finish_dict.setdefault("telemetry", {})
            finish_dict["telemetry"].update(
                {
                    "engine": actual_telemetry_engine,
                    "model": model,
                    "agent": active_agent,
                }
            )

            if complexity_info is not None:
                finish_dict["complexity"] = complexity_info.model_dump()

            yield f"data: {_json.dumps(finish_dict)}\n\n"
            yield "data: [DONE]\n\n"
            completed = True
        finally:
            if not completed and cancel_event is not None:
                cancel_event.set()
            release_request(request_id)

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive"},
    )


@router.get("/v1/models")
async def list_models(request: Request) -> ModelListResponse:
    """List selectable engine models for the installed-model picker.

    Direct cloud models live in the Cloud Models tab. Models advertised by a
    configured LiteLLM engine remain here because LiteLLM owns their routing
    and may use provider-qualified IDs that resemble OpenRouter IDs.
    """
    from myjarvis.server.cloud_router import is_cloud_model, list_local_models

    # Prefer engine.list_models() so mock engines work in tests.
    # Filter out direct-cloud model IDs that may appear via MultiEngine, but
    # retain provider-qualified IDs owned by the configured LiteLLM engine.
    # Fall back to direct Ollama query only when the engine returns nothing.
    engine = request.app.state.engine
    all_ids = await asyncio.to_thread(engine.list_models)
    # Ollama serves registry tags that contain a slash, e.g.
    # "nanbeige/Nanbeige4.3-3B:q4_k_m". get_provider() guesses "openrouter"
    # for any such name, so is_cloud_model() alone hid installed local models
    # from the picker. Keep whatever the configured Ollama engine advertises.
    model_ids = [
        m
        for m in all_ids
        if not is_cloud_model(m)
        or _engine_key_for_model(engine, m) in ("litellm", "uzu", "ollama")
    ]
    if not model_ids:
        model_ids = await list_local_models()

    # Keep embed-only models out of the chat model picker. They still work for
    # memory/retrieval via the embedder path; putting them in /v1/models made
    # the UI auto-select nomic-embed-text and fail every generation with 400.
    model_ids = [m for m in model_ids if not is_embed_only_model(m)]

    return ModelListResponse(
        data=[
            ModelObject(
                id=mid,
                owned_by=(
                    "litellm"
                    if _engine_key_for_model(engine, mid) == "litellm"
                    else "myjarvis"
                ),
            )
            for mid in model_ids
        ],
    )


@router.post("/v1/models/pull")
async def pull_model(request: Request):
    """Pull / download a model from the Ollama registry."""
    body = await request.json()
    model_name = body.get("model", "").strip()
    if not model_name:
        raise HTTPException(status_code=400, detail="'model' field is required")

    engine = request.app.state.engine
    engine_name = getattr(request.app.state, "engine_name", "")
    # Only Ollama supports pulling
    if engine_name != "ollama" and getattr(engine, "engine_id", "") != "ollama":
        raise HTTPException(
            status_code=501,
            detail="Model pulling is only supported with the Ollama engine",
        )

    import httpx as _httpx

    host = getattr(engine, "_host", "http://localhost:11434")
    try:
        async with _httpx.AsyncClient(base_url=host, timeout=600.0) as client:
            resp = await client.post(
                "/api/pull",
                json={"name": model_name, "stream": False},
            )
        resp.raise_for_status()
    except (_httpx.ConnectError, _httpx.TimeoutException) as exc:
        raise HTTPException(status_code=502, detail=f"Ollama unreachable: {exc}")
    except _httpx.HTTPStatusError as exc:
        raise HTTPException(
            status_code=exc.response.status_code,
            detail=f"Ollama error: {exc.response.text[:300]}",
        )

    return {"status": "ok", "model": model_name}


@router.delete("/v1/models/{model_name:path}")
async def delete_model(model_name: str, request: Request):
    """Delete a model from Ollama."""
    engine = request.app.state.engine
    engine_name = getattr(request.app.state, "engine_name", "")
    if engine_name != "ollama" and getattr(engine, "engine_id", "") != "ollama":
        raise HTTPException(status_code=501, detail="Only supported with Ollama engine")

    import httpx as _httpx

    host = getattr(engine, "_host", "http://localhost:11434")
    try:
        async with _httpx.AsyncClient(base_url=host, timeout=30.0) as client:
            resp = await client.request(
                "DELETE",
                "/api/delete",
                json={"name": model_name},
            )
        resp.raise_for_status()
    except (_httpx.ConnectError, _httpx.TimeoutException) as exc:
        raise HTTPException(status_code=502, detail=f"Ollama unreachable: {exc}")
    except _httpx.HTTPStatusError as exc:
        raise HTTPException(
            status_code=exc.response.status_code,
            detail=f"Ollama error: {exc.response.text[:300]}",
        )

    return {"status": "deleted", "model": model_name}


@router.post("/v1/cloud/reload")
async def reload_cloud_engine(request: Request):
    """Hot-reload cloud API keys and (re-)initialize the cloud engine.

    Called by the desktop app immediately after the user saves a cloud API
    key so that cloud models become available without a full app restart.
    """
    import os

    submitted_keys: dict[str, str] | None = None
    try:
        body = await request.json()
        raw_keys = body.get("keys") if isinstance(body, dict) else None
        if isinstance(raw_keys, dict):
            submitted_keys = {
                str(k): str(v)
                for k, v in raw_keys.items()
                if str(k).endswith("_API_KEY")
            }
    except Exception:
        submitted_keys = None

    if submitted_keys is not None:
        for key, value in submitted_keys.items():
            if value:
                os.environ[key] = value
            else:
                os.environ.pop(key, None)
    else:
        # Compatibility fallback for non-desktop/manual configurations.
        keys_path = get_config_dir() / "cloud-keys.env"
        if keys_path.exists():
            for raw_line in keys_path.read_text().splitlines():
                line = raw_line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    os.environ[k.strip()] = v.strip()

    # Try to build a fresh CloudEngine.
    try:
        from myjarvis.engine.cloud import CloudEngine
        from myjarvis.engine.multi import MultiEngine

        cloud = CloudEngine()
        if not cloud.health():
            return {
                "status": "no_cloud",
                "message": "No cloud models available (check API keys)",
            }
    except Exception as exc:
        return {"status": "error", "message": str(exc)}

    # Locate the innermost engine, working through InstrumentedEngine layers.
    outer = request.app.state.engine
    inner = getattr(outer, "_inner", outer)

    if isinstance(inner, MultiEngine):
        # Replace or insert the cloud entry in the existing MultiEngine.
        new_engines = [(k, e) for k, e in inner._engines if k != "cloud"]
        new_engines.append(("cloud", cloud))
        inner._engines = new_engines
        inner._refresh_map()
    else:
        # Wrap the existing engine (which may be security-wrapped) with a new
        # MultiEngine that includes the cloud engine.
        engine_name = getattr(request.app.state, "engine_name", "local")
        new_multi = MultiEngine([(engine_name, inner), ("cloud", cloud)])
        if hasattr(outer, "_inner"):
            outer._inner = new_multi
        else:
            request.app.state.engine = new_multi
        request.app.state.engine_name = "multi"

    return {"status": "ok", "message": "Cloud engine reloaded"}


def _build_copilot_engine(config):
    """Build the GitHub Copilot (``uzu``) engine from saved credentials.

    The token lives in the credential store (``UZU_API_KEY``), never in the
    repo. ``UZU_HOST`` may override the host from ``config.toml``.
    """
    from myjarvis.core.credentials import get_tool_credential
    from myjarvis.engine.openai_compat_engines import UzuEngine

    host = get_tool_credential("copilot", "UZU_HOST") or (
        getattr(config.engine.uzu, "host", "") or None
    )
    api_key = get_tool_credential("copilot", "UZU_API_KEY") or None
    return UzuEngine(host=host, api_key=api_key)


@router.get("/v1/copilot/models")
async def copilot_models(request: Request):
    """List the models the GitHub Copilot endpoint serves for the saved key.

    Used by Settings so the user can pick a Copilot model. Never returns the
    token itself.
    """
    engine = _build_copilot_engine(request.app.state.config)
    try:
        models = engine.list_models()
    finally:
        engine.close()
    return {
        "host": engine._host,
        "configured": bool(engine._api_key),
        "models": models,
    }


@router.post("/v1/copilot/reload")
async def reload_copilot_engine(request: Request):
    """Swap in a fresh Copilot engine so a saved token takes effect at once."""
    from myjarvis.engine.multi import MultiEngine

    engine = _build_copilot_engine(request.app.state.config)
    if not engine.health():
        engine.close()
        return {
            "status": "unavailable",
            "message": "Copilot endpoint is not reachable with the saved key",
        }

    outer = request.app.state.engine
    inner = getattr(outer, "_inner", outer)
    if isinstance(inner, MultiEngine):
        others = [(k, e) for k, e in inner._engines if k != "uzu"]
        inner._engines = [("uzu", engine), *others]
        inner._refresh_map()
    else:
        engine_name = getattr(request.app.state, "engine_name", "local")
        new_multi = MultiEngine([("uzu", engine), (engine_name, inner)])
        if hasattr(outer, "_inner"):
            outer._inner = new_multi
        else:
            request.app.state.engine = new_multi
        request.app.state.engine_name = "multi"

    return {"status": "ok", "models": engine.list_models()}


@router.get("/v1/home-assistant/status")
async def home_assistant_status(request: Request):
    """Report Home Assistant MCP connection state and discovered tools."""
    from myjarvis.core.credentials import get_tool_credential

    url = get_tool_credential("home_assistant", "HOME_ASSISTANT_URL")
    token = get_tool_credential("home_assistant", "HOME_ASSISTANT_TOKEN")
    verify_raw = get_tool_credential("home_assistant", "HOME_ASSISTANT_VERIFY_SSL")
    verify = str(verify_raw).strip().lower() not in ("false", "0", "no", "off") if verify_raw is not None else True
    configured = bool(url and token)
    tools: list[str] = []
    message = ""
    if configured:
        try:
            from myjarvis.mcp.client import MCPClient
            from myjarvis.mcp.transport import StreamableHTTPTransport
            from myjarvis.tools.mcp_adapter import MCPToolProvider

            transport = StreamableHTTPTransport(
                url=f"{str(url).rstrip('/')}/api/mcp", token=token, verify=verify
            )
            client = MCPClient(transport)
            client.initialize()
            provider = MCPToolProvider(client)
            discovered = provider.discover()
            tools = [t.spec.name for t in discovered]
            client.close()
        except Exception as exc:
            message = str(exc)
    else:
        message = "Home Assistant URL and token are not configured."
    return {
        "configured": configured,
        "url": url or "",
        "verify": verify,
        "tools": tools,
        "tool_count": len(tools),
        "message": message,
        "connected": configured and len(tools) > 0 and not message,
    }


@router.post("/v1/home-assistant/reload")
async def reload_home_assistant(request: Request):
    """Re-discover Home Assistant MCP tools after credentials change."""
    # Invalidate cached MCP tools so the agent picks up the new connection.
    try:
        with request.app.state._mcp_discovery_lock:
            request.app.state._mcp_tools_cache = None
            clients = list(getattr(request.app.state, "_mcp_clients", []) or [])
            request.app.state._mcp_clients = []
        for c in clients:
            try:
                c.close()
            except Exception:
                pass
    except Exception:
        pass

    status = await home_assistant_status(request)
    # Trigger a full re-discovery so the cache is warm for the next chat.
    try:
        from myjarvis.server.agent_manager_routes import _get_mcp_tools

        _get_mcp_tools(request.app.state)
    except Exception:
        pass
    return status


@router.get("/v1/home-assistant/cameras")
async def home_assistant_cameras(request: Request):
    """List Home Assistant camera entities (for the Cameras page)."""
    from myjarvis.core.credentials import get_tool_credential

    url = get_tool_credential("home_assistant", "HOME_ASSISTANT_URL")
    token = get_tool_credential("home_assistant", "HOME_ASSISTANT_TOKEN")
    verify_raw = get_tool_credential("home_assistant", "HOME_ASSISTANT_VERIFY_SSL")
    verify = str(verify_raw).strip().lower() not in ("false", "0", "no", "off") if verify_raw is not None else True
    if not (url and token):
        raise HTTPException(status_code=400, detail="Home Assistant not configured")

    def _fetch():
        import requests
        import urllib3
        if not verify:
            urllib3.disable_warnings()
        r = requests.get(
            f"{str(url).rstrip('/')}/api/states",
            headers={"Authorization": f"Bearer {token}"},
            verify=verify,
            timeout=20,
        )
        r.raise_for_status()
        return r.json()

    import asyncio
    states = await asyncio.to_thread(_fetch)
    cameras = []
    for s in states or []:
        eid = s.get("entity_id", "")
        if not eid.startswith("camera."):
            continue
        attrs = s.get("attributes") or {}
        state = s.get("state")
        sf = attrs.get("supported_features")
        supported = state not in ("unavailable", "unknown") and sf not in (None, 0)
        cameras.append({
            "entity_id": eid,
            "name": attrs.get("friendly_name") or eid,
            "state": state,
            "supported_features": sf,
            "supported": supported,
        })
    cameras.sort(key=lambda c: c["name"].lower())
    return {"cameras": cameras, "count": len(cameras)}


@router.get("/v1/home-assistant/camera/{entity_id:path}/snapshot")
async def home_assistant_camera_snapshot(entity_id: str, request: Request):
    """Proxy a single camera snapshot image from Home Assistant."""
    from fastapi.responses import Response
    from myjarvis.core.credentials import get_tool_credential

    url = get_tool_credential("home_assistant", "HOME_ASSISTANT_URL")
    token = get_tool_credential("home_assistant", "HOME_ASSISTANT_TOKEN")
    verify_raw = get_tool_credential("home_assistant", "HOME_ASSISTANT_VERIFY_SSL")
    verify = str(verify_raw).strip().lower() not in ("false", "0", "no", "off") if verify_raw is not None else True
    if not (url and token):
        raise HTTPException(status_code=400, detail="Home Assistant not configured")

    def _fetch():
        import requests
        import urllib3
        if not verify:
            urllib3.disable_warnings()
        r = requests.get(
            f"{str(url).rstrip('/')}/api/camera_proxy/{entity_id}",
            headers={"Authorization": f"Bearer {token}"},
            verify=verify,
            timeout=20,
        )
        r.raise_for_status()
        ctype = r.headers.get("content-type", "image/jpeg")
        return r.content, ctype

    import asyncio
    try:
        content, ctype = await asyncio.to_thread(_fetch)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Snapshot failed: {exc}")
    return Response(content=content, media_type=ctype)


# ---------------------------------------------------------------------------
# Combined camera management (HA selection + direct brand cameras)
# ---------------------------------------------------------------------------

import json as _json
import uuid as _uuid
from pathlib import Path as _Path


def _cameras_config_path() -> _Path:
    from myjarvis.core.config import DEFAULT_CONFIG_DIR

    return _Path(DEFAULT_CONFIG_DIR) / "cameras.json"


_HA_DOMAINS = ("camera", "light", "media_player", "switch", "climate", "cover", "fan", "lock")


def _load_cameras_config() -> dict:
    p = _cameras_config_path()
    if not p.exists():
        return {"ha_selected": None, "direct": [], "selections": {d: None for d in _HA_DOMAINS}}
    try:
        data = _json.loads(p.read_text())
    except Exception:
        return {"ha_selected": None, "direct": [], "selections": {d: None for d in _HA_DOMAINS}}
    if not isinstance(data, dict):
        return {"ha_selected": None, "direct": [], "selections": {d: None for d in _HA_DOMAINS}}
    data.setdefault("ha_selected", None)
    data.setdefault("direct", [])
    if not isinstance(data["direct"], list):
        data["direct"] = []
    if not isinstance(data.get("groups"), list):
        data["groups"] = []
    sel = data.get("selections")
    if not isinstance(sel, dict):
        sel = {}
    # migrate legacy ha_selected -> selections.camera
    if "camera" not in sel:
        sel["camera"] = data.get("ha_selected")
    for d in _HA_DOMAINS:
        sel.setdefault(d, None)
    data["selections"] = sel
    return data


def _save_cameras_config(data: dict) -> None:
    p = _cameras_config_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(_json.dumps(data, indent=2))


def _camera_groups(cfg: dict) -> list[dict]:
    """Return valid camera groups from the saved config."""
    groups = []
    for item in cfg.get("groups") or []:
        if not isinstance(item, dict):
            continue
        gid = str(item.get("id") or "").strip()
        name = str(item.get("name") or "").strip()
        raw_ids = item.get("camera_ids") or []
        if not isinstance(raw_ids, list):
            continue
        ids = list(dict.fromkeys(str(x).strip() for x in raw_ids if str(x).strip()))
        if not gid.startswith("group:") or not name or len(ids) < 2:
            continue
        default_id = str(item.get("default_id") or "").strip()
        if default_id not in ids:
            default_id = ids[0]
        groups.append({
            "id": gid,
            "name": name,
            "camera_ids": ids,
            "default_id": default_id,
        })
    return groups


@router.get("/v1/cameras")
async def list_cameras(request: Request):
    """Combined list of selected HA cameras and directly added cameras."""
    from myjarvis.core.credentials import get_tool_credential

    cfg = _load_cameras_config()
    sel = cfg.get("selections") or {}
    ha_selected = sel.get("camera", cfg.get("ha_selected"))  # None = all
    direct = cfg.get("direct") or []

    url = get_tool_credential("home_assistant", "HOME_ASSISTANT_URL")
    token = get_tool_credential("home_assistant", "HOME_ASSISTANT_TOKEN")
    verify_raw = get_tool_credential("home_assistant", "HOME_ASSISTANT_VERIFY_SSL")
    verify = str(verify_raw).strip().lower() not in ("false", "0", "no", "off") if verify_raw is not None else True

    cameras = []
    # HA cameras
    if url and token:
        def _fetch_states():
            import requests
            import urllib3
            if not verify:
                urllib3.disable_warnings()
            r = requests.get(
                f"{str(url).rstrip('/')}/api/states",
                headers={"Authorization": f"Bearer {token}"},
                verify=verify,
                timeout=20,
            )
            r.raise_for_status()
            return r.json()

        import asyncio
        try:
            states = await asyncio.to_thread(_fetch_states)
            for s in states or []:
                eid = s.get("entity_id", "")
                if not eid.startswith("camera."):
                    continue
                attrs = s.get("attributes") or {}
                state = s.get("state")
                sf = attrs.get("supported_features")
                # Skip cameras without snapshot support (unavailable or no snapshot feature).
                if state in ("unavailable", "unknown") or sf in (None, 0):
                    continue
                if ha_selected is not None and eid not in ha_selected:
                    continue
                cameras.append({
                    "id": f"ha:{eid}",
                    "name": attrs.get("friendly_name") or eid,
                    "brand": "home_assistant",
                    "source": "ha",
                    "entity_id": eid,
                    "state": s.get("state"),
                })
        except Exception:
            pass

    # Direct cameras
    for d in direct:
        cameras.append({
            "id": d.get("id"),
            "name": d.get("name") or d.get("id"),
            "brand": d.get("brand") or "direct",
            "source": "direct",
            "url": d.get("url"),
            "state": "idle",
        })

    cameras.sort(key=lambda c: (c.get("name") or "").lower())
    return {"cameras": cameras, "count": len(cameras)}


@router.get("/v1/cameras/groups")
async def list_camera_groups(request: Request):
    """List bundled cameras and the default camera of each bundle."""
    cfg = _load_cameras_config()
    return {"groups": _camera_groups(cfg)}


@router.put("/v1/cameras/groups")
async def save_camera_groups(request: Request):
    """Replace the camera bundles."""
    body = await request.json()
    raw_groups = body.get("groups")
    if not isinstance(raw_groups, list):
        raise HTTPException(status_code=400, detail="groups must be a list")
    groups = []
    used_cameras: set[str] = set()
    seen_ids: set[str] = set()
    for item in raw_groups:
        if not isinstance(item, dict):
            raise HTTPException(status_code=400, detail="Each group must be an object")
        name = str(item.get("name") or "").strip()
        if not name:
            raise HTTPException(status_code=400, detail="Group name is required")
        raw_ids = item.get("camera_ids")
        if not isinstance(raw_ids, list):
            raise HTTPException(status_code=400, detail="camera_ids must be a list")
        ids = list(dict.fromkeys(str(x).strip() for x in raw_ids if str(x).strip()))
        if len(ids) < 2:
            raise HTTPException(status_code=400, detail="A group needs at least two cameras")
        if used_cameras.intersection(ids):
            raise HTTPException(status_code=400, detail="A camera can only be in one group")
        used_cameras.update(ids)
        gid = str(item.get("id") or "").strip()
        if not gid.startswith("group:") or gid in seen_ids:
            gid = f"group:{_uuid.uuid4()}"
        seen_ids.add(gid)
        default_id = str(item.get("default_id") or "").strip()
        if default_id not in ids:
            default_id = ids[0]
        groups.append({
            "id": gid,
            "name": name,
            "camera_ids": ids,
            "default_id": default_id,
        })
    cfg = _load_cameras_config()
    cfg["groups"] = groups
    _save_cameras_config(cfg)
    return {"groups": groups}


@router.get("/v1/cameras/ha-selection")
async def get_ha_camera_selection(request: Request):
    cfg = _load_cameras_config()
    sel = cfg.get("selections") or {}
    ids = sel.get("camera", cfg.get("ha_selected"))
    return {"entity_ids": ids}  # None means all


@router.put("/v1/cameras/ha-selection")
async def set_ha_camera_selection(request: Request):
    body = await request.json()
    ids = body.get("entity_ids")
    if ids is not None and not isinstance(ids, list):
        raise HTTPException(status_code=400, detail="entity_ids must be a list or null")
    cfg = _load_cameras_config()
    cfg["ha_selected"] = ids
    cfg.setdefault("selections", {})["camera"] = ids
    _save_cameras_config(cfg)
    return {"entity_ids": cfg["ha_selected"]}


@router.get("/v1/home-assistant/entities/{domain}")
async def home_assistant_entities(domain: str, request: Request):
    """List Home Assistant entities for a domain (camera, light, media_player)."""
    from myjarvis.core.credentials import get_tool_credential

    if domain not in _HA_DOMAINS:
        raise HTTPException(status_code=400, detail="Unsupported domain")
    prefix = f"{domain}."

    url = get_tool_credential("home_assistant", "HOME_ASSISTANT_URL")
    token = get_tool_credential("home_assistant", "HOME_ASSISTANT_TOKEN")
    verify_raw = get_tool_credential("home_assistant", "HOME_ASSISTANT_VERIFY_SSL")
    verify = str(verify_raw).strip().lower() not in ("false", "0", "no", "off") if verify_raw is not None else True
    if not (url and token):
        raise HTTPException(status_code=400, detail="Home Assistant not configured")

    def _fetch():
        import requests
        import urllib3
        if not verify:
            urllib3.disable_warnings()
        r = requests.get(
            f"{str(url).rstrip('/')}/api/states",
            headers={"Authorization": f"Bearer {token}"},
            verify=verify,
            timeout=20,
        )
        r.raise_for_status()
        return r.json()

    import asyncio
    states = await asyncio.to_thread(_fetch)
    items = []
    for s in states or []:
        eid = s.get("entity_id", "")
        if not eid.startswith(prefix):
            continue
        attrs = s.get("attributes") or {}
        state = s.get("state")
        sf = attrs.get("supported_features")
        supported = True
        if domain == "camera":
            supported = state not in ("unavailable", "unknown") and sf not in (None, 0)
        items.append({
            "entity_id": eid,
            "name": attrs.get("friendly_name") or eid,
            "state": state,
            "supported_features": sf,
            "supported": supported,
        })
    items.sort(key=lambda c: (c.get("name") or "").lower())
    return {"entities": items, "count": len(items)}


@router.get("/v1/ha-selection/{domain}")
async def get_ha_selection(domain: str, request: Request):
    if domain not in _HA_DOMAINS:
        raise HTTPException(status_code=400, detail="Unsupported domain")
    cfg = _load_cameras_config()
    sel = cfg.get("selections") or {}
    ids = sel.get(domain)
    if domain == "camera" and ids is None and "ha_selected" in cfg and cfg.get("ha_selected") is not None:
        ids = cfg.get("ha_selected")
    return {"entity_ids": ids}  # None means all


@router.put("/v1/ha-selection/{domain}")
async def set_ha_selection(domain: str, request: Request):
    if domain not in _HA_DOMAINS:
        raise HTTPException(status_code=400, detail="Unsupported domain")
    body = await request.json()
    ids = body.get("entity_ids")
    if ids is not None and not isinstance(ids, list):
        raise HTTPException(status_code=400, detail="entity_ids must be a list or null")
    cfg = _load_cameras_config()
    cfg.setdefault("selections", {})[domain] = ids
    if domain == "camera":
        cfg["ha_selected"] = ids
    _save_cameras_config(cfg)
    return {"entity_ids": cfg["selections"][domain]}


@router.post("/v1/cameras")
async def add_camera(request: Request):
    body = await request.json()
    name = (body.get("name") or "").strip()
    brand = (body.get("brand") or "generic").strip()
    url = (body.get("url") or "").strip()
    if not (name and url):
        raise HTTPException(status_code=400, detail="name and url are required")
    entry = {
        "id": f"direct:{_uuid.uuid4()}",
        "name": name,
        "brand": brand,
        "url": url,
        "username": body.get("username") or "",
        "password": body.get("password") or "",
        "verify_ssl": bool(body.get("verify_ssl", True)),
    }
    cfg = _load_cameras_config()
    cfg.setdefault("direct", []).append(entry)
    _save_cameras_config(cfg)
    return entry


@router.delete("/v1/cameras/{camera_id:path}")
async def delete_camera(camera_id: str, request: Request):
    if not camera_id.startswith("direct:"):
        raise HTTPException(status_code=400, detail="Only direct cameras can be deleted")
    cfg = _load_cameras_config()
    before = len(cfg.get("direct") or [])
    cfg["direct"] = [d for d in (cfg.get("direct") or []) if d.get("id") != camera_id]
    if len(cfg["direct"]) == before:
        raise HTTPException(status_code=404, detail="Camera not found")
    next_groups = []
    for group in _camera_groups(cfg):
        remaining = [cid for cid in group["camera_ids"] if cid != camera_id]
        if len(remaining) < 2:
            continue
        next_groups.append({
            **group,
            "camera_ids": remaining,
            "default_id": group["default_id"] if group["default_id"] in remaining else remaining[0],
        })
    cfg["groups"] = next_groups
    _save_cameras_config(cfg)
    return {"deleted": camera_id}


@router.get("/v1/cameras/{camera_id:path}/snapshot")
async def camera_snapshot(camera_id: str, request: Request):
    """Proxy a snapshot for any combined camera."""
    from fastapi.responses import Response

    if camera_id.startswith("ha:"):
        entity_id = camera_id[3:]
        # reuse HA snapshot logic
        from myjarvis.core.credentials import get_tool_credential
        url = get_tool_credential("home_assistant", "HOME_ASSISTANT_URL")
        token = get_tool_credential("home_assistant", "HOME_ASSISTANT_TOKEN")
        verify_raw = get_tool_credential("home_assistant", "HOME_ASSISTANT_VERIFY_SSL")
        verify = str(verify_raw).strip().lower() not in ("false", "0", "no", "off") if verify_raw is not None else True
        if not (url and token):
            raise HTTPException(status_code=400, detail="Home Assistant not configured")

        def _fetch():
            import requests
            import urllib3
            if not verify:
                urllib3.disable_warnings()
            r = requests.get(
                f"{str(url).rstrip('/')}/api/camera_proxy/{entity_id}",
                headers={"Authorization": f"Bearer {token}"},
                verify=verify,
                timeout=20,
            )
            r.raise_for_status()
            ctype = r.headers.get("content-type", "image/jpeg")
            return r.content, ctype

        import asyncio
        try:
            content, ctype = await asyncio.to_thread(_fetch)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Snapshot failed: {exc}")
        return Response(content=content, media_type=ctype)

    # direct
    cfg = _load_cameras_config()
    entry = next((d for d in (cfg.get("direct") or []) if d.get("id") == camera_id), None)
    if entry is None:
        raise HTTPException(status_code=404, detail="Camera not found")

    def _fetch():
        import requests
        import urllib3
        verify = bool(entry.get("verify_ssl", True))
        if not verify:
            urllib3.disable_warnings()
        auth = None
        if entry.get("username"):
            auth = (entry["username"], entry.get("password") or "")
        r = requests.get(
            entry["url"],
            auth=auth,
            verify=verify,
            timeout=20,
        )
        r.raise_for_status()
        ctype = r.headers.get("content-type", "image/jpeg")
        return r.content, ctype

    import asyncio
    try:
        content, ctype = await asyncio.to_thread(_fetch)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Snapshot failed: {exc}")
    return Response(content=content, media_type=ctype)


@router.get("/v1/cameras/{camera_id:path}/stream")
async def camera_stream(camera_id: str, request: Request, single: bool = False):
    """Proxy a live camera stream (MJPEG) or snapshot URL for the enlarged view.

    With ``?single=1`` the server returns one JPEG frame instead of an endless
    stream. The Tauri app uses this because its webview cannot read streaming
    fetch responses.
    """
    import httpx
    from starlette.responses import StreamingResponse

    headers: dict[str, str] = {}
    auth = None
    verify = True
    if camera_id.startswith("ha:"):
        entity_id = camera_id[3:]
        from myjarvis.core.credentials import get_tool_credential
        url = get_tool_credential("home_assistant", "HOME_ASSISTANT_URL")
        token = get_tool_credential("home_assistant", "HOME_ASSISTANT_TOKEN")
        verify_raw = get_tool_credential("home_assistant", "HOME_ASSISTANT_VERIFY_SSL")
        verify = str(verify_raw).strip().lower() not in ("false", "0", "no", "off") if verify_raw is not None else True
        if not (url and token):
            raise HTTPException(status_code=400, detail="Home Assistant not configured")
        target = f"{str(url).rstrip('/')}/api/camera_proxy_stream/{entity_id}"
        headers = {"Authorization": f"Bearer {token}"}
    else:
        cfg = _load_cameras_config()
        entry = next((d for d in (cfg.get("direct") or []) if d.get("id") == camera_id), None)
        if entry is None:
            raise HTTPException(status_code=404, detail="Camera not found")
        target = str(entry.get("url") or "")
        if not target:
            raise HTTPException(status_code=400, detail="Camera URL is empty")
        verify = bool(entry.get("verify_ssl", True))
        if entry.get("username"):
            auth = (entry["username"], entry.get("password") or "")

    client = httpx.AsyncClient(
        verify=verify,
        auth=auth,
        follow_redirects=True,
        timeout=httpx.Timeout(connect=15.0, read=None, write=30.0, pool=15.0),
    )
    try:
        upstream = await client.send(client.build_request("GET", target, headers=headers), stream=True)
    except Exception as exc:
        await client.aclose()
        raise HTTPException(status_code=502, detail=f"Camera stream failed: {exc}")
    if upstream.status_code >= 400:
        status = upstream.status_code
        await upstream.aclose()
        await client.aclose()
        raise HTTPException(status_code=502, detail=f"Camera stream failed: HTTP {status}")

    ctype = upstream.headers.get("content-type", "image/jpeg")

    if single:
        import asyncio

        from fastapi.responses import Response

        is_multipart = "multipart" in ctype.lower()
        try:
            if is_multipart:
                buf = bytearray()

                async def _first_frame() -> bytes:
                    async for chunk in upstream.aiter_bytes():
                        buf.extend(chunk)
                        start = buf.find(b"\xff\xd8")
                        if start != -1:
                            end = buf.find(b"\xff\xd9", start + 2)
                            if end != -1:
                                return bytes(buf[start : end + 2])
                        if len(buf) > 8_000_000:
                            break
                    return bytes(buf)

                frame = await asyncio.wait_for(_first_frame(), timeout=12.0)
            else:
                parts = []
                total = 0
                async for chunk in upstream.aiter_bytes():
                    parts.append(chunk)
                    total += len(chunk)
                    if total > 10_000_000:
                        break
                frame = b"".join(parts)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Camera snapshot failed: {exc}") from exc
        finally:
            await upstream.aclose()
            await client.aclose()
        return Response(
            content=frame,
            media_type="image/jpeg" if is_multipart else ctype,
            headers={"Cache-Control": "no-store"},
        )

    async def _body():
        try:
            async for chunk in upstream.aiter_bytes():
                yield chunk
        except Exception:
            pass
        finally:
            await upstream.aclose()
            await client.aclose()

    return StreamingResponse(
        _body(),
        media_type=ctype,
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@router.get("/v1/savings")
async def savings(request: Request):
    """Return savings summary compared to cloud providers.

    Only includes telemetry from the current server session so that
    counters start at zero each time a new model + agent is launched.
    """
    from myjarvis.core.config import DEFAULT_CONFIG_DIR
    from myjarvis.server.savings import compute_savings, savings_to_dict
    from myjarvis.telemetry.aggregator import TelemetryAggregator

    db_path = DEFAULT_CONFIG_DIR / "telemetry.db"
    if not db_path.exists():
        empty = compute_savings(0, 0, 0)
        return savings_to_dict(empty)

    session_start = getattr(request.app.state, "session_start", None)

    agg = TelemetryAggregator(db_path)
    try:
        # current_methodology_only excludes pre-fix legacy rows from
        # the leaderboard's per-token efficiency numerator/denominator
        # — see the comment on _time_filter for the bimodal-Wh/token
        # background.
        summary = agg.summary(since=session_start, current_methodology_only=True)
        # Exclude cloud model tokens from savings — only local
        # inference counts toward cost savings.
        _cloud_prefixes = (
            "gpt-",
            "o1-",
            "o3-",
            "o4-",
            "claude-",
            "gemini-",
            "openrouter/",
        )
        local_models = [
            m
            for m in summary.per_model
            if not any(m.model_id.startswith(p) for p in _cloud_prefixes)
        ]
        result = compute_savings(
            prompt_tokens=sum(m.prompt_tokens for m in local_models),
            completion_tokens=sum(m.completion_tokens for m in local_models),
            total_calls=sum(m.call_count for m in local_models),
            session_start=session_start if session_start else 0.0,
            prompt_tokens_evaluated=sum(
                m.prompt_tokens_evaluated for m in local_models
            ),
        )
        return savings_to_dict(result)
    finally:
        agg.close()


@router.post("/v1/telemetry/reset")
async def reset_telemetry():
    """Clear all stored telemetry records.

    Useful after updating token-counting methodology — clears
    historical records that were computed under the old rules so
    that the savings dashboard and leaderboard submissions start
    fresh with corrected values.
    """
    from myjarvis.core.config import DEFAULT_CONFIG_DIR
    from myjarvis.telemetry.aggregator import TelemetryAggregator

    db_path = DEFAULT_CONFIG_DIR / "telemetry.db"
    if not db_path.exists():
        return {"status": "ok", "records_cleared": 0}

    agg = TelemetryAggregator(db_path)
    try:
        count = agg.clear()
    finally:
        agg.close()
    return {"status": "ok", "records_cleared": count}


@router.get("/v1/server/memory")
async def server_memory():
    """Return live memory usage of the machine running Jarvis."""
    try:
        import psutil

        vm = psutil.virtual_memory()
        total = int(vm.total)
        available = int(vm.available)
        used = max(0, total - available)
        if total <= 0:
            return {"available": False, "reason": "no_data"}
        try:
            cpu_pct = round(psutil.cpu_percent(interval=0.15), 1)
        except Exception:
            cpu_pct = None
        return {
            "available": True,
            "mem_pct": round(used / total * 100, 1),
            "used_bytes": used,
            "total_bytes": total,
            "available_bytes": available,
            "cpu_pct": cpu_pct,
        }
    except Exception as exc:  # noqa: BLE001 — the HUD should simply hide the ring
        return {"available": False, "reason": str(exc)}


def _collect_server_stats() -> dict:
    """Collect CPU, memory and top processes (htop-style) for the Server view."""
    import os
    import socket
    import subprocess
    import sys
    import time

    import psutil

    vm = psutil.virtual_memory()
    total = int(vm.total)
    available = int(vm.available)
    used = max(0, total - available)
    cpu_pct = psutil.cpu_percent(interval=0.15)
    try:
        load_avg = [round(v, 2) for v in os.getloadavg()]
    except OSError:
        load_avg = []
    swap = psutil.swap_memory()

    processes: list[dict] = []
    ncpu = psutil.cpu_count(logical=True) or 1
    try:
        out = subprocess.run(
            ["ps", "-Ao", "pid=,user=,%cpu=,%mem=,rss=,comm="],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        ).stdout
        for line in out.splitlines():
            parts = line.strip().split(None, 5)
            if len(parts) < 6:
                continue
            try:
                pid = int(parts[0])
                cpu = float(parts[2]) / ncpu
                mem = float(parts[3])
                rss = int(parts[4]) * 1024
            except ValueError:
                continue
            command = parts[5].strip()
            processes.append(
                {
                    "pid": pid,
                    "user": parts[1],
                    "cpu_pct": round(cpu, 1),
                    "mem_pct": round(mem, 1),
                    "rss_bytes": rss,
                    "name": os.path.basename(command) or command,
                    "command": command,
                }
            )
    except Exception:
        processes = []
    if not processes:
        for proc in psutil.process_iter(
            ["pid", "username", "cpu_percent", "memory_percent", "memory_info", "name"]
        ):
            try:
                info = proc.info
                mem_info = info.get("memory_info")
                rss = int(getattr(mem_info, "rss", 0) or 0)
                processes.append(
                    {
                        "pid": info["pid"],
                        "user": info.get("username") or "",
                        "cpu_pct": round(float(info.get("cpu_percent") or 0) / ncpu, 1),
                        "mem_pct": round(float(info.get("memory_percent") or 0), 1),
                        "rss_bytes": rss,
                        "name": info.get("name") or "",
                        "command": info.get("name") or "",
                    }
                )
            except Exception:
                continue
    processes.sort(key=lambda p: (p["cpu_pct"], p["rss_bytes"]), reverse=True)

    return {
        "available": True,
        "hostname": socket.gethostname(),
        "platform": sys.platform,
        "cpu_pct": round(cpu_pct, 1),
        "cpu_count": psutil.cpu_count(logical=True) or 0,
        "load_avg": load_avg,
        "mem_total_bytes": total,
        "mem_used_bytes": used,
        "mem_available_bytes": available,
        "mem_pct": round(used / total * 100, 1) if total > 0 else 0.0,
        "swap_total_bytes": int(swap.total),
        "swap_used_bytes": int(swap.used),
        "swap_pct": round(swap.percent, 1),
        "uptime_seconds": max(0, int(time.time() - psutil.boot_time())),
        "processes": processes[:30],
    }


@router.get("/v1/server/stats")
async def server_stats():
    """Return live CPU, memory and the busiest processes of the server."""
    try:
        import asyncio

        return await asyncio.to_thread(_collect_server_stats)
    except Exception as exc:  # noqa: BLE001 — the Server view shows the reason
        return {"available": False, "reason": str(exc)}


def _collect_process_detail(pid: int) -> dict:
    """Return detailed information about one process."""
    import os
    import time

    import psutil

    if pid <= 0:
        raise ValueError("Invalid PID")
    try:
        proc = psutil.Process(pid)
        with proc.oneshot():
            name = proc.name()
            exe = proc.exe()
            cmdline_list = proc.cmdline()
            status = proc.status()
            username = proc.username()
            ppid = proc.ppid()
            create_time = proc.create_time()
            nice = proc.nice()
            threads = proc.num_threads()
            cpu_pct = proc.cpu_percent(interval=0.1) / (psutil.cpu_count(logical=True) or 1)
            mem_pct = round(proc.memory_percent(), 1)
            mem_info = proc.memory_info()
            rss = int(getattr(mem_info, "rss", 0) or 0)
            vms = int(getattr(mem_info, "vms", 0) or 0)
            cwd = proc.cwd()
            try:
                open_files = len(proc.open_files())
            except (psutil.AccessDenied, OSError):
                open_files = None
    except psutil.NoSuchProcess as exc:
        raise FileNotFoundError(f"Process {pid} no longer exists") from exc
    except psutil.AccessDenied as exc:
        raise PermissionError(f"Access denied for process {pid}") from exc
    try:
        parent_name = psutil.Process(ppid).name() if ppid > 0 else ""
    except Exception:
        parent_name = ""
    command = " ".join(cmdline_list) if cmdline_list else name
    return {
        "pid": pid,
        "ppid": ppid,
        "parent_name": parent_name,
        "name": name,
        "user": username,
        "status": status,
        "command": command,
        "cmdline": cmdline_list,
        "exe": exe,
        "cwd": cwd,
        "cpu_pct": round(float(cpu_pct or 0), 1),
        "mem_pct": mem_pct,
        "rss_bytes": rss,
        "vms_bytes": vms,
        "threads": threads,
        "nice": nice,
        "open_files": open_files,
        "create_time": create_time,
        "uptime_seconds": max(0, int(time.time() - create_time)),
        "own_server": pid == os.getpid(),
    }


@router.get("/v1/server/process/{pid}")
async def server_process_detail(pid: int):
    """Return detailed information about one process on the server."""
    try:
        return await asyncio.to_thread(_collect_process_detail, pid)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/v1/server/process/{pid}/kill")
async def server_process_kill(pid: int):
    """Hard-kill (SIGKILL) one process on the server."""
    import os
    import signal

    import psutil

    if pid <= 1:
        raise HTTPException(status_code=400, detail="Refusing to kill PID 0 or 1")
    if pid == os.getpid():
        raise HTTPException(status_code=400, detail="Refusing to kill the Jarvis server itself")
    try:
        proc = psutil.Process(pid)
        proc.kill()
        try:
            proc.wait(timeout=2)
        except psutil.TimeoutExpired:
            pass
    except psutil.NoSuchProcess as exc:
        raise HTTPException(status_code=404, detail=f"Process {pid} no longer exists") from exc
    except psutil.AccessDenied as exc:
        raise HTTPException(status_code=403, detail=f"Access denied for process {pid}") from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"status": "ok", "pid": pid, "signal": signal.SIGKILL.value}


@router.get("/v1/info")
async def server_info(request: Request):
    """Return server configuration: model, agent, engine."""
    agent = getattr(request.app.state, "agent", None)
    agent_id = getattr(agent, "agent_id", None) if agent else None
    # Fall back to configured agent name if agent didn't instantiate
    if agent_id is None:
        agent_id = getattr(request.app.state, "agent_name", None)
    from myjarvis.core import runtime_model

    return {
        "model": runtime_model.active_model(
            getattr(request.app.state, "model", "")
        ),
        "agent": agent_id,
        "engine": getattr(request.app.state, "engine_name", ""),
    }


@router.get("/health")
async def health(request: Request):
    """Health check endpoint."""
    engine = request.app.state.engine
    healthy = engine.health()
    if not healthy:
        raise HTTPException(status_code=503, detail="Engine unhealthy")
    return {"status": "ok"}


# ---------------------------------------------------------------------------
# Channel endpoints
# ---------------------------------------------------------------------------


@router.get("/v1/channels")
async def list_channels(request: Request):
    """List available messaging channels."""
    bridge = getattr(request.app.state, "channel_bridge", None)
    if bridge is None:
        return {"channels": [], "message": "Channel bridge not configured"}
    channels = bridge.list_channels()
    return {"channels": channels, "status": bridge.status().value}


@router.post("/v1/channels/send")
async def channel_send(request: Request):
    """Send a message to a channel."""
    bridge = getattr(request.app.state, "channel_bridge", None)
    if bridge is None:
        raise HTTPException(status_code=503, detail="Channel bridge not configured")

    body = await request.json()
    channel_name = body.get("channel", "")
    content = body.get("content", "")
    conversation_id = body.get("conversation_id", "")

    if not channel_name or not content:
        raise HTTPException(
            status_code=400,
            detail="'channel' and 'content' are required",
        )

    ok = bridge.send(channel_name, content, conversation_id=conversation_id)
    if not ok:
        raise HTTPException(status_code=502, detail="Failed to send message")
    return {"status": "sent", "channel": channel_name}


@router.get("/v1/channels/status")
async def channel_status(request: Request):
    """Return channel bridge connection status."""
    bridge = getattr(request.app.state, "channel_bridge", None)
    if bridge is None:
        return {"status": "not_configured"}
    return {"status": bridge.status().value}


# ---------------------------------------------------------------------------
# Security scan endpoint
# ---------------------------------------------------------------------------


@router.get("/v1/security/scan")
async def security_scan():
    """Run a read-only security environment audit and return findings."""
    from myjarvis.cli.scan_cmd import PrivacyScanner

    scanner = PrivacyScanner()
    results = await asyncio.to_thread(scanner.run_all)
    return {
        "has_warnings": any(r.status == "warn" for r in results),
        "has_failures": any(r.status == "fail" for r in results),
        "findings": [
            {
                "name": r.name,
                "status": r.status,
                "message": r.message,
                "platform": r.platform,
            }
            for r in results
        ],
    }


__all__ = ["router"]

@router.post("/v1/ollama/generate")
async def ollama_generate(request: Request) -> dict:
    """Proxy Ollama's /api/generate so the browser avoids CORS."""
    import httpx
    import os

    host = os.environ.get("OLLAMA_HOST", "http://localhost:11434").rstrip("/")
    body = await request.json()
    try:
        async with httpx.AsyncClient(timeout=120) as client:
            resp = await client.post(f"{host}/api/generate", json=body)
            resp.raise_for_status()
            return resp.json()
    except Exception:
        return {}




@router.get("/v1/ollama/tags")
async def ollama_tags() -> dict:
    """Proxy Ollama's /api/tags so the browser avoids CORS."""
    import httpx
    import os

    host = os.environ.get("OLLAMA_HOST", "http://localhost:11434").rstrip("/")
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get(f"{host}/api/tags")
            resp.raise_for_status()
            return resp.json()
    except Exception:
        return {"models": []}
