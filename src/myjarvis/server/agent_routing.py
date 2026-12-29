"""Local-first chat routing between the cloud model and local Guardian.

When the user selects a cloud model, simple questions and routine tool actions
(mail, agenda, status, lights, ...) are handled by the local Guardian model from
``~/.myjarvis/desktop/judge.json`` so they cost no cloud tokens. Complex,
creative, code, multi-step or vision requests stay on the selected cloud model.

The decision is deliberately transparent: every stream starts with an
``agent_info`` SSE event that tells the UI which agent/model is working, and the
final telemetry carries the actual engine and model.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from typing import Any, Optional

logger = logging.getLogger("myjarvis.server")

LOCAL_ENGINE_KEYS = {
    "ollama",
    "openjarvis",
    "local",
    "mlx",
    "vllm",
    "llamacpp",
    "llama.cpp",
    "apple_fm",
    "gemma_cpp",
}
CLOUD_ENGINE_KEYS = {
    "cloud",
    "uzu",
    "copilot",
    "litellm",
    "openai",
    "anthropic",
    "google",
    "openrouter",
    "minimax",
    "atlascloud",
}

# Prompts that need the stronger cloud model. Matches Dutch and English.
_COMPLEX_RE = re.compile(
    r"(```|`[^`]+`)"
    r"|\b(?:python|javascript|typescript|rust|golang|java|c\+\+|php|sql|html|css|bash|powershell"
    r"|script|code|coderen|programmeren|programmeer|debug|debuggen|traceback|stacktrace"
    r"|compile|compileren|foutcode|foutmelding|refactor)\b"
    r"|\b(?:leg uit|uitleggen|waarom|analyseer|analyseren|analyse|vergelijk|vergelijken"
    r"|bewijs|bewijzen|bereken|wiskunde|vergelijking|integraal|afgeleide|kansberekening)\b"
    r"|\b(?:explain|analy[sz]e|compare|why|proof|equation|derivative|integral"
    r"|theorem|probability|reasoning)\b"
    r"|\b(?:schrijf|schrijven|ontwerp|ontwerpen|bedenk|creëer|creëren|genereer|genereer"
    r"|maak een plan|bedrijfsplan|strategie|roadmap|architectuur|presentatie|rapport"
    r"|essay|artikel|verhaal|gedicht)\b"
    r"|\b(?:translate|vertaal|vertalen)\b"
    r"|\b(?:write|create|design|draft|compose|generate)\b"
    r"|\b(?:step[- ]by[- ]step|multi[- ]step)\b",
    re.IGNORECASE,
)

_LOCAL_INTENT_RE = re.compile(
    r"\b(?:mail|mails|email|e-?mails?|inbox|gmail|agenda|calendar|afspraak|afspraken"
    r"|proxmox|home[- ]?assistant|verlichting|licht|lamp|lampen|thermostaat|temperatuur"
    r"|screenshot|scherm|browser|open|sluit|start|stop|status|herinner|herinnering"
    r"|weer|weather|tijd|datum|bestand|file|map|folder|notitie|note|memory|geheugen"
    r"|zoek|search|check|controleer|overzicht|briefing|samenvatting|lijst|lijstje"
    r"|unread|ongelezen|archief|archive|verwijder|delete|markeer|lees|read)\b",
    re.IGNORECASE,
)


# Tasks that must never leave this Mac: passwords and disk/file access. These
# are always handled by the local model (Guardian) when one is configured.
_SENSITIVE_LOCAL_RE = re.compile(
    r"\b(?:password|wachtwoord|passwd|passphrase|passcode|disk|schijf"
    r"|filesystem|bestandssysteem|file[ -]?system|disk[ -]?access"
    r"|schijftoegang|bestandstoegang|lokale[ -]?bestanden?)\b",
    re.IGNORECASE,
)


def is_local_only_task(text: str) -> bool:
    """Whether *text* needs passwords or disk access and must stay local."""
    return bool(_SENSITIVE_LOCAL_RE.search(text or ""))


@dataclass
class RouteDecision:
    """Result of the local-vs-cloud routing decision for one chat request."""

    model: str
    agent: str  # "cloud" | "guardian"
    engine: str  # engine key, e.g. "ollama", "uzu", "cloud"
    reason: str
    routed: bool = False
    selected_model: str = ""


def classify_agent(engine_key: Optional[str], model: Optional[str], *, direct_cloud: bool = False) -> str:
    """Return ``"guardian"`` for local engines/models, ``"cloud"`` otherwise."""
    if direct_cloud:
        return "cloud"
    key = (engine_key or "").strip().lower()
    if key in LOCAL_ENGINE_KEYS:
        return "guardian"
    if key in CLOUD_ENGINE_KEYS:
        return "cloud"
    return "cloud"


def agent_label(agent: str) -> str:
    return "Guardian agent" if agent == "guardian" else "Cloud agent"


def _engine_key_for_model(engine: Any, model: str) -> Optional[str]:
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
    from myjarvis.engine.multi import MultiEngine
    from myjarvis.security.guardrails import GuardrailsEngine
    from myjarvis.telemetry.instrumented_engine import InstrumentedEngine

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
    if multi is not None:
        non_cloud = [k for k, _ in multi._engines if k != "cloud"]
        if non_cloud:
            return False
    from myjarvis.server.cloud_router import is_cloud_model

    key = _engine_key_for_model(engine, model)
    if key is not None and key != "cloud":
        return False
    return is_cloud_model(model)


def _last_user_message(request_body: Any) -> tuple[str, bool]:
    for m in reversed(getattr(request_body, "messages", []) or []):
        if getattr(m, "role", "") == "user":
            content = getattr(m, "content", "") or ""
            images = bool(getattr(m, "images", None))
            return str(content), images
    return "", False


def should_try_guardian(text: str, *, has_images: bool, complexity_score: float, cfg: dict[str, Any]) -> bool:
    """Heuristic: can Guardian handle this locally with decent quality?

    When a Guardian is configured we always try it first, even for complex
    tasks: the local model gets a short time budget and the request falls
    back to the cloud model if it cannot finish. Tasks that need passwords
    or disk access are always local-only.
    """
    stripped = (text or "").strip()
    if not stripped:
        return False
    if is_local_only_task(stripped):
        return True
    # Always probe the local model first; fallback handles the rest.
    return True


def decide_route(engine: Any, selected_model: str, request_body: Any, app_config: Any = None) -> RouteDecision:
    """Choose Guardian or cloud for this request.

    Returns the selected model untouched when routing is disabled, when the
    selected model is already local, when the client supplied its own tools, or
    when the prompt is too complex for the local model.
    """
    direct_cloud = _uses_direct_cloud_router(engine, selected_model)
    selected_key = _engine_key_for_model(engine, selected_model)
    selected_agent = classify_agent(selected_key, selected_model, direct_cloud=direct_cloud)
    selected_engine = selected_key or ("cloud" if direct_cloud else "")
    default = RouteDecision(
        model=selected_model,
        agent=selected_agent,
        engine=selected_engine,
        reason="selected model",
        routed=False,
        selected_model=selected_model,
    )
    if selected_agent != "cloud":
        return default
    if getattr(request_body, "tools", None):
        return default

    try:
        from myjarvis.tools.desktop_judge import load_config

        cfg = load_config()
    except Exception:
        return default
    if not cfg.get("enabled", True) or not cfg.get("chat_routing", True):
        return default

    guardian_model = str(cfg.get("model", "") or "").strip()
    if not guardian_model or guardian_model == selected_model:
        return default

    text, has_images = _last_user_message(request_body)
    if not text.strip():
        return default
    local_only = is_local_only_task(text)
    try:
        from myjarvis.learning.routing.complexity import score_complexity

        complexity = score_complexity(text)
    except Exception:
        complexity = None
    score = complexity.score if complexity is not None else 0.0
    if local_only:
        # Password/disk tasks must never go to the cloud model.
        logger.info("Local-only task detected; forcing Guardian: %s", text[:80])
    if not should_try_guardian(text, has_images=has_images, complexity_score=score, cfg=cfg):
        return default

    guardian_key = _engine_key_for_model(engine, guardian_model)
    if not guardian_key or guardian_key.lower() not in LOCAL_ENGINE_KEYS:
        logger.debug(
            "Guardian model %r is not served by a local engine (key=%r); keeping %s",
            guardian_model,
            guardian_key,
            selected_model,
        )
        return default

    return RouteDecision(
        model=guardian_model,
        agent="guardian",
        engine=guardian_key,
        reason="Guardian first: eenvoudige opdracht lokaal afgehandeld",
        routed=True,
        selected_model=selected_model,
    )


def agent_info_payload(decision: RouteDecision) -> dict[str, Any]:
    return {
        "agent": decision.agent,
        "label": agent_label(decision.agent),
        "model": decision.model,
        "engine": decision.engine or decision.agent,
        "reason": decision.reason,
        "selected_model": decision.selected_model or decision.model,
        "routed": decision.routed,
    }
