"""ModelManage tools — inspect the active language model and change it.

``model_info`` reports which model, engine and agent the running server uses
plus the available models. ``model_set`` changes the model in config.toml and
in the running server. Setting a model requires the user's approval.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any

from myjarvis.core import runtime_model
from myjarvis.core.paths import get_config_path
from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec


def _load_config_doc() -> Any:
    import tomlkit

    path = get_config_path()
    if not path.exists():
        return tomlkit.document(), path
    return tomlkit.parse(path.read_text()), path


def _server_base(doc: Any) -> str:
    server = doc.get("server", {}) if hasattr(doc, "get") else {}
    if not hasattr(server, "get"):
        server = {}
    host = str(server.get("host", "127.0.0.1") or "127.0.0.1")
    port = int(server.get("port", 8000) or 8000)
    if host in ("0.0.0.0", "::"):
        host = "127.0.0.1"
    return f"http://{host}:{port}"


def _get_json(url: str, timeout: float = 3.0) -> Any:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, ValueError):
        return None


def _configured_model(doc: Any) -> str:
    server = doc.get("server", {})
    intelligence = doc.get("intelligence", {})
    for section in (server, intelligence):
        if hasattr(section, "get"):
            value = section.get("model") or section.get("default_model")
            if value:
                return str(value)
    return ""


def _live_info(doc: Any) -> dict[str, Any] | None:
    data = _get_json(_server_base(doc) + "/v1/info")
    if not isinstance(data, dict):
        return None
    return {
        "model": str(data.get("model") or ""),
        "engine": str(data.get("engine") or ""),
        "agent": str(data.get("agent") or ""),
    }


def _available_models(doc: Any, limit: int = 100) -> list[str]:
    data = _get_json(_server_base(doc) + "/v1/models")
    if not isinstance(data, dict):
        return []
    items = data.get("data") or []
    models = []
    for item in items:
        if isinstance(item, dict) and item.get("id"):
            models.append(str(item["id"]))
    return models[:limit]


@ToolRegistry.register("model_info")
class ModelInfoTool(BaseTool):
    """Report the active model, engine and available models."""

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="model_info",
            description=(
                "Report which language model, engine and agent the server is "
                "currently using, plus the list of available models. Use this "
                "to answer questions about the active model."
            ),
            parameters={"type": "object", "properties": {}, "required": []},
            category="system",
        )

    def execute(self, **params: Any) -> ToolResult:
        doc, _ = _load_config_doc()
        live = _live_info(doc)
        configured = _configured_model(doc)
        info: dict[str, Any] = {
            "active_model": (
                runtime_model.active_model(live["model"] if live else configured)
                or configured
                or "(unknown)"
            ),
            "configured_model": configured or "(not set)",
            "server_reachable": live is not None,
        }
        if live:
            info["engine"] = live["engine"] or "(unknown)"
            info["agent"] = live["agent"] or "(unknown)"
        override = runtime_model.get_override()
        if override:
            info["runtime_override"] = f"{override[0]} -> {override[1]}"
        available = _available_models(doc)
        if available:
            info["available_models"] = available
        return ToolResult(
            tool_name=self.spec.name,
            success=True,
            content=json.dumps(info, ensure_ascii=False),
        )


@ToolRegistry.register("model_set")
class ModelSetTool(BaseTool):
    """Change the active language model. Requires user approval."""

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="model_set",
            description=(
                "Change the language model used by myJarvis. Saves the choice "
                "to config.toml and applies it to the running server for new "
                "chat requests. Requires the user's approval."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "model": {
                        "type": "string",
                        "description": (
                            "The model id to switch to. Use model_info to see "
                            "the available models."
                        ),
                    },
                },
                "required": ["model"],
            },
            category="system",
            requires_confirmation=True,
            timeout_seconds=15.0,
        )

    def execute(self, **params: Any) -> ToolResult:
        model = str(params.get("model") or "").strip()
        if not model:
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content="No model given.",
            )

        doc, path = _load_config_doc()
        live = _live_info(doc)
        configured = _configured_model(doc)
        old = (
            runtime_model.active_model(live["model"] if live else configured)
            or configured
        )

        available = _available_models(doc)
        if available and model not in available:
            preview = ", ".join(available[:30])
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content=(
                    f"Model '{model}' is not in the list of available models. "
                    f"Available: {preview}"
                ),
            )

        if model == old:
            return ToolResult(
                tool_name=self.spec.name,
                success=True,
                content=f"Model '{model}' is already active.",
            )

        try:
            import tomlkit

            if "intelligence" not in doc:
                doc["intelligence"] = tomlkit.table()
            doc["intelligence"]["default_model"] = model
            if "server" not in doc:
                doc["server"] = tomlkit.table()
            doc["server"]["model"] = model
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(tomlkit.dumps(doc))
        except Exception as exc:  # noqa: BLE001 - report to the model
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content=f"Could not save the model to {path}: {exc}",
            )

        if old:
            runtime_model.set_override(old, model)
        return ToolResult(
            tool_name=self.spec.name,
            success=True,
            content=(
                f"Model changed from '{old or '(unknown)'}' to '{model}'. "
                f"Saved to {path} and applied to the running server for new "
                "chat requests."
            ),
        )
