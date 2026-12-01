"""General MCP Integration Manager supporting Streamable HTTP, SSE, and stdio servers."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
from dataclasses import dataclass, field
from typing import Any

import httpx
from mcp import ClientSession, StdioServerParameters
from mcp.client.sse import sse_client
from mcp.client.stdio import stdio_client
from mcp.client.streamable_http import streamable_http_client

from multi_agent_system.config.secrets import SecretManager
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

    def __init__(
        self,
        settings: SystemSettings,
        secrets: SecretManager | None = None,
        db: Any = None,
    ) -> None:
        self.settings = settings
        self.secrets = secrets
        self.db = db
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

    def _resolve_headers(
        self, cfg: MCPServerConfig, extra_headers: dict[str, str] | None = None
    ) -> dict[str, str]:
        merged = dict(cfg.headers)
        # Resolve ${SECRET_NAME} placeholders or auth_secret_key from SecretManager
        for hk, hv in list(merged.items()):
            m = re.fullmatch(r"\$\{([A-Za-z0-9_]+)\}", hv.strip())
            if m and self.secrets:
                secret_val = self.secrets.get(m.group(1))
                if secret_val:
                    merged[hk] = secret_val
        if cfg.auth_secret_key and self.secrets and "Authorization" not in merged:
            tok = self.secrets.get(cfg.auth_secret_key)
            if tok:
                merged["Authorization"] = f"Bearer {tok}"
        if extra_headers:
            merged.update(extra_headers)
        return merged

    def _resolve_stdio_env(self, cfg: MCPServerConfig) -> dict[str, str]:
        env = self.secrets.get_clean_env() if self.secrets else {}
        for env_name, env_val in cfg.env_vars.items():
            # If env_val is "${KEY}" or matches a SecretManager key name, resolve securely
            m = re.fullmatch(r"\$\{([A-Za-z0-9_]+)\}", env_val.strip())
            lookup_key = m.group(1) if m else (env_val.strip() or env_name)
            resolved = self.secrets.get(lookup_key) if self.secrets else None
            if resolved:
                env[env_name] = resolved
            elif env_val and not m:
                env[env_name] = env_val
        return env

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
                transport = state.config.transport.lower().strip()
                if transport in ("streamable_http", "http", "streamable-http"):
                    if not state.config.url:
                        raise ValueError(f"MCP server '{name}' missing Streamable HTTP url.")
                    merged_headers = self._resolve_headers(state.config, extra_headers)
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
                elif transport == "sse":
                    if not state.config.url:
                        raise ValueError(f"MCP server '{name}' missing SSE url.")
                    merged_headers = self._resolve_headers(state.config, extra_headers)
                    streams = await stack.enter_async_context(
                        sse_client(
                            state.config.url,
                            headers=merged_headers or None,
                            timeout=self.settings.request_timeout_seconds,
                            sse_read_timeout=300.0,
                            auth=auth,
                        )
                    )
                    read_stream, write_stream = streams[0], streams[1]
                elif transport == "stdio":
                    if not state.config.command:
                        raise ValueError(f"MCP server '{name}' missing stdio command.")
                    params = StdioServerParameters(
                        command=state.config.command,
                        args=state.config.args,
                        env=self._resolve_stdio_env(state.config),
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
        images: list[dict[str, str]] = []
        for item in getattr(result, "content", []) or []:
            text = getattr(item, "text", None)
            if text is not None:
                content_blocks.append(text)
            elif getattr(item, "type", None) == "image":
                mime = getattr(item, "mimeType", "image/png") or "image/png"
                raw_data = getattr(item, "data", "") or ""
                if raw_data:
                    images.append({"mime": mime, "data": raw_data})
                content_blocks.append(f"[image:{mime}, base64_bytes={len(raw_data)}]")
            else:
                content_blocks.append(str(item))

        return {
            "server": server_name,
            "tool": tool_name,
            "is_error": bool(getattr(result, "isError", False)),
            "output": "\n".join(content_blocks),
            "images": images,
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

    def search_tools(self, query: str, limit: int = 12) -> list[MCPToolInfo]:
        """Two-stage discovery: search connected MCP tools by keyword across 100+ tools."""
        tokens = set(re.findall(r"[a-z0-9_]{2,}", (query or "").lower()))
        all_tools = self.get_all_tools()
        if not tokens:
            return all_tools[:limit]

        scored: list[tuple[int, MCPToolInfo]] = []
        for tool in all_tools:
            haystack = f"{tool.server_name} {tool.name} {tool.description}".lower()
            score = sum(2 if t in tool.name.lower() else 1 for t in tokens if t in haystack)
            if score > 0:
                scored.append((score, tool))
        scored.sort(key=lambda pair: pair[0], reverse=True)
        return [t for _, t in scored[:limit]]

    def import_mcp_json(self, raw_json: str) -> list[MCPServerConfig]:
        """Import Claude Desktop / Cursor / VS Code mcpServers JSON cleanly without leaking secrets."""
        parsed = json.loads(raw_json)
        if not isinstance(parsed, dict):
            raise ValueError("MCP JSON must be an object.")

        if "mcpServers" in parsed and isinstance(parsed["mcpServers"], dict):
            server_map = parsed["mcpServers"]
        elif "servers" in parsed and isinstance(parsed["servers"], dict):
            server_map = parsed["servers"]
        elif "name" in parsed:
            server_map = {str(parsed["name"]): parsed}
        elif len(parsed) == 1 and isinstance(next(iter(parsed.values())), dict):
            server_map = parsed
        else:
            raise ValueError("Expected {'mcpServers': {...}} or a server definition object.")

        registered: list[MCPServerConfig] = []
        for srv_name, spec in server_map.items():
            if not isinstance(spec, dict):
                continue
            name = re.sub(r"[^a-zA-Z0-9_-]+", "_", str(srv_name)).strip("_").lower()
            if not name:
                continue

            raw_url = spec.get("url")
            raw_cmd = spec.get("command")
            raw_type = str(spec.get("type") or spec.get("transport") or "").lower().strip()

            if raw_cmd:
                transport = "stdio"
            elif raw_type == "sse" or (isinstance(raw_url, str) and raw_url.rstrip("/").endswith("/sse")):
                transport = "sse"
            elif raw_url:
                transport = "streamable_http"
            else:
                raise ValueError(f"Server '{srv_name}' must specify either 'url' or 'command'.")

            # Move any inline literal secret env values into encrypted vault
            clean_env: dict[str, str] = {}
            raw_env = spec.get("env") or spec.get("env_vars") or {}
            if isinstance(raw_env, dict):
                for ek, ev in raw_env.items():
                    ev_str = str(ev).strip()
                    vault_key = f"MCP_{name.upper()}_{ek}" if not ev_str.startswith("${") else ev_str[2:-1]
                    if ev_str and not ev_str.startswith("${") and not ev_str.startswith("<"):
                        if self.secrets and self.db is not None:
                            self.secrets.set_vault_secret(self.db, ek, ev_str)
                        elif self.secrets:
                            self.secrets.set_runtime_secret(ek, ev_str)
                        clean_env[ek] = f"${{{ek}}}"
                    else:
                        clean_env[ek] = f"${{{vault_key}}}"

            clean_headers: dict[str, str] = {}
            raw_headers = spec.get("headers") or {}
            if isinstance(raw_headers, dict):
                for hk, hv in raw_headers.items():
                    hv_str = str(hv).strip()
                    if any(w in hk.lower() for w in ("auth", "key", "token", "secret")) and hv_str and not hv_str.startswith("${"):
                        s_key = f"MCP_{name.upper()}_{hk.upper().replace('-', '_')}"
                        if self.secrets and self.db is not None:
                            self.secrets.set_vault_secret(self.db, s_key, hv_str)
                        elif self.secrets:
                            self.secrets.set_runtime_secret(s_key, hv_str)
                        clean_headers[hk] = f"${{{s_key}}}"
                    else:
                        clean_headers[hk] = hv_str

            cfg = MCPServerConfig(
                name=name,
                transport=transport,
                url=str(raw_url) if raw_url else None,
                command=str(raw_cmd) if raw_cmd else None,
                args=[str(a) for a in (spec.get("args") or [])],
                headers=clean_headers,
                env_vars=clean_env,
                enabled=bool(spec.get("enabled", True)),
                require_auth=bool(clean_env or clean_headers),
                description=str(spec.get("description") or f"Imported {transport} MCP server"),
            )
            self.register_server(cfg, persist=True)
            registered.append(cfg)
        return registered
