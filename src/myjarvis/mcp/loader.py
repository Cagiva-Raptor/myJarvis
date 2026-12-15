"""Shared helper for loading MCP server tools from a TOML config blob.

Used by ``cli/ask.py``, ``cli/serve.py``, ``system/builder.py`` and
``server/agent_manager_routes.py`` so each call site doesn't reimplement
the server-config → transport → client → discovered-tools pipeline.

The returned tuple of ``(tools, clients)`` is load-bearing: the caller
MUST hold a reference to ``clients`` for as long as the tools are used,
otherwise the MCP transport sessions get garbage-collected and the
underlying HTTP connections close mid-execution (see #461 adversarial
review). The recommended pattern is to stash the client list on the
agent so they share its lifetime:

    tools, mcp_clients = load_mcp_tools_from_config(config.tools.mcp)
    agent = AgentCls(tools=tools, ...)
    agent._mcp_clients = mcp_clients   # keep transports alive
"""

from __future__ import annotations

import json
import logging
from typing import TYPE_CHECKING, Any, Optional

if TYPE_CHECKING:
    from myjarvis.core.types import ToolSpec  # noqa: F401
    from myjarvis.mcp.client import MCPClient
    from myjarvis.tools._stubs import BaseTool

logger = logging.getLogger(__name__)


def load_mcp_tools_from_config(
    mcp_cfg: Any,
    *,
    allowed_names: Optional[set[str]] = None,
) -> tuple[list["BaseTool"], list["MCPClient"]]:
    """Load tools from every server in ``mcp_cfg.servers``.

    Returns ``(tools, clients)``. ``clients`` is the list of live
    ``MCPClient`` instances — keep a reference or the transports get
    GC'd. Failures in any single server are logged and that server is
    skipped; the rest are returned as a best-effort batch.

    ``allowed_names`` is an outer filter applied after each server's
    own include/exclude filter. Pass the caller's `--tools`/`enabled`
    list to honour CLI scoping; pass ``None`` to take every tool.

    Returns ``([], [])`` when mcp is disabled or no servers are
    configured — no exception, no warning.
    """
    # ``enabled`` and ``servers`` come from myjarvis.core.config's
    # MCPConfig dataclass; accept duck-typed equivalents for tests.
    enabled = getattr(mcp_cfg, "enabled", False)
    servers_blob = getattr(mcp_cfg, "servers", None)
    if not enabled or not servers_blob:
        return [], []

    try:
        server_list = (
            json.loads(servers_blob) if isinstance(servers_blob, str) else servers_blob
        )
    except (json.JSONDecodeError, TypeError) as exc:
        logger.warning("Failed to parse MCP servers config: %s", exc)
        return [], []
    if not isinstance(server_list, list):
        logger.warning(
            "MCP servers config is not a list (got %r) — skipping MCP discovery",
            type(server_list).__name__,
        )
        return [], []

    # Imported lazily so that `myjarvis.mcp.loader` can be imported
    # cheaply from CLI startup paths without dragging in the heavy MCP
    # client stack until something actually wants to discover tools.
    from myjarvis.mcp.client import MCPClient
    from myjarvis.mcp.transport import StdioTransport, StreamableHTTPTransport
    from myjarvis.tools.mcp_adapter import MCPToolProvider

    tools: list["BaseTool"] = []
    clients: list["MCPClient"] = []

    for server_cfg in server_list:
        try:
            cfg = json.loads(server_cfg) if isinstance(server_cfg, str) else server_cfg
            name = cfg.get("name", "<unnamed>")
            url = cfg.get("url")
            token = cfg.get("token")
            command = cfg.get("command", "")
            args = cfg.get("args", [])

            if url:
                transport = StreamableHTTPTransport(
                url=url, token=token, verify=bool(cfg.get("verify", True))
            )
            elif command:
                transport = StdioTransport(command=[command] + args)
            else:
                logger.warning(
                    "MCP server '%s' has neither 'url' nor 'command' — skipping",
                    name,
                )
                continue

            client = MCPClient(transport)
            try:
                client.initialize()
            except Exception:
                # Not yet in `clients`, so nothing else will ever close it
                # (and the underlying subprocess/connection pool) if we
                # don't do it here (#753).
                try:
                    client.close()
                except Exception as cleanup_exc:
                    # Cleanup is best-effort here.  Preserve the initialize()
                    # exception as the discovery failure while still making a
                    # failed cleanup visible to operators.
                    logger.warning(
                        "Failed to close MCP client for '%s' after "
                        "initialization failed: %s",
                        name,
                        cleanup_exc,
                        exc_info=True,
                    )
                raise
            clients.append(client)

            provider = MCPToolProvider(client)
            discovered = provider.discover()

            include_tools = set(cfg.get("include_tools", []))
            exclude_tools = set(cfg.get("exclude_tools", []))
            if include_tools:
                discovered = [t for t in discovered if t.spec.name in include_tools]
            if exclude_tools:
                discovered = [t for t in discovered if t.spec.name not in exclude_tools]
            if allowed_names:
                discovered = [t for t in discovered if t.spec.name in allowed_names]

            tools.extend(discovered)
            logger.info(
                "Discovered %d MCP tools from server '%s'", len(discovered), name
            )
        except Exception as exc:  # per-server isolation
            logger.warning(
                "Failed to discover MCP tools from '%s': %s",
                cfg.get("name", "<unnamed>") if "cfg" in locals() else "<unparsed>",
                exc,
            )
            continue

    return tools, clients


def load_home_assistant_mcp_tools() -> tuple[list, list]:
    """Discover Home Assistant MCP tools from the credential store.

    Returns ``(tools, clients)``. Empty when HA is not configured. Mirrors
    the Home Assistant branch of ``_get_mcp_tools_locked`` so the main
    agent (and channels) get the same tool set as managed agents.
    """
    try:
        from myjarvis.core.credentials import get_tool_credential
    except Exception:
        return [], []

    ha_url = get_tool_credential("home_assistant", "HOME_ASSISTANT_URL")
    ha_token = get_tool_credential("home_assistant", "HOME_ASSISTANT_TOKEN")
    ha_verify_raw = get_tool_credential("home_assistant", "HOME_ASSISTANT_VERIFY_SSL")
    ha_verify = (
        str(ha_verify_raw).strip().lower() not in ("false", "0", "no", "off")
        if ha_verify_raw is not None
        else True
    )
    if not (ha_url and ha_token):
        return [], []

    try:
        from myjarvis.mcp.client import MCPClient
        from myjarvis.mcp.transport import StreamableHTTPTransport
        from myjarvis.tools.mcp_adapter import MCPToolProvider
    except Exception:
        return [], []

    url = f"{str(ha_url).rstrip('/')}/api/mcp"
    transport = StreamableHTTPTransport(url=url, token=ha_token, verify=bool(ha_verify))
    client = MCPClient(transport)
    try:
        client.initialize()
    except Exception:
        try:
            client.close()
        except Exception:
            pass
        return [], []

    try:
        provider = MCPToolProvider(client)
        discovered = provider.discover()
    except Exception:
        try:
            client.close()
        except Exception:
            pass
        return [], []

    return list(discovered), [client]


def load_home_assistant_meta_tool():
    """Return a single meta-tool wrapping all Home Assistant MCP tools.

    The Copilot/OpenAI API rejects requests with more than ~128 tool
    definitions, so passing 109 individual HA tools alongside the config
    tools overflows the limit. This meta-tool exposes all HA tools through
    one function call, keeping the tool count low while preserving access.
    Returns None when HA is not configured.
    """
    tools, clients = load_home_assistant_mcp_tools()
    if not tools:
        return None, [], []

    try:
        from myjarvis.tools._stubs import BaseTool, ToolSpec, ToolResult
    except Exception:
        return None, tools, clients

    by_name = {t.spec.name: t for t in tools}
    names = sorted(by_name.keys())

    # Compact per-tool parameter hint for the description.
    hints = []
    for name in names:
        t = by_name[name]
        params = t.spec.parameters or {}
        props = params.get("properties", {}) if isinstance(params, dict) else {}
        param_list = ", ".join(props.keys())
        hints.append(f"{name}({param_list})")
    desc = (
        "Call a Home Assistant tool. Pass tool_name and arguments. "
        "Available tools: " + "; ".join(hints)
    )
    # Keep description reasonable in size.
    if len(desc) > 8000:
        desc = (
            "Call a Home Assistant tool. Pass tool_name and arguments. "
            "Available tools: " + ", ".join(names)
        )

    class _HAMetaTool(BaseTool):
        tool_id = "home_assistant"
        is_local = False

        @property
        def spec(self):
            return ToolSpec(
                name="home_assistant",
                description=desc,
                parameters={
                    "type": "object",
                    "properties": {
                        "tool_name": {
                            "type": "string",
                            "enum": names,
                            "description": "Name of the Home Assistant tool to call.",
                        },
                        "arguments": {
                            "type": "object",
                            "description": "Arguments for the tool.",
                            "default": {},
                        },
                    },
                    "required": ["tool_name"],
                },
            )

        def execute(self, **params):
            tool_name = params.get("tool_name")
            arguments = params.get("arguments") or {}
            if tool_name not in by_name:
                return ToolResult(
                    tool_name="home_assistant",
                    content=f"Unknown Home Assistant tool: {tool_name}",
                    success=False,
                )
            try:
                result = by_name[tool_name].execute(**arguments)
                # Normalise to ToolResult if the underlying returns something else.
                if isinstance(result, ToolResult):
                    result.tool_name = "home_assistant"
                    return result
                return ToolResult(
                    tool_name="home_assistant",
                    content=str(result),
                    success=True,
                )
            except Exception as exc:
                return ToolResult(
                    tool_name="home_assistant",
                    content=f"Error calling {tool_name}: {exc}",
                    success=False,
                )

    return _HAMetaTool(), tools, clients
