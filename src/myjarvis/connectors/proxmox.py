"""Proxmox VE connector — monitor (and manage) nodes, VMs and containers.

Supports API-token authentication (recommended) as well as username/password
ticket authentication. Configuration is persisted per connector instance so
multiple Proxmox nodes can be registered independently (proxmox, proxmox_2, …).
"""

from __future__ import annotations

import json
import logging
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, Iterator, Optional

import httpx

from myjarvis.connectors._stubs import BaseConnector, Document, SyncStatus
from myjarvis.core.config import DEFAULT_CONFIG_DIR
from myjarvis.core.registry import ConnectorRegistry

logger = logging.getLogger(__name__)

_DEFAULT_CONFIG_PATH = str(DEFAULT_CONFIG_DIR / "connectors" / "proxmox.json")


def _base_url(host: str, port: int) -> str:
    return f"https://{host}:{port}/api2/json"


import re

_TOKEN_RE = re.compile(
    r"^(?P<user>[^@\s]+@[^!\s]+)!(?P<tid>[^=\s]+)=(?P<secret>.+)$"
)


def normalize_token(token: str) -> str:
    """Normalise a user-supplied Proxmox API token to ``user@realm!id=secret``.

    Tolerates the common mistakes of pasting the ``PVEAPIToken=`` prefix or
    surrounding whitespace/newlines.
    """
    token = (token or "").strip()
    if token.lower().startswith("pveapitoken="):
        token = token[len("pveapitoken=") :].strip()
    return token


def _auth_headers(cfg: Dict[str, Any]) -> Dict[str, str]:
    token = normalize_token(cfg.get("api_token") or "")
    if token:
        return {"Authorization": f"PVEAPIToken={token}"}
    # Ticket-based auth handled separately; return empty here.
    return {}


def _request(
    cfg: Dict[str, Any],
    method: str,
    path: str,
    *,
    data: Optional[Dict[str, Any]] = None,
    params: Optional[Dict[str, Any]] = None,
    timeout: float = 30.0,
) -> Dict[str, Any]:
    host = cfg["host"]
    port = int(cfg.get("port", 8006))
    verify = bool(cfg.get("verify_ssl", False))
    url = f"{_base_url(host, port)}{path}"
    headers = _auth_headers(cfg)

    # Ticket auth: if no api_token, obtain a ticket first.
    if not (cfg.get("api_token") or "").strip():
        ticket, csrf = _obtain_ticket(cfg)
        headers["Cookie"] = f"PVEAuthCookie={ticket}"
        if csrf:
            headers["CSRFPreventionToken"] = csrf

    with httpx.Client(verify=verify, timeout=timeout) as client:
        try:
            if method.upper() == "GET":
                resp = client.get(url, headers=headers, params=params or {})
            elif method.upper() == "POST":
                resp = client.post(url, headers=headers, data=data or {}, params=params or {})
            elif method.upper() == "PUT":
                resp = client.put(url, headers=headers, json=data or {})
            elif method.upper() == "DELETE":
                resp = client.delete(url, headers=headers)
            else:
                raise ValueError(f"Unsupported method {method}")
            resp.raise_for_status()
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            body = (exc.response.text or "").strip()
            if status == 401:
                hint = (
                    "Proxmox rejected the credentials (401). Check that the token "
                    "is entered as 'user@realm!tokenid=secret' (e.g. "
                    "root@pam!jarvis=xxxx-...), that you copied the full secret, "
                    "and that Privilege Separation is disabled on the token "
                    "(or that the token has at least PVEAuditor on /)."
                )
                if body:
                    hint += f" Proxmox zei: {body}"
                raise ValueError(hint) from exc
            raise ValueError(
                f"Proxmox request failed ({status}): {body or exc}"
            ) from exc
        payload = resp.json()
    if isinstance(payload, dict) and "data" in payload:
        return payload["data"]
    return payload


def _obtain_ticket(cfg: Dict[str, Any]) -> tuple[str, str]:
    host = cfg["host"]
    port = int(cfg.get("port", 8006))
    verify = bool(cfg.get("verify_ssl", False))
    username = cfg.get("username", "")
    password = cfg.get("password", "")
    url = f"{_base_url(host, port)}/access/ticket"
    with httpx.Client(verify=verify, timeout=30.0) as client:
        resp = client.post(url, data={"username": username, "password": password})
        resp.raise_for_status()
        data = resp.json().get("data", {})
    ticket = data.get("ticket", "")
    csrf = data.get("CSRFPreventionToken", "")
    if not ticket:
        raise ValueError("Proxmox authentication failed: no ticket returned")
    return ticket, csrf


def tool_specs() -> list:
    """MCP tool specs for managing guests (start/stop/shutdown).

    Lazily imports ``ToolSpec`` so connector imports stay free of the tools
    package (the tools package imports connectors).
    """
    from myjarvis.tools._stubs import ToolSpec

    guest_params = {
        "type": "object",
        "properties": {
            "vmid": {
                "type": "integer",
                "description": "Guest ID (VMID) of the VM or container",
            },
            "node": {
                "type": "string",
                "description": (
                    "Proxmox node name (e.g. pve2). Optional — resolved from "
                    "the guest's cluster resource when omitted."
                ),
            },
        },
        "required": ["vmid"],
    }
    return [
        ToolSpec(
            name="proxmox_list_guests",
            description=(
                "List all Proxmox VMs and LXC containers with node, vmid, "
                "name, type and status. Use this to find the vmid/node before "
                "starting, stopping or shutting down a guest."
            ),
            parameters={"type": "object", "properties": {}},
            category="infrastructure",
        ),
        ToolSpec(
            name="proxmox_vm_start",
            description=(
                "Start a Proxmox VM or LXC container by vmid. Node is optional "
                "and is resolved automatically."
            ),
            parameters=guest_params,
            category="infrastructure",
        ),
        ToolSpec(
            name="proxmox_vm_stop",
            description=(
                "Immediately stop (hard power off) a Proxmox VM or LXC "
                "container by vmid. Prefer proxmox_vm_shutdown for a graceful "
                "stop."
            ),
            parameters=guest_params,
            category="infrastructure",
        ),
        ToolSpec(
            name="proxmox_vm_shutdown",
            description=(
                "Gracefully shut down a Proxmox VM or LXC container by vmid "
                "(ACPI shutdown / graceful container stop)."
            ),
            parameters=guest_params,
            category="infrastructure",
        ),
    ]


def _pct(used: Any, total: Any) -> Optional[float]:
    """Return used/total as a rounded percentage, or ``None`` when unknown."""
    try:
        used_value = float(used)
        total_value = float(total)
    except (TypeError, ValueError):
        return None
    if total_value <= 0:
        return None
    return round(used_value / total_value * 100, 1)


def _validate(cfg: Dict[str, Any]) -> None:
    """Validate connectivity + credentials by fetching nodes."""
    data = _request(cfg, "GET", "/nodes")
    if not isinstance(data, list):
        raise ValueError("Unexpected response from Proxmox /nodes")


@ConnectorRegistry.register("proxmox")
class ProxmoxConnector(BaseConnector):
    """Monitor Proxmox VE nodes, VMs and containers."""

    connector_id = "proxmox"
    display_name = "Proxmox VE"
    auth_type = "proxmox"

    def __init__(self, *, config_path: str = _DEFAULT_CONFIG_PATH) -> None:
        self._config_path = Path(config_path)
        self._status = SyncStatus()
        # (monotonic timestamp, node count) for the data-source list.
        self._node_count_cache: Optional[tuple[float, Optional[int]]] = None

    def _load_config(self) -> Dict[str, Any]:
        data = json.loads(self._config_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError("Invalid proxmox config")
        return data

    def configure(
        self,
        *,
        host: str,
        port: int = 8006,
        verify_ssl: bool = False,
        api_token: str = "",
        username: str = "",
        password: str = "",
    ) -> None:
        host = host.strip()
        if not host:
            raise ValueError("A Proxmox host is required")
        if not api_token.strip() and not (username.strip() and password):
            raise ValueError(
                "Provide either an API token or username+password"
            )
        cfg: Dict[str, Any] = {
            "host": host,
            "port": int(port),
            "verify_ssl": bool(verify_ssl),
        }
        if api_token.strip():
            token = normalize_token(api_token)
            if not _TOKEN_RE.match(token):
                raise ValueError(
                    "Invalid Proxmox API token format. Expected "
                    "'user@realm!tokenid=secret' (for example "
                    "root@pam!jarvis=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx). "
                    "You created the token under Datacenter → Permissions → "
                    "API Tokens; paste the user, token id and secret joined "
                    "as shown."
                )
            cfg["api_token"] = token
        else:
            cfg["username"] = username.strip()
            cfg["password"] = password
        _validate(cfg)
        from myjarvis.security.file_utils import secure_write_json

        secure_write_json(self._config_path, cfg)

    def is_connected(self) -> bool:
        if not self._config_path.exists():
            return False
        try:
            cfg = self._load_config()
            if not cfg.get("host"):
                return False
            # ``and``/``or`` would return the token string itself here, which
            # would leak the secret to API clients; force a real bool.
            return bool(
                cfg.get("api_token") or (cfg.get("username") and cfg.get("password"))
            )
        except (OSError, KeyError, json.JSONDecodeError, TypeError, ValueError):
            return False

    _NODE_COUNT_TTL_SECONDS = 60.0

    def _cached_node_count(self, cfg: Dict[str, Any]) -> Optional[int]:
        """Number of cluster nodes, cached so the connector list stays fast."""
        now = time.monotonic()
        cached = self._node_count_cache
        if cached and now - cached[0] < self._NODE_COUNT_TTL_SECONDS:
            return cached[1]
        try:
            nodes = _request(cfg, "GET", "/nodes", timeout=3.0)
        except Exception:
            nodes = None
        count = len(nodes) if isinstance(nodes, list) else None
        self._node_count_cache = (now, count)
        return count

    def public_config(self) -> Dict[str, Any]:
        """Non-secret settings that clients may show and prefill.

        Returns the host, port, TLS setting, the token's user/token id and the
        node count — never the API-token secret or password.
        """
        try:
            cfg = self._load_config()
        except (OSError, json.JSONDecodeError, TypeError, ValueError):
            return {}
        out: Dict[str, Any] = {
            "host": cfg.get("host"),
            "port": cfg.get("port"),
            "verify_ssl": cfg.get("verify_ssl"),
        }
        token = normalize_token(cfg.get("api_token") or "")
        match = _TOKEN_RE.match(token)
        if match:
            out["username"] = match.group("user")
            out["token_id"] = match.group("tid")
        elif cfg.get("username"):
            out["username"] = cfg.get("username")
        node_count = self._cached_node_count(cfg)
        if node_count is not None:
            out["nodes"] = node_count
        return out

    def disconnect(self) -> None:
        if self._config_path.exists():
            self._config_path.unlink()

    def sync(
        self, *, since: Optional[datetime] = None, cursor: Optional[str] = None
    ) -> Iterator[Document]:
        cfg = self._load_config()
        # Nodes
        nodes = _request(cfg, "GET", "/nodes")
        if not isinstance(nodes, list):
            nodes = []
        for node in nodes:
            node_name = node.get("node") or node.get("name") or "unknown"
            status = {}
            try:
                status = _request(cfg, "GET", f"/nodes/{node_name}/status")
            except Exception as exc:  # noqa: BLE001
                logger.debug("node status fetch failed for %s: %s", node_name, exc)
            content_parts = [
                f"Node: {node_name}",
                f"Status: {node.get('status', 'unknown')}",
                f"CPU: {node.get('cpu', 'n/a')}",
                f"Memory used: {node.get('mem', 'n/a')} / {node.get('maxmem', 'n/a')}",
            ]
            if isinstance(status, dict):
                content_parts.append(f"Uptime: {status.get('uptime', 'n/a')}s")
                content_parts.append(f"Loadavg: {status.get('loadavg', '')}")
            yield Document(
                doc_id=f"proxmox-node-{node_name}",
                source=self.connector_id,
                doc_type="node",
                content=", ".join(content_parts),
                title=f"Proxmox Node — {node_name}",
                timestamp=datetime.now(),
                metadata={
                    "node": node_name,
                    "status": node.get("status"),
                    "cpu": node.get("cpu"),
                    "mem": node.get("mem"),
                    "maxmem": node.get("maxmem"),
                },
                url=None,
            )

        # Cluster resources (VMs + containers)
        try:
            resources = _request(cfg, "GET", "/cluster/resources", params={"type": "vm"})
        except Exception:
            resources = None
        if isinstance(resources, list):
            for res in resources:
                rid = res.get("id") or res.get("vmid")
                rtype = res.get("type", "vm")
                node_name = res.get("node", "")
                name = res.get("name") or f"{rtype}-{rid}"
                status = res.get("status", "unknown")
                content = (
                    f"{rtype.upper()} {name} (id {rid}) on node {node_name}: "
                    f"status={status}, cpu={res.get('cpu', 'n/a')}, "
                    f"mem={res.get('mem', 'n/a')}/{res.get('maxmem', 'n/a')}"
                )
                yield Document(
                    doc_id=f"proxmox-{rtype}-{rid}",
                    source=self.connector_id,
                    doc_type=rtype,
                    content=content,
                    title=f"{rtype.upper()} — {name}",
                    timestamp=datetime.now(),
                    metadata={
                        "vmid": rid,
                        "type": rtype,
                        "node": node_name,
                        "status": status,
                        "cpu": res.get("cpu"),
                        "mem": res.get("mem"),
                        "maxmem": res.get("maxmem"),
                    },
                )

        self._status.state = "idle"
        self._status.last_sync = datetime.now()

    # Cached (timestamp, offline node names) so the status poll does not
    # hammer the Proxmox API on every 5-second UI refresh.
    _offline_cache: Optional[tuple[float, list[str]]] = None
    _OFFLINE_CACHE_TTL = 30.0

    def _offline_nodes(self) -> list[str]:
        """Return the names of cluster nodes that are not online.

        Cached for a short while to keep the status poll cheap. An empty
        list means every node is online (or the check could not run).
        """
        now = time.monotonic()
        cached = self._offline_cache
        if cached and now - cached[0] < self._OFFLINE_CACHE_TTL:
            return cached[1]
        offline: list[str] = []
        try:
            cfg = self._load_config()
            nodes = _request(cfg, "GET", "/nodes", timeout=5.0)
            if isinstance(nodes, list):
                for node in nodes:
                    name = node.get("node") or node.get("name") or "unknown"
                    if node.get("status") != "online":
                        offline.append(name)
        except Exception:  # noqa: BLE001
            pass
        self._offline_cache = (now, offline)
        return offline

    def sync_status(self) -> SyncStatus:
        status = self._status
        offline = self._offline_nodes()
        if offline:
            # Surface the offline node as a sync error so the Data Sources UI
            # marks the card as needing attention and sorts it to the top.
            return SyncStatus(
                state="error",
                items_synced=status.items_synced,
                items_total=status.items_total,
                last_sync=status.last_sync,
                error=f"Node {offline[0]} is offline"
                + (f" (+{len(offline) - 1} more)" if len(offline) > 1 else ""),
            )
        return status

    # ---- MCP-style helpers for management (used by agent tools) ----
    def list_vms(self) -> list[Dict[str, Any]]:
        cfg = self._load_config()
        resources = _request(cfg, "GET", "/cluster/resources", params={"type": "vm"})
        return resources if isinstance(resources, list) else []

    def health_snapshot(self) -> Dict[str, Any]:
        """Return node and guest state for an operational status report.

        Each node carries its online state plus CPU/memory/disk percentages
        and load average; guests come from the same cluster resource list the
        management tools use. Read-only.
        """
        cfg = self._load_config()
        nodes = _request(cfg, "GET", "/nodes")
        if not isinstance(nodes, list):
            nodes = []
        snapshot_nodes: list[Dict[str, Any]] = []
        for node in nodes:
            name = node.get("node") or node.get("name") or "unknown"
            status = node.get("status") or "unknown"
            detail: Dict[str, Any] = {}
            if status == "online":
                try:
                    status_data = _request(cfg, "GET", f"/nodes/{name}/status")
                    if isinstance(status_data, dict):
                        detail = status_data
                except Exception as exc:  # noqa: BLE001
                    logger.debug("node status fetch failed for %s: %s", name, exc)
            rootfs = detail.get("rootfs") or {}
            disk_used = node.get("disk", rootfs.get("used"))
            disk_total = node.get("maxdisk", rootfs.get("total"))
            cpuinfo = detail.get("cpuinfo") or {}
            snapshot_nodes.append(
                {
                    "node": name,
                    "status": status,
                    "uptime": node.get("uptime", detail.get("uptime")),
                    "loadavg": detail.get("loadavg"),
                    "cpus": cpuinfo.get("cpus"),
                    "cpu_pct": _pct(node.get("cpu", 0), 1),
                    "mem_pct": _pct(node.get("mem"), node.get("maxmem")),
                    "disk_pct": _pct(disk_used, disk_total),
                }
            )
        guests = [
            {
                "vmid": g.get("vmid"),
                "node": g.get("node"),
                "type": g.get("type"),
                "name": g.get("name"),
                "status": g.get("status"),
                "uptime": g.get("uptime"),
            }
            for g in self.list_vms()
        ]
        return {"nodes": snapshot_nodes, "guests": guests}

    def vm_action(self, node: str, vmid: int, action: str) -> Any:
        """action: start | stop | shutdown | reboot | reset | suspend | resume"""
        cfg = self._load_config()
        # Determine type from resources
        rtype = "qemu"
        for res in self.list_vms():
            if res.get("vmid") == vmid:
                rtype = res.get("type", "qemu")
                if rtype == "lxc":
                    rtype = "lxc"
                else:
                    rtype = "qemu"
                break
        path = f"/nodes/{node}/{rtype}/{vmid}/status/{action}"
        return _request(cfg, "POST", path)

    def mcp_tools(self):
        return tool_specs()


__all__ = ["ProxmoxConnector"]
