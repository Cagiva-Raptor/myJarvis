"""Local judge for desktop actions.

Decides per action whether it may run without asking. The judge never executes
anything. Order of checks:

1. Hard rules: typing, key presses, opening apps or links always go to the user.
2. Auto-allow list (configurable, default: move and scroll): run directly.
3. Otherwise a local model (OpenAI-compatible endpoint, default Ollama) returns
   a verdict. Only an explicit "allow" with confidence "high" runs; anything
   else, including errors or a missing model, goes to the user.

Config lives in ~/.myjarvis/desktop/judge.json and can be changed through
GET/POST /v1/desktop/judge.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

import httpx

logger = logging.getLogger(__name__)

CONFIG_PATH = Path.home() / ".myjarvis" / "desktop" / "judge.json"

DEFAULTS: dict[str, Any] = {
    "name": "Guardian",
    "enabled": True,
    "base_url": "http://127.0.0.1:11434/v1",
    "model": "qwen3-vl:8b",
    "auto_allow": ["move", "scroll"],
    "timeout_seconds": 20,
    # Guardian-first chat routing: simple local prompts/tool actions run on the
    # local Guardian model instead of spending cloud tokens. Complex, creative,
    # code or vision requests still go to the selected cloud model.
    "chat_routing": True,
    "chat_max_complexity": 0.4,
}

# Never auto-run, whatever the config says.
HARD_ASK = {"type", "key", "open"}


def load_config() -> dict[str, Any]:
    cfg = dict(DEFAULTS)
    try:
        if CONFIG_PATH.exists():
            cfg.update(json.loads(CONFIG_PATH.read_text()))
    except (OSError, ValueError):
        logger.warning("judge.json unreadable; using defaults", exc_info=True)
    return cfg


def save_config(update: dict[str, Any]) -> dict[str, Any]:
    cfg = load_config()
    allowed = {k: v for k, v in update.items() if k in DEFAULTS}
    cfg.update(allowed)
    cfg["auto_allow"] = [a for a in cfg["auto_allow"] if a not in HARD_ASK]
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps(cfg, indent=2) + "\n")
    return cfg


def _ask_model(cfg: dict[str, Any], action: str, params: dict[str, Any]) -> str:
    prompt = (
        f"You are {cfg['name']}, the local guardian that approves desktop actions for a Mac assistant. Reply with JSON only: "
        '{"verdict": "allow" or "ask", "confidence": "high" or "low", "reason": "..."}. '
        "Say allow only for harmless, reversible, clearly requested actions. "
        f"Action: {action}. Parameters: {json.dumps(params, ensure_ascii=False)}"
    )
    resp = httpx.post(
        f"{cfg['base_url'].rstrip('/')}/chat/completions",
        json={
            "model": cfg["model"],
            "messages": [{"role": "user", "content": prompt}],
            "temperature": 0,
        },
        timeout=float(cfg["timeout_seconds"]),
    )
    resp.raise_for_status()
    return str(resp.json()["choices"][0]["message"]["content"])


def decide(action: str, params: dict[str, Any]) -> tuple[str, str]:
    """Return ("allow" | "ask", reason)."""
    cfg = load_config()
    if action in HARD_ASK:
        return "ask", "this action type always needs your approval"
    if action in cfg["auto_allow"]:
        return "allow", "on the auto-allow list"
    if not cfg["enabled"]:
        return "ask", "judge disabled"
    try:
        raw = _ask_model(cfg, action, params)
        start, end = raw.find("{"), raw.rfind("}")
        verdict = json.loads(raw[start : end + 1])
    except Exception as exc:  # noqa: BLE001 - any failure means: ask the user
        logger.info("judge unavailable: %s", exc)
        return "ask", "judge unavailable"
    if verdict.get("verdict") == "allow" and verdict.get("confidence") == "high":
        return "allow", str(verdict.get("reason", "judge approved"))
    return "ask", str(verdict.get("reason", "judge was not sure"))


__all__ = ["decide", "load_config", "save_config", "CONFIG_PATH"]
