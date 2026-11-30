"""General MCP Integration Manager supporting Streamable HTTP and stdio servers."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from dataclasses import dataclass, field
from typing import Any

import httpx
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.client.streamable_http import streamable_http_client

from multi_agent_system.config.settings import MCPServerConfig, SystemSettings

logger = logging.getLogger(__name__)


@dataclass
class MCPToolInfo:
    """Discovered tool exposed by an MCP server."""

    server_name: str
    name: str
    description: str
    input_schema: dict[str, Any] = field(default_factory=dict)


@dataclass
class MCPResourceInfo:
    """Discovered resource exposed by an MCP server."""

    server_name: str
    uri: str
    name: str
    mime_type: str | None = None


@dataclass
class MCPServerState:
    """Runtime connection state and discovered capabilities for an MCP server."""

    config: MCPServerConfig
    connected: bool = False
    status_message: str = "Not connected"
    tools: dict[str, MCPToolInfo] = field(default_factory=dict)
    resources: list[MCPResourceInfo] = field(default_factory=list)
    supports_resources: bool = False
    session: ClientSession | None = None
    exit_stack: contextlib.AsyncExitStack | None = None


class MCPManager:
    """Manages configuration, discovery, connection health, and invocation of MCP servers."""

    def __init__(self, settings: SystemSettings) -> None:
        self.settings = settings
        self.servers: dict[str, MCPServerState] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self.reload_configs()

    def reload_configs(self) -> None:
        """Load configured MCP servers from persistent Drive JSON."""
        configs = self.settings.load_mcp_servers()
        for cfg in configs:
            if cfg.name not in self.servers:
                self.servers[cfg.name] = MCPServerState(config=cfg)
                self._locks[cfg.name] = asyncio.Lock()
            else:
                self.servers[cfg.name].config = cfg

    def register_server(self, config: MCPServerConfig, persist: bool = True) -> None:
        """Add or update an MCP server via configuration."""
        self.servers[config.name] = MCPServerState(config=config)
        self._locks[config.name] = asyncio.Lock()
        if persist:
            all_cfgs = [state.config for state in self.servers.values()]
            self.settings.save_mcp_servers(all_cfgs)

    def remove_server(self, name: str, persist: bool = True) -> bool:
        if name not in self.servers:
            return False
        self.servers.pop(name)
        self._locks.pop(name, None)
        if persist:
            all_cfgs = [state.config for state in self.servers.values()]
            self.settings.save_mcp_servers(all_cfgs)
        return True

    async def connect_server(
        self,
        name: str,
        auth: httpx.Auth | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> tuple[bool, str]:
        """Connect to a configured MCP server and dynamically discover tools & resources."""
        if name not in self.servers:
            return False, f"Unknown MCP server '{name}'."

        state = self.servers[name]
        if not state.config.enabled:
            state.connected = False
            state.status_message = "Disabled in config"
            return False, state.status_message

        lock = self._locks.setdefault(name, asyncio.Lock())
        async with lock:
            await self._disconnect_unlocked(state)
            stack = contextlib.AsyncExitStack()
            try:
                if state.config.transport == "streamable_http":
                    if not state.config.url:
                        raise ValueError(f"MCP server '{name}' missing Streamable HTTP url.")
                    merged_headers = dict(state.config.headers)
                    if extra_headers:
                        merged_headers.update(extra_headers)
                    http_client = httpx.AsyncClient(
                        headers=merged_headers or None,
                        auth=auth,
                        timeout=httpx.Timeout(
                            self.settings.request_timeout_seconds, read=300.0
                        ),
                    )
                    await stack.enter_async_context(http_client)
                    streams = await stack.enter_async_context(
                        streamable_http_client(
                            state.config.url,
                            http_client=http_client,
                            terminate_on_close=True,
                        )
                    )
                    read_stream, write_stream = streams[0], streams[1]
                elif state.config.transport == "stdio":
                    if not state.config.command:
                        raise ValueError(f"MCP server '{name}' missing stdio command.")
                    params = StdioServerParameters(
                        command=state.config.command,
                        args=state.config.args,
                    )
                    read_stream, write_stream = await stack.enter_async_context(
                        stdio_client(params)
                    )
                else:
                    raise ValueError(
                        f"Unsupported MCP transport '{state.config.transport}'."
                    )

                session = await stack.enter_async_context(
                    ClientSession(read_stream, write_stream)
                )
                await session.initialize()

                # Discover tools dynamically
                tools_resp = await session.list_tools()
                discovered_tools: dict[str, MCPToolInfo] = {}
                for t in getattr(tools_resp, "tools", []) or []:
                    discovered_tools[t.name] = MCPToolInfo(
                        server_name=name,
                        name=t.name,
                        description=getattr(t, "description", "") or "",
                        input_schema=getattr(t, "inputSchema", {}) or {},
                    )

                # Discover resources gracefully (not all MCP servers implement list_resources)
                discovered_resources: list[MCPResourceInfo] = []
                supports_res = False
                try:
                    res_resp = await session.list_resources()
                    supports_res = True
                    for r in getattr(res_resp, "resources", []) or []:
                        discovered_resources.append(
                            MCPResourceInfo(
                                server_name=name,
                                uri=str(r.uri),
                                name=getattr(r, "name", str(r.uri)),
                                mime_type=getattr(r, "mimeType", None),
                            )
                        )
                except Exception:
                    supports_res = False

                state.exit_stack = stack
                state.session = session
                state.tools = discovered_tools
                state.resources = discovered_resources
                state.supports_resources = supports_res
                state.connected = True
                state.status_message = (
                    f"Connected ({len(discovered_tools)} tools, "
                    f"{len(discovered_resources)} resources)"
                )
                return True, state.status_message
            except Exception as exc:
                await stack.aclose()
                state.connected = False
                state.session = None
                state.exit_stack = None
                state.status_message = f"Connection failed: {exc}"
                logger.warning("MCP connect '%s' failed: %s", name, exc)
                return False, state.status_message

    async def _disconnect_unlocked(self, state: MCPServerState) -> None:
        if state.exit_stack is not None:
            try:
                await state.exit_stack.aclose()
            except Exception as exc:
                logger.debug("Error closing MCP stack for %s: %s", state.config.name, exc)
        state.exit_stack = None
        state.session = None
        state.connected = False

    async def disconnect_server(self, name: str) -> None:
        if name not in self.servers:
            return
        lock = self._locks.setdefault(name, asyncio.Lock())
        async with lock:
            await self._disconnect_unlocked(self.servers[name])
            self.servers[name].status_message = "Disconnected"

    async def disconnect_all(self) -> None:
        for name in list(self.servers.keys()):
            await self.disconnect_server(name)

    async def call_tool(
        self,
        server_name: str,
        tool_name: str,
        arguments: dict[str, Any] | None = None,
        reconnect_on_error: bool = True,
    ) -> dict[str, Any]:
        """Invoke a discovered tool on an MCP server with safe reconnect recovery."""
        if server_name not in self.servers:
            raise ValueError(f"Unknown MCP server '{server_name}'.")
        state = self.servers[server_name]
        if not state.connected or state.session is None:
            if not reconnect_on_error:
                raise RuntimeError(f"MCP server '{server_name}' is not connected.")
            ok, msg = await self.connect_server(server_name)
            if not ok or state.session is None:
                raise RuntimeError(
                    f"MCP server '{server_name}' reconnect failed: {msg}"
                )

        if tool_name not in state.tools:
            raise ValueError(
                f"Tool '{tool_name}' was not discovered on server '{server_name}'. "
                f"Discovered tools: {', '.join(sorted(state.tools)) or 'none'}"
            )

        try:
            result = await state.session.call_tool(tool_name, arguments or {})
        except Exception as exc:
            if not reconnect_on_error:
                raise
            logger.warning(
                "MCP tool '%s.%s' failed (%s); attempting one reconnect.",
                server_name,
                tool_name,
                exc,
            )
            ok, msg = await self.connect_server(server_name)
            if not ok or state.session is None:
                raise RuntimeError(
                    f"MCP reconnect after tool failure failed: {msg}"
                ) from exc
            result = await state.session.call_tool(tool_name, arguments or {})

        content_blocks: list[str] = []
        for item in getattr(result, "content", []) or []:
            text = getattr(item, "text", None)
            if text is not None:
                content_blocks.append(text)
            elif getattr(item, "type", None) == "image":
                mime = getattr(item, "mimeType", "image/png")
                data_len = len(getattr(item, "data", "") or "")
                content_blocks.append(f"[image:{mime}, base64_bytes={data_len}]")
            else:
                content_blocks.append(str(item))

        return {
            "server": server_name,
            "tool": tool_name,
            "is_error": bool(getattr(result, "isError", False)),
            "output": "\n".join(content_blocks),
        }

    def list_server_statuses(self) -> list[dict[str, Any]]:
        return [
            {
                "name": name,
                "transport": state.config.transport,
                "url": state.config.url,
                "connected": state.connected,
                "status": state.status_message,
                "tool_count": len(state.tools),
                "tools": sorted(state.tools.keys()),
                "resource_count": len(state.resources),
            }
            for name, state in self.servers.items()
        ]

    def get_all_tools(self) -> list[MCPToolInfo]:
        tools: list[MCPToolInfo] = []
        for state in self.servers.values():
            if state.connected:
                tools.extend(state.tools.values())
        return tools
