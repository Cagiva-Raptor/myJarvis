"""Tool that lets Jarvis propose creating a new capability for itself.

When Jarvis cannot fulfil a request with its existing tools it can call
``propose_tool_creation``.  That call does *not* create anything yet: it
queues a pending approval entry (action_type="create_tool", tier=high) so
the user can decide.  Only after the user approves does the server write
the new skill/tool.  Approval and denial both remove the entry from the
pending list.
"""

from __future__ import annotations

import json
from typing import Any, List, Optional

from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec
from myjarvis.tools.approval_store import ApprovalStore, TIER_HIGH


_STORE: Optional[ApprovalStore] = None


def _store() -> ApprovalStore:
    global _STORE
    if _STORE is None:
        _STORE = ApprovalStore()
    return _STORE


@ToolRegistry.register("propose_tool_creation")
class ProposeToolCreationTool(BaseTool):
    """Propose a new tool/skill for Jarvis to create, pending user approval."""

    tool_id = "propose_tool_creation"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="propose_tool_creation",
            description=(
                "Propose a new capability for Jarvis to create for itself. "
                "Use this ONLY when none of the existing tools can fulfil the "
                "user's request. The proposal is queued as a pending agent "
                "approval; nothing is created until the user approves it. "
                "Prefer composing existing tools into a skill (cheapest). "
                "When a request needs data that no tool can reach, call this "
                "tool first instead of telling the user it is impossible."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "Short slug name for the new tool/skill (lowercase, hyphens).",
                    },
                    "description": {
                        "type": "string",
                        "description": "What the new tool does.",
                    },
                    "rationale": {
                        "type": "string",
                        "description": "Why existing tools cannot do this.",
                    },
                    "steps": {
                        "type": "array",
                        "description": (
                            "Pipeline steps composing existing tools. Each step: "
                            "{tool_name, arguments_template, output_key}."
                        ),
                        "items": {"type": "object"},
                    },
                },
                "required": ["name", "description"],
            },
            category="agent",
        )

    def execute(self, **params: Any) -> ToolResult:
        name = str(params.get("name", "")).strip()
        description = str(params.get("description", "")).strip()
        rationale = str(params.get("rationale", "")).strip()
        steps = params.get("steps") or []

        if not name:
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content="A name is required.",
            )

        # Normalise steps to a safe shape.
        normalised: List[dict] = []
        for step in steps:
            if not isinstance(step, dict):
                continue
            tool_name = str(step.get("tool_name", "")).strip()
            if not tool_name:
                continue
            normalised.append(
                {
                    "tool_name": tool_name,
                    "arguments_template": step.get("arguments_template", "{}"),
                    "output_key": step.get("output_key", ""),
                }
            )

        payload = {
            "name": name,
            "description": description,
            "rationale": rationale,
            "steps": normalised,
        }

        store = _store()
        action = store.queue_action(
            action_type="create_tool",
            description=(
                f"Create new tool '{name}': {description}"
                + (f" ({rationale})" if rationale else "")
            ),
            payload=payload,
            permission_key=f"create_tool:{name}",
            tier=TIER_HIGH,
        )

        return ToolResult(
            tool_name=self.spec.name,
            success=True,
            content=(
                f"Proposed new tool '{name}' queued for approval "
                f"(action_id={action.id}). Nothing is created until approved."
            ),
            metadata={"action_id": action.id, "status": action.status},
        )


def create_tool_from_payload(payload: dict) -> str:
    """Actually create the skill/tool from an approved payload.

    Returns the path of the written skill file.  Used by the approval
    routes and the proactive executor.
    """
    from pathlib import Path

    from myjarvis.core.paths import get_config_dir

    name = str(payload.get("name", "")).strip()
    description = str(payload.get("description", "")).strip()
    steps = payload.get("steps") or []

    if not name:
        raise ValueError("Missing tool name in payload")

    skills_dir = get_config_dir() / "skills"
    skills_dir.mkdir(parents=True, exist_ok=True)
    path = skills_dir / f"{name}.toml"

    lines = [
        "[skill]",
        f'name = "{name}"',
        'version = "0.1.0"',
        f'description = "{description.replace(chr(34), chr(92) + chr(34))}"',
        'author = "myjarvis (auto-created)"',
        'tags = ["auto-created"]',
        "",
    ]
    for step in steps:
        if not isinstance(step, dict):
            continue
        tool_name = str(step.get("tool_name", "")).strip()
        if not tool_name:
            continue
        lines.append("[[skill.steps]]")
        lines.append(f'tool_name = "{tool_name}"')
        template = step.get("arguments_template", "{}")
        lines.append(f"arguments_template = '{template}'")
        output_key = step.get("output_key", "")
        if output_key:
            lines.append(f'output_key = "{output_key}"')
        lines.append("")

    path.write_text("\n".join(lines), encoding="utf-8")
    return str(path)


__all__ = ["ProposeToolCreationTool", "create_tool_from_payload"]
