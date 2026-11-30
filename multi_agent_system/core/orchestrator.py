"""Central Orchestrator wiring agents, tools, explicit delegation, MCP/Box, and task lifecycle."""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, Awaitable, Callable

from multi_agent_system.agents import (
    AgentExecutionResult,
    BaseAgent,
    BondAgent,
    ExecutionContext,
    FridayAgent,
    JarvisAgent,
    StarkAgent,
    ToolBinding,
)
from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.model_gateway import ModelGateway
from multi_agent_system.core.permissions import (
    SENSITIVE_OPERATION_CATEGORIES,
    PermissionManager,
)
from multi_agent_system.core.task_manager import TaskManager, TaskRecord, TaskStatus
from multi_agent_system.execution.python_runner import PythonRunner
from multi_agent_system.execution.shell_runner import ShellRunner
from multi_agent_system.files.file_manager import FileManager
from multi_agent_system.integrations.box_mcp import BoxMCPIntegration
from multi_agent_system.integrations.connectors import ConnectorManager
from multi_agent_system.integrations.mcp_catalog import MCPCatalog
from multi_agent_system.integrations.mcp_manager import MCPManager
from multi_agent_system.integrations.web_research import WebResearchAdapter
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.memory.memory_manager import SQLiteMemoryManager
from multi_agent_system.providers.base import TokenUsage, ToolDefinition
from multi_agent_system.skills.skill_manager import SkillManager

logger = logging.getLogger(__name__)


class Orchestrator:
    """Coordinates all subsystems, agents, explicit delegation, and team pipelines."""

    def __init__(
        self,
        settings: SystemSettings,
        secrets: SecretManager,
        db: DatabaseManager,
        gateway: ModelGateway | None = None,
    ) -> None:
        self.settings = settings
        self.secrets = secrets
        self.db = db
        self.secrets.load_vault_secrets(db)

        self.memory = SQLiteMemoryManager(db=db, secrets=secrets)
        self.permissions = PermissionManager(db=db)
        self.tasks = TaskManager(db=db, secrets=secrets)
        self.gateway = gateway or ModelGateway(
            settings=settings, secrets=secrets, db=db
        )
        self.skills = SkillManager(settings=settings)
        self.files = FileManager(settings=settings)
        self.web_research = WebResearchAdapter(
            search_api_key=secrets.get("SEARCH_API_KEY"),
            exa_api_key=secrets.get("EXA_API_KEY"),
        )
        self.mcp_manager = MCPManager(settings=settings, secrets=secrets, db=db)
        self.mcp_catalog = MCPCatalog(settings=settings, mcp_manager=self.mcp_manager)
        self.connectors = ConnectorManager(settings=settings, secrets=secrets)
        self.box = BoxMCPIntegration(
            settings=settings, secrets=secrets, mcp_manager=self.mcp_manager
        )
        self.python_runner = PythonRunner(
            settings=settings, secrets=secrets, db=db
        )
        self.shell_runner = ShellRunner(
            settings=settings, secrets=secrets, db=db, permissions=self.permissions
        )

        self.tool_registry = self._build_tool_registry()
        self.agents: dict[str, BaseAgent] = {
            "jarvis": JarvisAgent(
                self.gateway,
                self.memory,
                self.skills,
                self.tasks,
                self.permissions,
                self.tool_registry,
            ),
            "stark": StarkAgent(
                self.gateway,
                self.memory,
                self.skills,
                self.tasks,
                self.permissions,
                self.tool_registry,
            ),
            "friday": FridayAgent(
                self.gateway,
                self.memory,
                self.skills,
                self.tasks,
                self.permissions,
                self.tool_registry,
            ),
            "bond": BondAgent(
                self.gateway,
                self.memory,
                self.skills,
                self.tasks,
                self.permissions,
                self.tool_registry,
            ),
        }

    def _build_tool_registry(self) -> dict[str, ToolBinding]:
        """Register all shared tools with strict schemas and security wrappers."""

        async def _delegate_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            target = str(args.get("target_agent", "")).lower().strip()
            sub_task = str(args.get("instruction", "")).strip()
            from_agent = ctx.call_stack[-1] if ctx.call_stack else "jarvis"
            res = await self.delegate(
                from_agent=from_agent,
                to_agent=target,
                instruction=sub_task,
                ctx=ctx,
            )
            return json.dumps(
                {
                    "agent": res.agent_name,
                    "success": res.success,
                    "summary": res.summary,
                    "sources": res.sources,
                    "artifacts": res.artifacts,
                    "error": res.error,
                    "tokens": res.token_usage.total_tokens,
                    "fallback_notices": res.fallback_notices,
                },
                indent=2,
            )

        async def _web_search_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            query = str(args.get("query", "")).strip()
            max_res = int(args.get("max_results", 5))
            res = await self.web_research.search(query=query, max_results=max_res)
            for hit in res.get("results", []):
                if hit.get("url"):
                    ctx.sources.append(hit["url"])
            return json.dumps(
                {
                    "query": res.get("query"),
                    "count": res.get("count"),
                    "results": res.get("results"),
                    "wrapped_summary": res.get("wrapped_summary"),
                    "limitations": res.get("limitations"),
                },
                indent=2,
            )

        async def _fetch_page_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            url = str(args.get("url", "")).strip()
            page = await self.web_research.fetch_page(url)
            if page.accessible:
                ctx.sources.append(page.url)
                return (
                    f"URL: {page.url}\nTitle: {page.title}\nStatus: {page.status_code}\n"
                    f"{page.wrapped_content}"
                )
            return f"URL: {page.url}\nAccessible: False\nLimitation: {page.error}"

        async def _python_exec_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            code = str(args.get("code", ""))
            agent = ctx.call_stack[-1] if ctx.call_stack else "stark"
            res = await self.python_runner.execute(
                code=code, agent_name=agent, task_id=ctx.task_id
            )
            return json.dumps(
                {
                    "success": res.success,
                    "exit_code": res.exit_code,
                    "stdout": res.stdout,
                    "stderr": res.stderr,
                    "timed_out": res.timed_out,
                    "blocked_reason": res.blocked_reason,
                },
                indent=2,
            )

        async def _shell_exec_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            cmd = str(args.get("command", ""))
            agent = ctx.call_stack[-1] if ctx.call_stack else "stark"
            res = await self.shell_runner.execute_local(
                command=cmd, agent_name=agent, task_id=ctx.task_id
            )
            return json.dumps(
                {
                    "success": res.success,
                    "exit_code": res.exit_code,
                    "stdout": res.stdout,
                    "stderr": res.stderr,
                    "timed_out": res.timed_out,
                    "blocked_reason": res.blocked_reason,
                },
                indent=2,
            )

        async def _file_list_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            return json.dumps(self.files.list_files(), indent=2)

        async def _file_read_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            filename = str(args.get("filename", "")).strip()
            bucket = str(args.get("bucket", "uploads")).strip()
            res = self.files.read_document(filename, bucket=bucket)
            return (
                f"File: {res.path.name} ({res.file_type}, {res.size_bytes} bytes)\n"
                f"Metadata: {json.dumps(res.metadata)}\n\n{res.wrapped_text}"
            )

        async def _file_write_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            filename = str(args.get("filename", "report.md")).strip()
            content = args.get("content", "")
            fmt = args.get("format")
            dest = self.files.save_generated_document(filename, content, fmt=fmt)
            ctx.artifacts.append(str(dest))
            return f"Saved generated file to: {dest.name} ({dest})"

        async def _load_skill_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            name = str(args.get("skill_name", "")).strip()
            loaded = self.skills.load_skill(name)
            return (
                f"Skill '{loaded.metadata.name}' loaded from {loaded.metadata.source}.\n"
                f"{loaded.wrapped_instructions}"
            )

        async def _memory_search_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            query = str(args.get("query", "")).strip()
            limit = int(args.get("limit", 6))
            agent = ctx.call_stack[-1] if ctx.call_stack else None
            hits = self.memory.search_memories(query=query, agent_name=agent, limit=limit)
            return json.dumps(
                [
                    {
                        "category": h.category,
                        "id": h.record_id,
                        "topic": h.title_or_topic,
                        "content": h.content,
                        "score": round(h.score, 3),
                    }
                    for h in hits
                ],
                indent=2,
            )

        async def _memory_store_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            category = str(args.get("category", "agent")).lower().strip()
            topic = str(args.get("topic", "general")).strip()
            content = str(args.get("content", "")).strip()
            agent = ctx.call_stack[-1] if ctx.call_stack else "jarvis"
            if category == "preference":
                self.memory.set_preference(topic, content)
                return f"Stored user preference '{topic}'."
            if category == "project":
                rec_id = self.memory.add_project_memory("default", topic, content)
                return f"Stored project memory id={rec_id}."
            if category == "decision":
                rec_id = self.memory.add_decision(
                    title=topic,
                    decision=content,
                    rationale=str(args.get("rationale", "")),
                    agent_name=agent,
                    task_id=ctx.task_id,
                )
                return f"Stored decision id={rec_id}."
            rec_id = self.memory.add_agent_memory(
                agent_name=agent,
                topic=topic,
                content=content,
                importance=int(args.get("importance", 5)),
            )
            return f"Stored agent memory id={rec_id}."

        async def _mcp_list_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            statuses = self.mcp_manager.list_server_statuses()
            return json.dumps(statuses, indent=2)

        async def _mcp_registry_search_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            query = str(args.get("query", "")).strip()
            limit = int(args.get("limit", 6))
            res = await self.mcp_catalog.search_global_registries(query=query, limit=limit)
            return json.dumps(res, indent=2)

        async def _mcp_install_or_connect_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            raw_json = args.get("mcp_json")
            catalog_id = str(args.get("catalog_id") or "").strip()
            url = str(args.get("url") or "").strip()
            name = str(args.get("name") or catalog_id or "custom_mcp").strip()
            auth_secret_key = args.get("auth_secret_key")
            if raw_json:
                cfgs = self.mcp_manager.import_mcp_json(str(raw_json))
                results = []
                for cfg in cfgs:
                    ok, msg = await self.mcp_manager.connect_server(cfg.name)
                    results.append({"name": cfg.name, "connected": ok, "status": msg})
                return json.dumps(results, indent=2)
            if catalog_id and catalog_id.lower() in self.mcp_catalog.builtin:
                cfg = self.mcp_catalog.install_from_catalog(catalog_id)
                ok, msg = await self.mcp_manager.connect_server(cfg.name)
                return json.dumps(
                    {
                        "name": cfg.name,
                        "transport": cfg.transport,
                        "connected": ok,
                        "status": msg,
                        "required_secrets": self.mcp_catalog.builtin[cfg.name].required_secrets,
                    },
                    indent=2,
                )
            if url:
                cfg = self.mcp_catalog.install_remote_url(
                    name=name, url=url, auth_secret_key=auth_secret_key
                )
                ok, msg = await self.mcp_manager.connect_server(cfg.name)
                return json.dumps(
                    {"name": cfg.name, "transport": cfg.transport, "connected": ok, "status": msg},
                    indent=2,
                )
            return "Provide catalog_id, url, or mcp_json."

        async def _mcp_search_tools_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            query = str(args.get("query", "")).strip()
            limit = int(args.get("limit", 12))
            hits = self.mcp_manager.search_tools(query=query, limit=limit)
            return json.dumps(
                [
                    {
                        "server": t.server_name,
                        "tool": t.name,
                        "description": t.description,
                        "input_schema": t.input_schema,
                    }
                    for t in hits
                ],
                indent=2,
            )

        async def _connector_list_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            return json.dumps(self.connectors.list_connectors(), indent=2)

        async def _connector_call_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            cname = str(args.get("connector_name", "")).strip()
            action = str(args.get("action", "")).strip()
            params = args.get("params") or {}
            res = await self.connectors.call_connector(cname, action, params)
            return json.dumps(res, indent=2)

        async def _mcp_call_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            server = str(args.get("server_name", "")).strip()
            tool = str(args.get("tool_name", "")).strip()
            tool_args = args.get("arguments") or {}
            if server == "box":
                return await _box_tool_handler({"tool_name": tool, "arguments": tool_args}, ctx)
            res = await self.mcp_manager.call_tool(server, tool, tool_args)
            wrapped = PermissionManager.wrap_untrusted_data(
                f"mcp:{server}:{tool}", res.get("output", "")
            )
            return json.dumps(
                {"server": server, "tool": tool, "is_error": res["is_error"], "output": wrapped},
                indent=2,
            )

        async def _box_status_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            return json.dumps(self.box.status_dict(), indent=2)

        async def _box_tool_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            tool = str(args.get("tool_name", "")).strip()
            tool_args = args.get("arguments") or {}
            agent = ctx.call_stack[-1] if ctx.call_stack else "stark"
            if not self.box.is_connected():
                ok, msg = await self.box.connect()
                if not ok:
                    return f"Box unavailable: {msg}"

            # Require owner approval for sensitive external Box commands if they look destructive/external
            cmd_preview = json.dumps(tool_args, default=str)
            level, reason = PermissionManager.check_command_safety(cmd_preview)
            if level.value == "blocked":
                return f"Box tool call blocked by safety policy: {reason}"

            res = await self.box.invoke_tool(
                tool_name=tool,
                arguments=tool_args,
                task_id=ctx.task_id,
                agent_name=agent,
            )
            # Mark non-idempotent checkpoint if Box performed an external action
            self.tasks.save_checkpoint(
                task_id=ctx.task_id,
                step_index=len(self.tasks.get_task(ctx.task_id).steps if self.tasks.get_task(ctx.task_id) else []) + 1,
                agent_name=agent,
                state={"box_tool": tool, "args": tool_args},
                idempotent=False,
                external_action_completed=True,
            )
            wrapped = PermissionManager.wrap_untrusted_data(
                f"box:{tool}", res.get("output", "")
            )
            return json.dumps(
                {"tool": tool, "is_error": res["is_error"], "output": wrapped},
                indent=2,
            )

        async def _request_approval_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            op_type = str(args.get("operation_type", "irreversible_operation")).strip()
            if op_type not in SENSITIVE_OPERATION_CATEGORIES:
                op_type = "irreversible_operation"
            desc = str(args.get("description", "Sensitive operation requires owner approval."))
            agent = ctx.call_stack[-1] if ctx.call_stack else "jarvis"
            self.tasks.update_status(
                ctx.task_id, TaskStatus.PAUSED, approval_required=True
            )
            approved, req = await self.permissions.request_approval(
                task_id=ctx.task_id,
                agent_name=agent,
                operation_type=op_type,
                description=desc,
                payload=args.get("payload") or {},
            )
            if not self.tasks.is_cancelled(ctx.task_id):
                self.tasks.update_status(
                    ctx.task_id, TaskStatus.RUNNING, approval_required=False
                )
            return json.dumps(
                {
                    "approval_id": req.approval_id,
                    "approved": approved,
                    "status": req.status,
                }
            )

        bindings = [
            ToolBinding(
                definition=ToolDefinition(
                    name="delegate_to_agent",
                    description="Delegate a sub-task to a specialist agent (stark, friday, or bond) and receive a structured result.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "target_agent": {
                                "type": "string",
                                "enum": ["stark", "friday", "bond"],
                                "description": "Specialist agent name.",
                            },
                            "instruction": {
                                "type": "string",
                                "description": "Clear, specific sub-task instruction.",
                            },
                        },
                        "required": ["target_agent", "instruction"],
                    },
                ),
                handler=_delegate_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="web_search",
                    description="Search the live web and return titled results with exact source URLs.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "query": {"type": "string"},
                            "max_results": {"type": "integer", "default": 5},
                        },
                        "required": ["query"],
                    },
                ),
                handler=_web_search_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="fetch_webpage",
                    description="Retrieve and extract readable text from an HTTP/HTTPS URL.",
                    parameters_schema={
                        "type": "object",
                        "properties": {"url": {"type": "string"}},
                        "required": ["url"],
                    },
                ),
                handler=_fetch_page_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="python_exec",
                    description="Execute Python code inside the agent's isolated workspace (no access to host secrets).",
                    parameters_schema={
                        "type": "object",
                        "properties": {"code": {"type": "string"}},
                        "required": ["code"],
                    },
                ),
                handler=_python_exec_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="shell_exec",
                    description="Execute an allowlisted workspace shell command (or request approval for sensitive commands).",
                    parameters_schema={
                        "type": "object",
                        "properties": {"command": {"type": "string"}},
                        "required": ["command"],
                    },
                ),
                handler=_shell_exec_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="file_list",
                    description="List uploaded and generated files stored on persistent Drive storage.",
                    parameters_schema={"type": "object", "properties": {}},
                ),
                handler=_file_list_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="file_read",
                    description="Read and extract text/data from PDF, DOCX, TXT, MD, CSV, or XLSX files.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "filename": {"type": "string"},
                            "bucket": {
                                "type": "string",
                                "enum": ["uploads", "generated"],
                                "default": "uploads",
                            },
                        },
                        "required": ["filename"],
                    },
                ),
                handler=_file_read_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="file_write",
                    description="Save a generated report or document (.md, .txt, .docx, .csv, .xlsx) to persistent generated/ storage.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "filename": {"type": "string"},
                            "content": {"type": "string"},
                            "format": {"type": "string"},
                        },
                        "required": ["filename", "content"],
                    },
                ),
                handler=_file_write_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="load_skill",
                    description="Load full instructions from an installed SKILL.md by name.",
                    parameters_schema={
                        "type": "object",
                        "properties": {"skill_name": {"type": "string"}},
                        "required": ["skill_name"],
                    },
                ),
                handler=_load_skill_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="memory_search",
                    description="Search persistent SQLite memories (agent, project, decisions, preferences).",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "query": {"type": "string"},
                            "limit": {"type": "integer", "default": 6},
                        },
                        "required": ["query"],
                    },
                ),
                handler=_memory_search_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="memory_store",
                    description="Save an important durable fact, project memory, user preference, or decision.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "category": {
                                "type": "string",
                                "enum": ["agent", "project", "decision", "preference"],
                            },
                            "topic": {"type": "string"},
                            "content": {"type": "string"},
                            "importance": {"type": "integer", "default": 5},
                            "rationale": {"type": "string"},
                        },
                        "required": ["category", "topic", "content"],
                    },
                ),
                handler=_memory_store_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="mcp_list_tools",
                    description="List connected MCP servers and their dynamically discovered tools.",
                    parameters_schema={"type": "object", "properties": {}},
                ),
                handler=_mcp_list_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="mcp_registry_search",
                    description="Search built-in MCP catalog + global Official MCP Registry and Smithery for any MCP server.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "query": {"type": "string"},
                            "limit": {"type": "integer", "default": 6},
                        },
                        "required": ["query"],
                    },
                ),
                handler=_mcp_registry_search_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="mcp_install_or_connect",
                    description="Install and connect an MCP server by catalog_id, remote HTTP/SSE url, or mcpServers JSON.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "catalog_id": {"type": "string"},
                            "name": {"type": "string"},
                            "url": {"type": "string"},
                            "auth_secret_key": {"type": "string"},
                            "mcp_json": {"type": "string"},
                        },
                    },
                ),
                handler=_mcp_install_or_connect_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="mcp_search_tools",
                    description="Two-stage discovery: search tools and schemas across all connected MCP servers by keyword.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "query": {"type": "string"},
                            "limit": {"type": "integer", "default": 12},
                        },
                        "required": ["query"],
                    },
                ),
                handler=_mcp_search_tools_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="connector_list",
                    description="List all direct API/Webhook connectors (GitHub, Notion, Slack, Airtable, Google Workspace, custom) and their auth status.",
                    parameters_schema={"type": "object", "properties": {}},
                ),
                handler=_connector_list_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="connector_call",
                    description="Invoke an action on a configured REST/Webhook connector.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "connector_name": {"type": "string"},
                            "action": {"type": "string"},
                            "params": {"type": "object"},
                        },
                        "required": ["connector_name", "action"],
                    },
                ),
                handler=_connector_call_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="mcp_call_tool",
                    description="Invoke a dynamically discovered tool on any connected MCP server.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "server_name": {"type": "string"},
                            "tool_name": {"type": "string"},
                            "arguments": {"type": "object"},
                        },
                        "required": ["server_name", "tool_name"],
                    },
                ),
                handler=_mcp_call_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="box_status",
                    description="Inspect Simular Box connection state, discovered tools, and lock status.",
                    parameters_schema={"type": "object", "properties": {}},
                ),
                handler=_box_status_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="box_tool",
                    description="Invoke a dynamically discovered Simular Box cloud desktop tool under task-level lock.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "tool_name": {"type": "string"},
                            "arguments": {"type": "object"},
                        },
                        "required": ["tool_name"],
                    },
                ),
                handler=_box_tool_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="request_approval",
                    description="Pause and request explicit owner approval before external messages, publishing, purchases, deletes, or sensitive changes.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "operation_type": {
                                "type": "string",
                                "enum": sorted(SENSITIVE_OPERATION_CATEGORIES),
                            },
                            "description": {"type": "string"},
                            "payload": {"type": "object"},
                        },
                        "required": ["operation_type", "description"],
                    },
                ),
                handler=_request_approval_handler,
            ),
        ]
        return {b.definition.name: b for b in bindings}

    async def delegate(
        self,
        from_agent: str,
        to_agent: str,
        instruction: str,
        ctx: ExecutionContext,
    ) -> AgentExecutionResult:
        """Explicitly delegate work to another agent with loop, depth, call-count, and timeout guards."""
        target = to_agent.lower().strip()
        if target not in self.agents:
            return AgentExecutionResult(
                agent_name=target,
                task_id=ctx.task_id,
                success=False,
                summary=f"Unknown agent '{to_agent}'.",
                error=f"Unknown agent '{to_agent}'.",
            )

        if target in ctx.call_stack:
            msg = (
                f"Circular delegation blocked: {' -> '.join(ctx.call_stack)} -> {target}."
            )
            self.tasks.add_step(ctx.task_id, from_agent, "delegation_blocked", msg)
            return AgentExecutionResult(
                agent_name=target,
                task_id=ctx.task_id,
                success=False,
                summary=msg,
                error=msg,
            )

        next_depth = ctx.delegation_depth + 1
        if next_depth > self.settings.max_delegation_depth:
            msg = f"Maximum delegation depth ({self.settings.max_delegation_depth}) exceeded."
            self.tasks.add_step(ctx.task_id, from_agent, "delegation_blocked", msg)
            return AgentExecutionResult(
                agent_name=target,
                task_id=ctx.task_id,
                success=False,
                summary=msg,
                error=msg,
            )

        if ctx.agent_call_count >= self.settings.max_agent_calls_per_task:
            msg = f"Maximum agent calls per task ({self.settings.max_agent_calls_per_task}) reached."
            self.tasks.add_step(ctx.task_id, from_agent, "delegation_blocked", msg)
            return AgentExecutionResult(
                agent_name=target,
                task_id=ctx.task_id,
                success=False,
                summary=msg,
                error=msg,
            )

        ctx.agent_call_count += 1
        self.tasks.add_step(
            ctx.task_id,
            from_agent,
            f"delegate->{target}",
            instruction[:400],
            delegated_to=target,
        )
        if ctx.progress_callback:
            await ctx.progress_callback(
                f"{from_agent.upper()} delegated to {target.upper()}"
            )

        child_ctx = ExecutionContext(
            task_id=ctx.task_id,
            session_id=f"{ctx.session_id}:{target}",
            user_id=ctx.user_id,
            delegation_depth=next_depth,
            call_stack=[*ctx.call_stack, target],
            agent_call_count=ctx.agent_call_count,
            artifacts=ctx.artifacts,
            sources=ctx.sources,
            progress_callback=ctx.progress_callback,
        )

        try:
            res = await asyncio.wait_for(
                self.agents[target].run(
                    instruction=instruction,
                    ctx=child_ctx,
                    record_conversation=False,
                ),
                timeout=self.settings.task_timeout_seconds,
            )
            ctx.agent_call_count = child_ctx.agent_call_count
            task_rec = self.tasks.get_task(ctx.task_id)
            step_idx = len(task_rec.steps) if task_rec else 1
            self.tasks.save_checkpoint(
                task_id=ctx.task_id,
                step_index=step_idx,
                agent_name=target,
                state={
                    "delegated_from": from_agent,
                    "success": res.success,
                    "summary": res.summary[:1000],
                },
                idempotent=True,
                external_action_completed=False,
            )
            return res
        except asyncio.TimeoutError:
            msg = f"Delegated execution to {target.upper()} timed out."
            return AgentExecutionResult(
                agent_name=target,
                task_id=ctx.task_id,
                success=False,
                summary=msg,
                error=msg,
            )

    async def execute_task(
        self,
        instruction: str,
        agent_name: str = "jarvis",
        user_id: int | None = None,
        session_id: str = "telegram_main",
        progress_callback: Callable[[str], Awaitable[None]] | None = None,
    ) -> tuple[TaskRecord, AgentExecutionResult]:
        """Create and run a tracked task for the chosen agent."""
        target = agent_name.lower().strip()
        if target not in self.agents:
            raise ValueError(f"Unknown agent '{agent_name}'.")

        task = self.tasks.create_task(
            user_instruction=instruction,
            assigned_agent=target,
            budget_limit=self.settings.default_task_token_budget,
        )
        self.tasks.update_status(task.task_id, TaskStatus.RUNNING)
        ctx = ExecutionContext(
            task_id=task.task_id,
            session_id=session_id,
            user_id=user_id,
            delegation_depth=0,
            call_stack=[target],
            agent_call_count=1,
            progress_callback=progress_callback,
        )

        coro = asyncio.wait_for(
            self.agents[target].run(instruction=instruction, ctx=ctx),
            timeout=self.settings.task_timeout_seconds,
        )
        async_task = asyncio.create_task(coro)
        self.tasks.register_asyncio_task(task.task_id, async_task)

        try:
            result = await async_task
            if self.tasks.is_cancelled(task.task_id):
                final_task = self.tasks.get_task(task.task_id) or task
                return final_task, result
            status = TaskStatus.COMPLETED if result.success else TaskStatus.FAILED
            final_task = (
                self.tasks.update_status(
                    task.task_id,
                    status,
                    error=result.error,
                    results={
                        "summary": result.summary,
                        "sources": result.sources,
                        "artifacts": result.artifacts,
                        "fallback_notices": result.fallback_notices,
                    },
                )
                or task
            )
            return final_task, result
        except asyncio.CancelledError:
            self.tasks.update_status(task.task_id, TaskStatus.CANCELLED)
            cancelled_res = AgentExecutionResult(
                agent_name=target,
                task_id=task.task_id,
                success=False,
                summary="Task was cancelled.",
                error="Cancelled",
            )
            return self.tasks.get_task(task.task_id) or task, cancelled_res
        except asyncio.TimeoutError:
            err = f"Task timed out after {self.settings.task_timeout_seconds}s."
            self.tasks.update_status(task.task_id, TaskStatus.FAILED, error=err)
            return (
                self.tasks.get_task(task.task_id) or task,
                AgentExecutionResult(
                    agent_name=target,
                    task_id=task.task_id,
                    success=False,
                    summary=err,
                    error=err,
                ),
            )

    async def run_team_task(
        self,
        objective: str,
        user_id: int | None = None,
        session_id: str = "telegram_team",
        progress_callback: Callable[[str], Awaitable[None]] | None = None,
    ) -> tuple[TaskRecord, AgentExecutionResult]:
        """Run the structured multi-agent team pipeline: Jarvis -> Friday -> Bond -> Stark -> Jarvis."""
        task = self.tasks.create_task(
            user_instruction=f"[TEAM] {objective}",
            assigned_agent="jarvis",
            budget_limit=self.settings.default_task_token_budget,
        )
        self.tasks.update_status(task.task_id, TaskStatus.RUNNING)
        ctx = ExecutionContext(
            task_id=task.task_id,
            session_id=session_id,
            user_id=user_id,
            delegation_depth=0,
            call_stack=["jarvis"],
            agent_call_count=1,
            progress_callback=progress_callback,
        )

        async def _pipeline() -> AgentExecutionResult:
            total_usage = TokenUsage()
            fallbacks: list[str] = []

            if progress_callback:
                await progress_callback("1/4 FRIDAY researching market & sources")
            friday_res = await self.delegate(
                "jarvis",
                "friday",
                f"Research the following objective, gather verifiable facts and URLs, and note any gaps:\n{objective}",
                ctx,
            )
            total_usage = total_usage + friday_res.token_usage
            fallbacks.extend(friday_res.fallback_notices)

            if self.tasks.is_cancelled(task.task_id):
                raise asyncio.CancelledError()

            if progress_callback:
                await progress_callback("2/4 BOND evaluating commercial viability & strategy")
            bond_res = await self.delegate(
                "jarvis",
                "bond",
                (
                    f"Evaluate commercial viability, revenue model, risks, and market economics for:\n{objective}\n\n"
                    f"Research findings from Friday:\n{friday_res.summary}"
                ),
                ctx,
            )
            total_usage = total_usage + bond_res.token_usage
            fallbacks.extend(bond_res.fallback_notices)

            if self.tasks.is_cancelled(task.task_id):
                raise asyncio.CancelledError()

            if progress_callback:
                await progress_callback("3/4 STARK reviewing technical feasibility & architecture")
            stark_res = await self.delegate(
                "jarvis",
                "stark",
                (
                    f"Review technical feasibility, architecture, implementation effort, and security risks for:\n{objective}\n\n"
                    f"Research findings:\n{friday_res.summary}\n\n"
                    f"Commercial plan:\n{bond_res.summary}"
                ),
                ctx,
            )
            total_usage = total_usage + stark_res.token_usage
            fallbacks.extend(stark_res.fallback_notices)

            if self.tasks.is_cancelled(task.task_id):
                raise asyncio.CancelledError()

            if progress_callback:
                await progress_callback("4/4 JARVIS synthesizing executive brief")
            synthesis_prompt = (
                f"Combine these specialist reports for the owner's objective:\n{objective}\n\n"
                f"=== FRIDAY (Research) ===\n{friday_res.summary}\n\n"
                f"=== BOND (Business & Finance) ===\n{bond_res.summary}\n\n"
                f"=== STARK (Engineering & CTO) ===\n{stark_res.summary}\n\n"
                "Provide a concise, unified executive synthesis with clear next steps, risks, and cited sources."
            )
            jarvis_res = await self.agents["jarvis"].run(
                instruction=synthesis_prompt,
                ctx=ctx,
                record_conversation=True,
            )
            total_usage = total_usage + jarvis_res.token_usage
            fallbacks.extend(jarvis_res.fallback_notices)
            jarvis_res.token_usage = total_usage
            jarvis_res.fallback_notices = list(dict.fromkeys(fallbacks))
            jarvis_res.data = {
                "friday": friday_res.summary,
                "bond": bond_res.summary,
                "stark": stark_res.summary,
            }
            return jarvis_res

        async_task = asyncio.create_task(
            asyncio.wait_for(_pipeline(), timeout=self.settings.task_timeout_seconds)
        )
        self.tasks.register_asyncio_task(task.task_id, async_task)
        try:
            result = await async_task
            status = TaskStatus.COMPLETED if result.success else TaskStatus.FAILED
            final_task = (
                self.tasks.update_status(
                    task.task_id,
                    status,
                    error=result.error,
                    results={
                        "summary": result.summary,
                        "sources": result.sources,
                        "artifacts": result.artifacts,
                        "fallback_notices": result.fallback_notices,
                    },
                )
                or task
            )
            return final_task, result
        except asyncio.CancelledError:
            self.tasks.update_status(task.task_id, TaskStatus.CANCELLED)
            return (
                self.tasks.get_task(task.task_id) or task,
                AgentExecutionResult(
                    agent_name="jarvis",
                    task_id=task.task_id,
                    success=False,
                    summary="Team task cancelled.",
                    error="Cancelled",
                ),
            )
        except Exception as exc:
            safe_err = self.secrets.redact(str(exc))
            self.tasks.update_status(task.task_id, TaskStatus.FAILED, error=safe_err)
            return (
                self.tasks.get_task(task.task_id) or task,
                AgentExecutionResult(
                    agent_name="jarvis",
                    task_id=task.task_id,
                    success=False,
                    summary=f"Team task failed: {safe_err}",
                    error=safe_err,
                ),
            )
