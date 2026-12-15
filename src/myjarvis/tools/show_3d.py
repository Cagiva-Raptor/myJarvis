"""3D tools — build and change the simple scene in the chat viewer.

The frontend renders any fenced ``scene3d`` code block as an interactive
three.js view (hand control via the webcam, or mouse drag and wheel). A
``scene3d-patch`` block changes the scene that is already on screen.
"""

from __future__ import annotations

import json
import re
from typing import Any

from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec

_SHAPES = ("box", "cylinder", "sphere")
_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")
_MAX_PARTS = 200


def _vec(value: Any, n: int, default: float) -> list[float]:
    if value is None:
        return [default] * n
    if not isinstance(value, (list, tuple)) or len(value) != n:
        raise ValueError(f"expected a list of {n} numbers, got {value!r}")
    return [float(v) for v in value]


def _validate_part(raw: dict[str, Any], index: int) -> dict[str, Any]:
    kind = raw.get("type")
    if kind not in _SHAPES:
        raise ValueError(f"part {index}: type must be one of {_SHAPES}")
    color = raw.get("color", "#8b5a2b")
    if not isinstance(color, str) or not _COLOR.match(color):
        raise ValueError(f"part {index}: color must be like #aabbcc")
    part: dict[str, Any] = {
        "type": kind,
        "position": _vec(raw.get("position"), 3, 0.0),
        "color": color,
    }
    if kind == "box":
        part["size"] = _vec(raw.get("size"), 3, 1.0)
    elif kind == "cylinder":
        part["radius"] = float(raw.get("radius", 0.5))
        part["height"] = float(raw.get("height", 1.0))
    else:
        part["radius"] = float(raw.get("radius", 0.5))
    return part


def validate_scene(scene: dict[str, Any]) -> dict[str, Any]:
    parts_in = scene.get("parts")
    if not isinstance(parts_in, list) or not parts_in:
        raise ValueError("'parts' must be a non-empty list")
    if len(parts_in) > _MAX_PARTS:
        raise ValueError(f"at most {_MAX_PARTS} parts")
    parts: list[dict[str, Any]] = []
    for i, raw in enumerate(parts_in):
        if not isinstance(raw, dict):
            raise ValueError(f"part {i} must be an object")
        parts.append(_validate_part(raw, i))
    return {
        "title": str(scene.get("title", ""))[:120],
        "parts": parts,
    }


def _fenced(language: str, data: dict[str, Any]) -> str:
    return "```" + language + "\n" + json.dumps(data, ensure_ascii=False, indent=2) + "\n```"


def _validate_update(index: int, raw: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError(f"operation {index}: 'part' must be an object")
    part: dict[str, Any] = {}
    if "type" in raw:
        if raw["type"] not in _SHAPES:
            raise ValueError(f"operation {index}: type must be one of {_SHAPES}")
        part["type"] = raw["type"]
    if "position" in raw:
        part["position"] = _vec(raw["position"], 3, 0.0)
    if "size" in raw:
        part["size"] = _vec(raw["size"], 3, 1.0)
    if "radius" in raw:
        part["radius"] = float(raw["radius"])
    if "height" in raw:
        part["height"] = float(raw["height"])
    if "color" in raw:
        color = raw["color"]
        if not isinstance(color, str) or not _COLOR.match(color):
            raise ValueError(f"operation {index}: color must be like #aabbcc")
        part["color"] = color
    if not part:
        raise ValueError(f"operation {index}: update needs at least one field")
    return part


def validate_patch(patch: dict[str, Any]) -> dict[str, Any]:
    ops_in = patch.get("operations")
    if not isinstance(ops_in, list) or not ops_in:
        raise ValueError("'operations' must be a non-empty list")
    ops: list[dict[str, Any]] = []
    for i, raw in enumerate(ops_in):
        if not isinstance(raw, dict):
            raise ValueError(f"operation {i} must be an object")
        op = raw.get("op")
        if op == "add":
            part = raw.get("part")
            if not isinstance(part, dict):
                raise ValueError(f"operation {i}: add needs a 'part' object")
            ops.append({"op": "add", "part": _validate_part(part, i)})
        elif op == "update":
            index = raw.get("index")
            if not isinstance(index, int) or index < 0:
                raise ValueError(f"operation {i}: update needs a zero-based 'index'")
            ops.append(
                {
                    "op": "update",
                    "index": index,
                    "part": _validate_update(i, raw.get("part", {})),
                }
            )
        elif op == "remove":
            index = raw.get("index")
            if not isinstance(index, int) or index < 0:
                raise ValueError(f"operation {i}: remove needs a zero-based 'index'")
            ops.append({"op": "remove", "index": index})
        elif op == "clear":
            ops.append({"op": "clear"})
        elif op == "title":
            title = raw.get("title")
            if not isinstance(title, str) or not title.strip():
                raise ValueError(f"operation {i}: title needs text")
            ops.append({"op": "title", "title": title[:120]})
        else:
            raise ValueError(
                f"operation {i}: op must be add, update, remove, clear or title"
            )
    result: dict[str, Any] = {"operations": ops}
    if isinstance(patch.get("title"), str):
        result["title"] = patch["title"][:120]
    return result


@ToolRegistry.register("show_3d")
class Show3DTool(BaseTool):
    """Turn a simple 3D scene description into an interactive chat viewer."""

    tool_id = "show_3d"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="show_3d",
            description=(
                "Create or replace the 3D model on screen. Use it when the user asks "
                "for a new model. Build the model from primitives: box (size [x,y,z]), "
                "cylinder (radius, height) and sphere (radius), each with position "
                "[x,y,z] = center and color '#rrggbb'. Units are meters; y is up. "
                "To change a model that is already on screen, use edit_3d instead. "
                "Put the returned scene in a ```scene3d code block in your reply."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "Short title."},
                    "parts": {
                        "type": "array",
                        "description": "The primitives that make up the model.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "type": {"type": "string", "enum": list(_SHAPES)},
                                "position": {"type": "array", "items": {"type": "number"}},
                                "size": {"type": "array", "items": {"type": "number"}},
                                "radius": {"type": "number"},
                                "height": {"type": "number"},
                                "color": {"type": "string"},
                            },
                            "required": ["type"],
                        },
                    },
                },
                "required": ["parts"],
            },
        )

    def execute(self, **params: Any) -> ToolResult:
        try:
            scene = validate_scene(params)
        except (ValueError, TypeError) as exc:
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content=f"Invalid scene: {exc}",
            )
        return ToolResult(
            tool_name=self.spec.name,
            success=True,
            content=_fenced("scene3d", scene),
        )


@ToolRegistry.register("edit_3d")
class Edit3DTool(BaseTool):
    """Change the 3D model that is already in the viewer."""

    tool_id = "edit_3d"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="edit_3d",
            description=(
                "Change the 3D model on screen without rebuilding it. Use this when "
                "the user asks to add, remove, move, resize or recolor a part, or to "
                "rename the model. Operations run in order on the current model. "
                "Part indexes are zero-based and follow the order of the scene. "
                "Use show_3d only to create a new model from scratch."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "New short title."},
                    "operations": {
                        "type": "array",
                        "description": "Changes to apply in order.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "op": {
                                    "type": "string",
                                    "enum": ["add", "update", "remove", "clear", "title"],
                                },
                                "index": {
                                    "type": "integer",
                                    "description": "Zero-based part index for update and remove.",
                                },
                                "part": {
                                    "type": "object",
                                    "description": (
                                        "For add: a full primitive. For update: only the "
                                        "fields to change."
                                    ),
                                    "properties": {
                                        "type": {"type": "string", "enum": list(_SHAPES)},
                                        "position": {
                                            "type": "array",
                                            "items": {"type": "number"},
                                        },
                                        "size": {"type": "array", "items": {"type": "number"}},
                                        "radius": {"type": "number"},
                                        "height": {"type": "number"},
                                        "color": {"type": "string"},
                                    },
                                },
                                "title": {"type": "string"},
                            },
                            "required": ["op"],
                        },
                    },
                },
                "required": ["operations"],
            },
        )

    def execute(self, **params: Any) -> ToolResult:
        try:
            patch = validate_patch(params)
        except (ValueError, TypeError) as exc:
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content=f"Invalid 3D change: {exc}",
            )
        return ToolResult(
            tool_name=self.spec.name,
            success=True,
            content=_fenced("scene3d-patch", patch),
        )


@ToolRegistry.register("hide_3d")
class Hide3DTool(BaseTool):
    """Close the 3D model overlay in the Jarvis screen."""

    tool_id = "hide_3d"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="hide_3d",
            description=(
                "Remove the 3D model from the screen. Use when the user asks to hide, "
                "close or remove the 3D model."
            ),
            parameters={"type": "object", "properties": {}},
        )

    def execute(self, **params: Any) -> ToolResult:
        return ToolResult(
            tool_name=self.spec.name,
            success=True,
            content="3D-model verwijderd van het scherm.",
        )
