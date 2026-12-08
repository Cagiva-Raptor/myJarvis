"""Tools for managing Proxmox VMs and containers (start/stop/shutdown)."""

from __future__ import annotations

from typing import Any

from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec


def _spec(name: str) -> ToolSpec:
    from myjarvis.connectors.proxmox import tool_specs

    for spec in tool_specs():
        if spec.name == name:
            return spec
    raise RuntimeError(f"Missing Proxmox tool spec: {name}")


def _run_action(action: str, params: dict[str, Any]) -> ToolResult:
    """Resolve the guest, then perform *action* on it."""
    tool_name = f"proxmox_vm_{action}"
    # Keep connector imports lazy: the connectors package imports the tools
    # package for ToolSpec, so a module-level import could create a cycle.
    from myjarvis.connectors.proxmox import ProxmoxConnector

    try:
        vmid = int(params.get("vmid"))
    except (TypeError, ValueError):
        return ToolResult(
            tool_name=tool_name,
            content="A numeric 'vmid' is required.",
            success=False,
        )

    connector = ProxmoxConnector()
    if not connector.is_connected():
        return ToolResult(
            tool_name=tool_name,
            content="Proxmox is not connected. Configure it under Data Sources.",
            success=False,
        )

    try:
        guests = connector.list_vms()
    except Exception as exc:  # noqa: BLE001
        return ToolResult(
            tool_name=tool_name,
            content=f"Could not list Proxmox guests: {exc}",
            success=False,
        )

    guest = next(
        (g for g in guests if str(g.get("vmid")) == str(vmid)),
        None,
    )
    if guest is None:
        known = ", ".join(
            f"{g.get('vmid')} ({g.get('name') or g.get('type')})" for g in guests
        )
        return ToolResult(
            tool_name=tool_name,
            content=f"No Proxmox guest with vmid {vmid}. Known guests: {known or 'none'}.",
            success=False,
        )

    node = str(params.get("node") or guest.get("node") or "").strip()
    if not node:
        return ToolResult(
            tool_name=tool_name,
            content=f"Could not determine the Proxmox node for guest {vmid}.",
            success=False,
        )

    label = f"{guest.get('type', 'vm')} {vmid} ({guest.get('name') or 'unnamed'})"
    try:
        result = connector.vm_action(node, vmid, action)
    except Exception as exc:  # noqa: BLE001
        return ToolResult(
            tool_name=tool_name,
            content=f"Proxmox {action} failed for {label} on {node}: {exc}",
            success=False,
            metadata={"vmid": vmid, "node": node, "action": action},
        )

    upid = result.get("data") if isinstance(result, dict) else result
    content = f"Requested {action} for {label} on node {node}."
    if upid:
        content += f" Task: {upid}"
    return ToolResult(
        tool_name=tool_name,
        content=content,
        success=True,
        metadata={
            "vmid": vmid,
            "node": node,
            "action": action,
            "type": guest.get("type"),
            "name": guest.get("name"),
            "upid": upid,
        },
    )


@ToolRegistry.register("proxmox_list_guests")
class ProxmoxListGuestsTool(BaseTool):
    """List Proxmox VMs and containers with node, status and type."""

    tool_id = "proxmox_list_guests"

    @property
    def spec(self) -> ToolSpec:
        return _spec(self.tool_id)

    def execute(self, **params: Any) -> ToolResult:
        from myjarvis.connectors.proxmox import ProxmoxConnector

        connector = ProxmoxConnector()
        if not connector.is_connected():
            return ToolResult(
                tool_name=self.tool_id,
                content="Proxmox is not connected. Configure it under Data Sources.",
                success=False,
            )
        try:
            guests = connector.list_vms()
        except Exception as exc:  # noqa: BLE001
            return ToolResult(
                tool_name=self.tool_id,
                content=f"Could not list Proxmox guests: {exc}",
                success=False,
            )
        guests = sorted(guests, key=lambda g: (g.get("node") or "", g.get("vmid") or 0))
        lines = [
            f"- {g.get('type', 'vm')} {g.get('vmid')} ({g.get('name') or 'unnamed'}) "
            f"on {g.get('node')}: {g.get('status', 'unknown')}"
            for g in guests
        ]
        return ToolResult(
            tool_name=self.tool_id,
            content="\n".join(lines) or "No Proxmox guests found.",
            success=True,
            metadata={"count": len(guests)},
        )


@ToolRegistry.register("proxmox_vm_start")
class ProxmoxVmStartTool(BaseTool):
    """Start a Proxmox VM or container."""

    tool_id = "proxmox_vm_start"

    @property
    def spec(self) -> ToolSpec:
        return _spec(self.tool_id)

    def execute(self, **params: Any) -> ToolResult:
        return _run_action("start", params)


@ToolRegistry.register("proxmox_vm_stop")
class ProxmoxVmStopTool(BaseTool):
    """Hard-stop a Proxmox VM or container."""

    tool_id = "proxmox_vm_stop"

    @property
    def spec(self) -> ToolSpec:
        return _spec(self.tool_id)

    def execute(self, **params: Any) -> ToolResult:
        return _run_action("stop", params)


@ToolRegistry.register("proxmox_vm_shutdown")
class ProxmoxVmShutdownTool(BaseTool):
    """Gracefully shut down a Proxmox VM or container."""

    tool_id = "proxmox_vm_shutdown"

    @property
    def spec(self) -> ToolSpec:
        return _spec(self.tool_id)

    def execute(self, **params: Any) -> ToolResult:
        return _run_action("shutdown", params)


__all__ = [
    "ProxmoxListGuestsTool",
    "ProxmoxVmStartTool",
    "ProxmoxVmStopTool",
    "ProxmoxVmShutdownTool",
]
