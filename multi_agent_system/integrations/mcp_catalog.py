"""Built-in 1-click MCP catalog and live global MCP registry discovery (Official Registry + Smithery)."""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote_plus

import httpx

from multi_agent_system.config.settings import MCPServerConfig, SystemSettings
from multi_agent_system.integrations.mcp_manager import MCPManager

logger = logging.getLogger(__name__)


@dataclass
class CatalogMCPEntry:
    """Metadata and install template for a known MCP server."""

    id: str
    name: str
    description: str
    transport: str  # streamable_http | sse | stdio
    url: str | None = None
    command: str | None = None
    args: list[str] = field(default_factory=list)
    required_secrets: list[str] = field(default_factory=list)
    env_mapping: dict[str, str] = field(default_factory=dict)
    headers: dict[str, str] = field(default_factory=dict)
    auth_secret_key: str | None = None
    tags: list[str] = field(default_factory=list)


def get_builtin_catalog(settings: SystemSettings | None = None) -> dict[str, CatalogMCPEntry]:
    """Return the built-in 1-click MCP server catalog."""
    ws_path = str(settings.files_dir) if settings else "/content/drive/MyDrive/PersonalMultiAgentOS/files"
    entries = [
        CatalogMCPEntry(
            id="box",
            name="Simular Box",
            description="Cloud Linux desktop with Chrome browser, shell, GUI, and persistent files.",
            transport="streamable_http",
            url="https://mcp.box.simular.ai/mcp",
            required_secrets=["BOX_TOKEN"],
            tags=["browser", "computer", "desktop", "shell", "linux"],
        ),
        CatalogMCPEntry(
            id="exa",
            name="Exa MCP Search",
            description="Exa AI neural web search and code context MCP server.",
            transport="streamable_http",
            url="https://mcp.exa.ai/mcp",
            required_secrets=["EXA_API_KEY"],
            headers={"x-api-key": "${EXA_API_KEY}"},
            tags=["search", "web", "research", "exa"],
        ),
        CatalogMCPEntry(
            id="context7",
            name="Context7 Docs",
            description="Up-to-date library and framework documentation MCP server.",
            transport="streamable_http",
            url="https://mcp.context7.com/mcp",
            tags=["docs", "documentation", "programming", "libraries"],
        ),
        CatalogMCPEntry(
            id="github",
            name="GitHub MCP",
            description="Official GitHub repositories, issues, PRs, branches, and code search.",
            transport="stdio",
            command="npx",
            args=["-y", "@modelcontextprotocol/server-github"],
            required_secrets=["GITHUB_PERSONAL_ACCESS_TOKEN"],
            env_mapping={"GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_PERSONAL_ACCESS_TOKEN}"},
            tags=["git", "github", "repos", "issues", "pr", "code"],
        ),
        CatalogMCPEntry(
            id="filesystem",
            name="Drive Filesystem MCP",
            description="Scoped filesystem access inside PersonalMultiAgentOS files directory.",
            transport="stdio",
            command="npx",
            args=["-y", "@modelcontextprotocol/server-filesystem", ws_path],
            tags=["files", "drive", "filesystem"],
        ),
        CatalogMCPEntry(
            id="fetch",
            name="MCP Fetch",
            description="Lightweight HTTP fetch and markdown conversion MCP server.",
            transport="stdio",
            command="uvx",
            args=["mcp-server-fetch"],
            tags=["web", "http", "fetch", "scrape"],
        ),
        CatalogMCPEntry(
            id="memory-graph",
            name="Knowledge Graph Memory",
            description="Entity-relation knowledge graph memory server.",
            transport="stdio",
            command="npx",
            args=["-y", "@modelcontextprotocol/server-memory"],
            tags=["memory", "knowledge", "graph"],
        ),
        CatalogMCPEntry(
            id="brave-search",
            name="Brave Search MCP",
            description="Web and local search via Brave Search API.",
            transport="stdio",
            command="npx",
            args=["-y", "@modelcontextprotocol/server-brave-search"],
            required_secrets=["BRAVE_API_KEY"],
            env_mapping={"BRAVE_API_KEY": "${BRAVE_API_KEY}"},
            tags=["search", "brave", "web"],
        ),
        CatalogMCPEntry(
            id="postgres",
            name="PostgreSQL MCP",
            description="Read-only schema inspection and SQL querying on PostgreSQL.",
            transport="stdio",
            command="npx",
            args=["-y", "@modelcontextprotocol/server-postgres"],
            required_secrets=["POSTGRES_URL"],
            env_mapping={"POSTGRES_URL": "${POSTGRES_URL}"},
            tags=["database", "sql", "postgres"],
        ),
        CatalogMCPEntry(
            id="slack",
            name="Slack MCP",
            description="Read channels, threads, and post messages in Slack workspaces.",
            transport="stdio",
            command="npx",
            args=["-y", "@modelcontextprotocol/server-slack"],
            required_secrets=["SLACK_BOT_TOKEN", "SLACK_TEAM_ID"],
            env_mapping={
                "SLACK_BOT_TOKEN": "${SLACK_BOT_TOKEN}",
                "SLACK_TEAM_ID": "${SLACK_TEAM_ID}",
            },
            tags=["slack", "chat", "team", "messaging"],
        ),
        CatalogMCPEntry(
            id="notion",
            name="Notion MCP",
            description="Search, read, and update Notion pages and databases.",
            transport="stdio",
            command="npx",
            args=["-y", "@notionhq/notion-mcp-server"],
            required_secrets=["NOTION_TOKEN"],
            env_mapping={"NOTION_TOKEN": "${NOTION_TOKEN}"},
            tags=["notion", "notes", "docs", "wiki"],
        ),
        CatalogMCPEntry(
            id="sequential-thinking",
            name="Sequential Thinking",
            description="Structured step-by-step problem decomposition MCP.",
            transport="stdio",
            command="npx",
            args=["-y", "@modelcontextprotocol/server-sequential-thinking"],
            tags=["reasoning", "planning", "thinking"],
        ),
    ]
    return {e.id: e for e in entries}


class MCPCatalog:
    """Discovers MCP servers locally and from live global MCP registries."""

    OFFICIAL_REGISTRY_URL = "https://registry.modelcontextprotocol.io/v0/servers"
    SMITHERY_REGISTRY_URL = "https://registry.smithery.ai/servers"

    def __init__(self, settings: SystemSettings, mcp_manager: MCPManager) -> None:
        self.settings = settings
        self.mcp_manager = mcp_manager
        self.builtin = get_builtin_catalog(settings)

    def search_builtin(self, query: str) -> list[CatalogMCPEntry]:
        q = (query or "").strip().lower()
        if not q:
            return list(self.builtin.values())
        hits: list[CatalogMCPEntry] = []
        for entry in self.builtin.values():
            blob = f"{entry.id} {entry.name} {entry.description} {' '.join(entry.tags)}".lower()
            if q in blob or any(tok in blob for tok in q.split()):
                hits.append(entry)
        return hits

    async def search_global_registries(
        self, query: str, limit: int = 8
    ) -> dict[str, Any]:
        """Search Built-in Catalog + Official MCP Registry + Smithery Registry."""
        q = query.strip()
        builtin_hits = [
            {
                "id": e.id,
                "name": e.name,
                "transport": e.transport,
                "url": e.url,
                "command": f"{e.command} {' '.join(e.args)}".strip() if e.command else None,
                "required_secrets": e.required_secrets,
                "description": e.description,
                "source": "builtin_catalog",
            }
            for e in self.search_builtin(q)[:limit]
        ]

        remote_hits: list[dict[str, Any]] = []
        limitations: list[str] = []

        async with httpx.AsyncClient(timeout=10.0) as client:
            # 1. Official MCP Registry
            try:
                resp = await client.get(
                    f"{self.OFFICIAL_REGISTRY_URL}?search={quote_plus(q)}&limit={limit}"
                )
                if resp.status_code == 200:
                    data = resp.json()
                    servers = data.get("servers") or data.get("data") or []
                    for item in servers[:limit]:
                        srv = item.get("server", item) if isinstance(item, dict) else {}
                        remotes = srv.get("remotes") or []
                        pkgs = srv.get("packages") or []
                        url = remotes[0].get("url") if remotes and isinstance(remotes[0], dict) else None
                        pkg_id = pkgs[0].get("identifier") if pkgs and isinstance(pkgs[0], dict) else None
                        remote_hits.append(
                            {
                                "id": srv.get("name", "unknown"),
                                "name": srv.get("title") or srv.get("name", "unknown"),
                                "transport": "streamable_http" if url else "stdio",
                                "url": url,
                                "package": pkg_id,
                                "description": (srv.get("description") or "")[:180],
                                "source": "official_mcp_registry",
                            }
                        )
                else:
                    limitations.append(f"Official MCP Registry returned HTTP {resp.status_code}")
            except Exception as exc:
                limitations.append(f"Official MCP Registry unreachable: {exc}")

            # 2. Smithery Registry
            try:
                resp2 = await client.get(
                    f"{self.SMITHERY_REGISTRY_URL}?q={quote_plus(q)}&pageSize={limit}"
                )
                if resp2.status_code == 200:
                    data2 = resp2.json()
                    for item in (data2.get("servers") or [])[:limit]:
                        qname = item.get("qualifiedName") or item.get("name") or "unknown"
                        remote_hits.append(
                            {
                                "id": qname,
                                "name": item.get("displayName") or qname,
                                "transport": "streamable_http" if item.get("remote") else "stdio",
                                "url": item.get("homepage") or f"https://server.smithery.ai/{qname}/mcp",
                                "description": (item.get("description") or "")[:180],
                                "source": "smithery",
                            }
                        )
                else:
                    limitations.append(f"Smithery Registry returned HTTP {resp2.status_code}")
            except Exception as exc:
                limitations.append(f"Smithery Registry unreachable: {exc}")

        return {
            "query": q,
            "builtin_matches": builtin_hits,
            "global_registry_matches": remote_hits[:limit],
            "limitations": limitations,
        }

    def install_from_catalog(self, catalog_id: str) -> MCPServerConfig:
        """Register a catalog MCP server into MCPManager and persist to Drive."""
        key = catalog_id.strip().lower()
        if key not in self.builtin:
            raise KeyError(
                f"Catalog server '{catalog_id}' not found. Available: {', '.join(sorted(self.builtin))}"
            )
        entry = self.builtin[key]
        cfg = MCPServerConfig(
            name=entry.id,
            transport=entry.transport,
            url=entry.url,
            command=entry.command,
            args=list(entry.args),
            headers=dict(entry.headers),
            env_vars=dict(entry.env_mapping),
            auth_secret_key=entry.auth_secret_key,
            enabled=True,
            require_auth=bool(entry.required_secrets),
            description=entry.description,
        )
        self.mcp_manager.register_server(cfg, persist=True)
        return cfg

    def install_remote_url(
        self,
        name: str,
        url: str,
        auth_secret_key: str | None = None,
        transport: str | None = None,
    ) -> MCPServerConfig:
        """Register any remote Streamable HTTP or SSE MCP server by URL."""
        clean_url = url.strip()
        inferred = transport or (
            "sse" if clean_url.rstrip("/").endswith("/sse") else "streamable_http"
        )
        cfg = MCPServerConfig(
            name=name.strip().lower(),
            transport=inferred,
            url=clean_url,
            auth_secret_key=auth_secret_key,
            enabled=True,
            require_auth=bool(auth_secret_key),
            description=f"Custom remote {inferred} MCP server",
        )
        self.mcp_manager.register_server(cfg, persist=True)
        return cfg
