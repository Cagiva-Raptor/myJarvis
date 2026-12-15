"""Tool: mark a data-source alert as seen.

The Data Sources view shows a red card while a source reports an error (for
example ``Node pve2 is offline``). When the user says they already looked at
that warning, this tool records it so the card turns orange instead of red.
"""

from __future__ import annotations

from typing import Any, List

from myjarvis.core.registry import ConnectorRegistry, ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec


@ToolRegistry.register("connector_acknowledge_alert")
class ConnectorAcknowledgeAlertTool(BaseTool):
    """Mark the current alert of a data source as seen."""

    tool_id = "connector_acknowledge_alert"
    is_local = True

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="connector_acknowledge_alert",
            description=(
                "Mark a data-source alert as seen. Use this when the user says "
                "they already looked at a warning, for example 'mark that "
                "Proxmox flag as seen' or 'I know pve2 is offline'. The Data "
                "Sources view then shows the card orange (warning) instead of "
                "red (error). Call it only for alerts that already exist."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "connector_id": {
                        "type": "string",
                        "description": (
                            "Connector that holds the alert, for example "
                            "'proxmox' or 'imap_3'. Leave empty to mark every "
                            "open alert as seen."
                        ),
                        "default": "",
                    },
                    "error": {
                        "type": "string",
                        "description": (
                            "Exact alert text to mark as seen, for example "
                            "'Node pve2 is offline'. Leave empty to use the "
                            "connector's current alert."
                        ),
                        "default": "",
                    },
                },
                "required": [],
            },
            category="system",
            timeout_seconds=30.0,
        )

    def execute(self, **params: Any) -> ToolResult:
        # Lazy imports: the connectors package imports the tools package.
        import myjarvis.connectors  # noqa: F401
        from myjarvis.connectors.alert_acks import acknowledge

        connector_id = str(params.get("connector_id") or "").strip()
        wanted_error = str(params.get("error") or "").strip()

        candidates: List[str]
        if connector_id:
            candidates = [connector_id]
        else:
            candidates = [key for key in ConnectorRegistry.keys() if key]

        marked: List[str] = []
        for cid in candidates:
            if not ConnectorRegistry.contains(cid):
                continue
            text = wanted_error
            if not text:
                try:
                    instance = ConnectorRegistry.create(cid)
                    text = str(instance.sync_status().error or "").strip()
                except Exception:  # noqa: BLE001
                    continue
            if text and acknowledge(cid, text):
                marked.append(f"{cid}: {text}")

        if not marked:
            return ToolResult(
                tool_name=self.tool_id,
                content="Geen open alert gevonden om als gezien te markeren.",
                success=False,
            )
        return ToolResult(
            tool_name=self.tool_id,
            content=(
                "Als gezien gemarkeerd (oranje in Data Sources): "
                + "; ".join(marked)
            ),
            metadata={"connectors": [m.split(":")[0] for m in marked]},
        )
