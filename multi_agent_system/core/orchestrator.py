"""Central Orchestrator wiring ManagerAgent, DynamicAgent Registry/Factory, Cortex Memory, Collaboration, AI Discovery, MCP/Box, and Task Lifecycle."""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
from typing import Any, Awaitable, Callable

from multi_agent_system.agents import (
    AgentExecutionResult,
    BaseAgent,
    DynamicAgent,
    ExecutionContext,
    ManagerAgent,
    ToolBinding,
)
from multi_agent_system.agents.base_agent import parse_model_policy
from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.agent_factory import AgentFactory
from multi_agent_system.core.agent_registry import AgentRegistry
from multi_agent_system.core.ai_discovery import AIDiscoveryService
from multi_agent_system.core.checkpoint_client import TaskPersistenceClient
from multi_agent_system.core.collaboration import CollaborationEngine
from multi_agent_system.core.connector_tools import ConnectorGatewayClient
from multi_agent_system.core.content_studio import ContentStudio
from multi_agent_system.core.expert_teams import (
    ExpertTeamManager,
    ExpertTeamPackage,
)
from multi_agent_system.core.model_gateway import ModelGateway
from multi_agent_system.core.permissions import (
    SENSITIVE_OPERATION_CATEGORIES,
    PermissionManager,
)
from multi_agent_system.core.scheduler import BackgroundScheduler
from multi_agent_system.core.security_audit import SecurityAuditLogger
from multi_agent_system.core.self_improvement import SelfImprovementEngine
from multi_agent_system.core.specialist_teams import SpecialistTaskExecutor
from multi_agent_system.core.task_manager import TaskManager, TaskRecord, TaskStatus
from multi_agent_system.core.user_twin_context import UserTwinContext, UserTwinContextClient
from multi_agent_system.execution.sandbox import DisabledExecutionRunner
from multi_agent_system.files.file_manager import FileManager
from multi_agent_system.integrations.bot_factory import TelegramBotFactory
from multi_agent_system.integrations.box_mcp import BoxMCPIntegration
from multi_agent_system.integrations.connectors import ConnectorManager
from multi_agent_system.integrations.mcp_catalog import MCPCatalog
from multi_agent_system.integrations.mcp_manager import MCPManager
from multi_agent_system.integrations.web_research import WebResearchAdapter
from multi_agent_system.memory.cortex_memory import CortexMemoryEngine, slugify
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.memory.memory_manager import SQLiteMemoryManager
from multi_agent_system.providers.base import TokenUsage, ToolDefinition
from multi_agent_system.skills.skill_manager import SkillManager

logger = logging.getLogger(__name__)


def _accepts_kwarg(target: Any, name: str) -> bool:
    try:
        params = inspect.signature(target).parameters
        if name in params:
            return True
        return any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
    except (TypeError, ValueError):
        return False


class Orchestrator:
    """Coordinates the autonomous AI organisation under the Central Manager Agent."""

    def __init__(
        self,
        settings: SystemSettings,
        secrets: SecretManager,
        db: DatabaseManager,
        gateway: ModelGateway | None = None,
        twin_context_client: UserTwinContextClient | None = None,
        connector_gateway_client: ConnectorGatewayClient | None = None,
        task_persistence_client: TaskPersistenceClient | None = None,
    ) -> None:
        self.settings = settings
        self.secrets = secrets
        self.db = db
        self.secrets.load_vault_secrets(db)
        self.twin_context_client = twin_context_client or UserTwinContextClient.from_env()
        self.connector_gateway_client = (
            connector_gateway_client
            if connector_gateway_client is not None
            else ConnectorGatewayClient.from_env()
        )
        self.task_persistence_client = (
            task_persistence_client
            if task_persistence_client is not None
            else TaskPersistenceClient.from_env()
        )

        self.memory = SQLiteMemoryManager(db=db, secrets=secrets)
        self.cortex = CortexMemoryEngine(settings=settings, db=db, secrets=secrets)
        self.audit = SecurityAuditLogger(db=db, secrets=secrets)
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
        self.execution_runner = DisabledExecutionRunner(
            db=db, secrets=secrets, audit=self.audit
        )
        self.python_runner = self.execution_runner
        self.shell_runner = self.execution_runner

        self.registry = AgentRegistry(db=db)
        self.factory = AgentFactory(
            registry=self.registry, skills=self.skills, cortex_memory=self.cortex
        )
        self.bot_factory = TelegramBotFactory(
            settings=settings, secrets=secrets, db=db, orchestrator=self
        )
        self.discovery = AIDiscoveryService(
            db=db,
            secrets=secrets,
            gateway=self.gateway,
            web_research=self.web_research,
            permissions=self.permissions,
            forward_callback=self.bot_factory.forward_to_subscribers,
        )
        self.scheduler = BackgroundScheduler(
            settings=settings,
            db=db,
            discovery=self.discovery,
            cortex=self.cortex,
        )
        self.self_improvement = SelfImprovementEngine(
            db=db,
            skills=self.skills,
            execution_runner=self.execution_runner,
            permissions=self.permissions,
            audit=self.audit,
        )
        self.content = ContentStudio(
            settings=settings,
            db=db,
            permissions=self.permissions,
            connectors=self.connectors,
            audit=self.audit,
        )

        self.tool_registry = self._build_tool_registry()
        manager_kwargs: dict[str, Any] = {
            "gateway": self.gateway,
            "memory": self.memory,
            "skills": self.skills,
            "tasks": self.tasks,
            "permissions": self.permissions,
            "tool_registry": self.tool_registry,
            "cortex_memory": self.cortex,
            "twin_context_client": self.twin_context_client,
        }
        if _accepts_kwarg(ManagerAgent.__init__, "connector_gateway_client"):
            manager_kwargs["connector_gateway_client"] = self.connector_gateway_client
        self.manager = ManagerAgent(**manager_kwargs)
        self.self_improvement.load_active_generated_tools(
            self.tool_registry, self.manager.permitted_tool_names
        )
        self.agents: dict[str, BaseAgent] = {"manager": self.manager}
        self.collaboration = CollaborationEngine(
            settings=settings,
            db=db,
            registry=self.registry,
            cortex=self.cortex,
            invoke_agent_fn=self._invoke_any_agent,
        )
        self.expert_teams = ExpertTeamManager(
            settings=settings,
            db=db,
            registry=self.registry,
            skills=self.skills,
            collaboration=self.collaboration,
            invoke_agent_fn=self._invoke_any_agent,
        )
        self.specialist_executor = SpecialistTaskExecutor(self)

    def get_agent(self, agent_id: str) -> BaseAgent | None:
        """Return ManagerAgent or dynamically construct an active DynamicAgent from SQLite."""
        key = agent_id.lower().strip()
        if key == "manager":
            return self.manager
        spec = self.registry.get_agent(key)
        if spec is None or spec.status == "retired":
            return None
        dynamic_kwargs: dict[str, Any] = {
            "spec": spec,
            "gateway": self.gateway,
            "memory": self.memory,
            "skills": self.skills,
            "tasks": self.tasks,
            "permissions": self.permissions,
            "tool_registry": self.tool_registry,
            "cortex_memory": self.cortex,
            "twin_context_client": self.twin_context_client,
        }
        if _accepts_kwarg(DynamicAgent.__init__, "connector_gateway_client"):
            dynamic_kwargs["connector_gateway_client"] = self.connector_gateway_client
        worker = DynamicAgent(**dynamic_kwargs)
        self.agents[spec.agent_id] = worker
        return worker

    async def _invoke_any_agent(
        self, agent_id: str, instruction: str, ctx: ExecutionContext
    ) -> AgentExecutionResult:
        worker = self.get_agent(agent_id)
        if worker is None:
            return AgentExecutionResult(
                agent_name=agent_id,
                task_id=ctx.task_id,
                success=False,
                summary=f"Agent '{agent_id}' is not registered or is retired.",
                error="Agent not found",
            )
        return await worker.run(
            instruction=instruction,
            ctx=ctx,
            record_conversation=(agent_id == "manager"),
        )

    def _build_tool_registry(self) -> dict[str, ToolBinding]:
        """Register all organisational, memory, collaboration, MCP, connector, and execution tools."""

        async def _assemble_team_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            objective = str(args.get("objective", "")).strip()
            proj = str(args.get("project_slug") or "").strip() or None
            custom_roles = args.get("custom_roles")
            team = self.factory.assemble_team_for_objective(
                objective=objective, project_slug=proj, custom_roles=custom_roles
            )
            if team:
                ctx.project_slug = team[0].project_slug
            return json.dumps(
                {
                    "project_slug": team[0].project_slug if team else (proj or "general"),
                    "team_size": len(team),
                    "agents": [
                        {
                            "agent_id": a.agent_id,
                            "name": a.name,
                            "role": a.role,
                            "department": a.department,
                            "assigned_skills": a.assigned_skills,
                            "allowed_tools": a.allowed_tools,
                        }
                        for a in team
                    ],
                },
                indent=2,
            )

        async def _create_agent_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            spec = self.factory.create_specialist(
                role=str(args.get("role", "Specialist")).strip(),
                department=str(args.get("department", "research")).strip(),
                responsibility=str(args.get("responsibility", "")).strip(),
                objective=str(args.get("objective", "")).strip(),
                project_slug=str(args.get("project_slug") or ctx.project_slug or "general"),
                name=args.get("name"),
                agent_id=args.get("agent_id"),
                extra_tools=args.get("extra_tools"),
                extra_skills=args.get("extra_skills"),
                custom_instructions=args.get("custom_instructions"),
            )
            return json.dumps(
                {
                    "agent_id": spec.agent_id,
                    "role": spec.role,
                    "department": spec.department,
                    "assigned_skills": spec.assigned_skills,
                    "allowed_tools": spec.allowed_tools,
                    "project_slug": spec.project_slug,
                },
                indent=2,
            )

        async def _manage_agent_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            aid = str(args.get("agent_id", "")).strip()
            action = str(args.get("action", "status")).lower().strip()
            if action == "retire":
                spec = self.registry.retire_agent(aid)
                self.agents.pop(aid, None)
            elif action == "reactivate":
                spec = self.registry.reactivate_agent(aid)
            elif action == "modify":
                spec = self.registry.modify_agent(
                    aid,
                    instructions=args.get("instructions"),
                    responsibility=args.get("responsibility"),
                    add_skills=args.get("add_skills"),
                    remove_skills=args.get("remove_skills"),
                    grant_tools=args.get("grant_tools"),
                    revoke_tools=args.get("revoke_tools"),
                )
            else:
                spec = self.registry.get_agent(aid)
            if not spec:
                return f"Agent '{aid}' not found."
            return json.dumps(
                {
                    "agent_id": spec.agent_id,
                    "role": spec.role,
                    "status": spec.status,
                    "assigned_skills": spec.assigned_skills,
                    "allowed_tools": spec.allowed_tools,
                },
                indent=2,
            )

        async def _list_org_agents_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            proj = args.get("project_slug")
            status = args.get("status")
            specs = self.registry.list_agents(project_slug=proj, status=status)
            return json.dumps(
                [
                    {
                        "agent_id": s.agent_id,
                        "name": s.name,
                        "role": s.role,
                        "department": s.department,
                        "project_slug": s.project_slug,
                        "status": s.status,
                        "assigned_skills": s.assigned_skills,
                    }
                    for s in specs
                ],
                indent=2,
            )

        async def _delegate_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            target = str(args.get("target_agent", "")).lower().strip()
            sub_task = str(args.get("instruction", "")).strip()
            from_agent = ctx.call_stack[-1] if ctx.call_stack else "manager"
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

        async def _convene_meeting_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            topic = str(args.get("topic", "")).strip()
            participants = [str(p) for p in (args.get("participants") or [])]
            proj = str(args.get("project_slug") or ctx.project_slug or "general")
            rounds = int(args.get("max_rounds", 3))
            summary = await self.collaboration.convene_meeting(
                topic=topic,
                participant_ids=participants,
                ctx=ctx,
                project_slug=proj,
                max_rounds=rounds,
            )
            return json.dumps(
                {
                    "meeting_id": summary.meeting_id,
                    "project_slug": summary.project_slug,
                    "participants": summary.participants,
                    "consensus": summary.consensus,
                    "minority_opinions": summary.minority_opinions,
                    "action_items": summary.action_items,
                    "total_tokens": summary.total_tokens,
                },
                indent=2,
            )

        async def _send_agent_msg_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            to_agent = str(args.get("to_agent", "")).strip()
            msg_type = str(args.get("message_type", "INFO_REQUEST")).strip()
            content = str(args.get("content", "")).strip()
            proj = str(args.get("project_slug") or ctx.project_slug or "general")
            from_agent = ctx.call_stack[-1] if ctx.call_stack else "manager"
            if args.get("expect_reply", True):
                res = await self.collaboration.send_and_request_reply(
                    from_agent=from_agent,
                    to_agent=to_agent,
                    message_type=msg_type,
                    content=content,
                    ctx=ctx,
                    project_slug=proj,
                )
                return json.dumps(
                    {"from": res.agent_name, "success": res.success, "reply": res.summary},
                    indent=2,
                )
            msg = self.collaboration.post_message(
                from_agent=from_agent,
                to_agent=to_agent,
                message_type=msg_type,
                content=content,
                project_slug=proj,
                task_id=ctx.task_id,
                depth=ctx.delegation_depth + 1,
            )
            return json.dumps({"message_id": msg.message_id, "status": "posted"}, indent=2)

        async def _project_progress_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            proj = str(args.get("project_slug") or ctx.project_slug or "").strip()
            agents = self.registry.list_agents(project_slug=slugify(proj) if proj else None)
            tasks = self.tasks.list_tasks(limit=12)
            proj_md = self.cortex.get_project_memory(proj) if proj else ""
            msgs = self.collaboration.get_messages(project_slug=proj or None, limit=10)
            return json.dumps(
                {
                    "project_slug": proj or "all",
                    "agents": [
                        {"agent_id": a.agent_id, "role": a.role, "status": a.status}
                        for a in agents
                    ],
                    "recent_tasks": [
                        {
                            "task_id": t.task_id,
                            "agent": t.assigned_agent,
                            "status": t.status.value,
                            "instruction": t.user_instruction[:100],
                        }
                        for t in tasks
                    ],
                    "recent_collaboration_messages": len(msgs),
                    "project_memory_excerpt": proj_md[:2000],
                },
                indent=2,
            )

        async def _cortex_read_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            query = str(args.get("query", "")).strip()
            proj = args.get("project_slug") or ctx.project_slug
            agent = ctx.call_stack[-1] if ctx.call_stack else None
            hits = self.cortex.retrieve_relevant_context(
                query=query, project_slug=proj, agent_id=agent, max_chars=3600
            )
            return json.dumps(
                [
                    {"path": h.rel_path, "category": h.category, "title": h.title, "content": h.content}
                    for h in hits
                ],
                indent=2,
            )

        async def _cortex_write_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            target = str(args.get("target", "core")).lower().strip()
            content = str(args.get("content", "")).strip()
            if target == "user":
                self.cortex.update_user_profile(content)
                return "Updated USER.md"
            if target == "preference":
                self.cortex.set_preference(str(args.get("key", "general")), content)
                return "Updated preferences.md"
            if target == "project":
                slug = str(args.get("project_slug") or ctx.project_slug or "general")
                sec = str(args.get("section", "Progress Notes"))
                p = self.cortex.update_project_memory(slug, sec, content)
                return f"Updated project memory: {p.name}"
            if target == "decision":
                self.cortex.record_decision(
                    title=str(args.get("title", "Decision")),
                    decision=content,
                    rationale=str(args.get("rationale", "")),
                    author=ctx.call_stack[-1] if ctx.call_stack else "manager",
                    project_slug=str(args.get("project_slug") or ctx.project_slug or "general"),
                )
                return "Recorded decision in decisions.md"
            if target == "knowledge":
                p = self.cortex.write_knowledge(str(args.get("title", "notes")), content)
                return f"Saved knowledge file: {p.name}"
            self.cortex.update_core_memory(content)
            return "Updated MEMORY.md"

        async def _cortex_consolidate_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            return json.dumps(self.cortex.maintain_and_consolidate(), indent=2)

        async def _discover_free_ai_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            res = await self.discovery.run_discovery_cycle()
            return json.dumps(res, indent=2)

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
            agent = ctx.call_stack[-1] if ctx.call_stack else "manager"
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
            agent = ctx.call_stack[-1] if ctx.call_stack else "manager"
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

        async def _workspace_file_list_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            if not ctx.twin_user_id or not ctx.workspace_id:
                raise PermissionError(
                    "Tenant context (twin_user_id and workspace_id) is required."
                )
            task_filter = args.get("task_id")
            clean_tid = (
                str(task_filter).strip()
                if isinstance(task_filter, str) and task_filter.strip()
                else None
            )
            files = self.files.list_tenant_files(
                user_id=ctx.twin_user_id,
                workspace_id=ctx.workspace_id,
                task_id=clean_tid,
            )
            return json.dumps({"files": files}, indent=2)

        async def _workspace_file_read_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            if not ctx.twin_user_id or not ctx.workspace_id:
                raise PermissionError(
                    "Tenant context (twin_user_id and workspace_id) is required."
                )
            filename = str(args.get("filename", "")).strip()
            raw_task_id = args.get("task_id")
            raw_bucket = args.get("bucket")
            if isinstance(raw_task_id, str) and raw_task_id.strip():
                res = self.files.read_tenant_document(
                    user_id=ctx.twin_user_id,
                    workspace_id=ctx.workspace_id,
                    filename=filename,
                    task_id=raw_task_id.strip(),
                )
            elif isinstance(raw_bucket, str) and raw_bucket.strip():
                res = self.files.read_tenant_document(
                    user_id=ctx.twin_user_id,
                    workspace_id=ctx.workspace_id,
                    filename=filename,
                    bucket=raw_bucket.strip(),
                )
            else:
                res = None
                for attempt in (
                    {"task_id": ctx.task_id},
                    {"bucket": "generated"},
                    {"bucket": "uploads"},
                ):
                    try:
                        res = self.files.read_tenant_document(
                            user_id=ctx.twin_user_id,
                            workspace_id=ctx.workspace_id,
                            filename=filename,
                            **attempt,
                        )
                        break
                    except FileNotFoundError:
                        continue
                if res is None:
                    raise FileNotFoundError(f"File not found: {filename}")
            return (
                f"File: {res.path.name} ({res.file_type}, {res.size_bytes} bytes)\n"
                f"Metadata: {json.dumps(res.metadata)}\n\n{res.wrapped_text}"
            )

        async def _workspace_file_write_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            if not ctx.twin_user_id or not ctx.workspace_id:
                raise PermissionError(
                    "Tenant context (twin_user_id and workspace_id) is required."
                )
            filename = str(args.get("filename", "")).strip()
            content = str(args.get("content", ""))
            kind = str(args.get("kind") or "document").strip() or "document"
            ref = self.files.save_tenant_artifact(
                user_id=ctx.twin_user_id,
                workspace_id=ctx.workspace_id,
                task_id=ctx.task_id,
                filename=filename,
                content=content,
                kind=kind,
            )
            if ref["storageRef"] not in ctx.artifacts:
                ctx.artifacts.append(ref["storageRef"])
            return json.dumps(ref, indent=2)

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
            agent = ctx.call_stack[-1] if ctx.call_stack else "manager"
            if category == "preference":
                self.memory.set_preference(topic, content)
                self.cortex.set_preference(topic, content)
                return f"Stored user preference '{topic}'."
            if category == "project":
                rec_id = self.memory.add_project_memory("default", topic, content)
                self.cortex.update_project_memory(ctx.project_slug or "general", topic, content)
                return f"Stored project memory id={rec_id}."
            if category == "decision":
                rec_id = self.memory.add_decision(
                    title=topic,
                    decision=content,
                    rationale=str(args.get("rationale", "")),
                    agent_name=agent,
                    task_id=ctx.task_id,
                )
                self.cortex.record_decision(
                    title=topic,
                    decision=content,
                    rationale=str(args.get("rationale", "")),
                    author=agent,
                    project_slug=ctx.project_slug or "general",
                )
                return f"Stored decision id={rec_id}."
            rec_id = self.memory.add_agent_memory(
                agent_name=agent,
                topic=topic,
                content=content,
                importance=int(args.get("importance", 5)),
            )
            self.cortex.append_agent_note(agent, f"{topic}: {content}")
            return f"Stored agent memory id={rec_id}."

        async def _mcp_list_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            return json.dumps(self.mcp_manager.list_server_statuses(), indent=2)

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
            agent = ctx.call_stack[-1] if ctx.call_stack else "manager"
            if not self.box.is_connected():
                ok, msg = await self.box.connect()
                if not ok:
                    return f"Box unavailable: {msg}"

            cmd_preview = json.dumps(tool_args, default=str)
            level, reason = PermissionManager.check_command_safety(cmd_preview)
            if level.value == "blocked":
                self.audit.log_event(
                    event_type="box_tool_blocked",
                    actor=agent,
                    severity="warning",
                    task_id=ctx.task_id,
                    details={"tool": tool, "reason": reason},
                )
                return f"Box tool call blocked by safety policy: {reason}"

            if self.box.is_high_risk_box_action(tool, tool_args):
                approved, apr_req = await self.permissions.request_approval(
                    task_id=ctx.task_id,
                    agent_name=agent,
                    operation_type="send_external_message",
                    description=f"High-risk Simular Box action `{tool}` with args={cmd_preview[:180]}",
                    payload={"box_tool": tool, "arguments": tool_args},
                )
                if not approved:
                    self.audit.log_event(
                        event_type="box_action_rejected",
                        actor=agent,
                        severity="info",
                        task_id=ctx.task_id,
                        details={"tool": tool, "approval_id": apr_req.approval_id},
                    )
                    return f"Box action `{tool}` cancelled: owner rejected/expired approval {apr_req.approval_id}."

            res = await self.box.invoke_tool(
                tool_name=tool,
                arguments=tool_args,
                task_id=ctx.task_id,
                agent_name=agent,
            )
            for img_path in res.get("image_paths", []) or []:
                if img_path not in ctx.artifacts:
                    ctx.artifacts.append(img_path)
            t_rec = self.tasks.get_task(ctx.task_id)
            self.tasks.save_checkpoint(
                task_id=ctx.task_id,
                step_index=len(t_rec.steps if t_rec else []) + 1,
                agent_name=agent,
                state={"box_tool": tool, "args": tool_args},
                idempotent=False,
                external_action_completed=True,
            )
            wrapped = PermissionManager.wrap_untrusted_data(
                f"box:{tool}", res.get("output", "")
            )
            return json.dumps(
                {
                    "tool": tool,
                    "is_error": res["is_error"],
                    "image_paths": res.get("image_paths", []),
                    "output": wrapped,
                },
                indent=2,
            )

        async def _propose_new_skill_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            ok, msg = self.self_improvement.propose_and_install_skill(
                name=str(args.get("name", "")),
                markdown_content=str(args.get("markdown_content", "")),
                created_by=ctx.call_stack[-1] if ctx.call_stack else "manager",
            )
            return msg if ok else f"REJECTED: {msg}"

        async def _propose_python_tool_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            res = await self.self_improvement.propose_python_tool(
                name=str(args.get("name", "")),
                description=str(args.get("description", "")),
                parameters_schema=args.get("parameters_schema") or {"type": "object", "properties": {}},
                code=str(args.get("code", "")),
                test_code=str(args.get("test_code", "")),
                created_by=ctx.call_stack[-1] if ctx.call_stack else "manager",
            )
            return json.dumps(res, indent=2)

        async def _create_content_draft_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            draft = self.content.create_draft(
                platform=str(args.get("platform", "x")),
                title=str(args.get("title", "Untitled Draft")),
                body=str(args.get("body", "")),
                media_paths=list(args.get("media_paths") or []),
                connector_name=str(args.get("connector_name", "")),
                scheduled_for=args.get("scheduled_for"),
            )
            return json.dumps(draft, indent=2)

        async def _render_visual_chart_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            title = str(args.get("title", "Chart"))
            raw_data = args.get("data") or {}
            clean_data = {str(k): float(v) for k, v in raw_data.items()}
            path = self.content.render_bar_chart(title=title, data=clean_data)
            ctx.artifacts.append(str(path))
            return json.dumps({"chart_path": str(path)}, indent=2)

        async def _queue_content_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            req = self.content.queue_for_approval(
                draft_id=str(args.get("draft_id", "")),
                connector_name=str(args.get("connector_name", "")),
            )
            return json.dumps(
                {"approval_id": req.approval_id, "status": req.status, "description": req.description},
                indent=2,
            )

        async def _request_approval_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            op_type = str(args.get("operation_type", "irreversible_operation")).strip()
            if op_type not in SENSITIVE_OPERATION_CATEGORIES:
                op_type = "irreversible_operation"
            desc = str(args.get("description", "Sensitive operation requires owner approval."))
            agent = ctx.call_stack[-1] if ctx.call_stack else "manager"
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

        async def _list_expert_teams_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            teams = self.expert_teams.list_teams()
            return json.dumps(
                {
                    "count": len(teams),
                    "teams": [
                        {
                            "team_id": t.team_id,
                            "display_name": t.display_name,
                            "category_id": t.category_id,
                            "description": t.description,
                            "lead_agent_id": t.lead_agent_id,
                            "member_count": len(t.members),
                            "workflows": [w.workflow_id for w in t.workflows],
                            "source": t.source,
                        }
                        for t in teams
                    ],
                },
                indent=2,
            )

        async def _inspect_expert_team_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            tid = str(args.get("team_id", "")).strip()
            pkg = self.expert_teams.get_team(tid)
            if pkg is None:
                return json.dumps({"error": f"Expert Team '{tid}' not found."})
            return json.dumps(pkg.to_dict(), indent=2)

        async def _recommend_expert_team_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            intent = str(args.get("intent", "")).strip()
            limit = int(args.get("limit") or 3)
            active_team = args.get("active_team_id")
            return json.dumps(
                self.expert_teams.recommend_teams(
                    intent=intent,
                    limit=limit,
                    active_team_id=str(active_team) if active_team else None,
                ),
                indent=2,
            )

        async def _run_expert_team_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            tid = str(args.get("team_id", "")).strip()
            objective = str(args.get("objective", "")).strip()
            wf_id = args.get("workflow_id")
            proj = args.get("project_slug")
            allow_fast = bool(args.get("allow_fast_path", True))
            try:
                run_res = await self.expert_teams.run_team_workflow(
                    team_id=tid,
                    objective=objective,
                    ctx=ctx,
                    workflow_id=str(wf_id) if wf_id else None,
                    project_slug=str(proj) if proj else None,
                    allow_fast_path=allow_fast,
                )
            except Exception as exc:
                return json.dumps({"success": False, "error": str(exc)})
            return json.dumps(
                {
                    "run_id": run_res.run_id,
                    "team_id": run_res.team_id,
                    "workflow_id": run_res.workflow_id,
                    "fast_path_member": run_res.fast_path_member,
                    "project_slug": run_res.project_slug,
                    "success": run_res.success,
                    "total_tokens": run_res.total_tokens,
                    "errors": run_res.errors,
                    "final_summary": run_res.final_summary,
                },
                indent=2,
            )

        async def _create_expert_team_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            raw_pkg = args.get("package") or args
            if not isinstance(raw_pkg, dict):
                return json.dumps({"success": False, "error": "package must be an object."})
            try:
                pkg = ExpertTeamPackage.from_dict(raw_pkg)
                export_disk = bool(args.get("export_to_disk", False))
                saved, report = self.expert_teams.create_custom_team(pkg, export_to_disk=export_disk)
            except Exception as exc:
                return json.dumps({"success": False, "error": str(exc)})
            return json.dumps(
                {
                    "success": True,
                    "team_id": saved.team_id,
                    "warnings": report.warnings,
                },
                indent=2,
            )

        bindings = [
            ToolBinding(
                definition=ToolDefinition(
                    name="assemble_project_team",
                    description="Analyze an objective's complexity and dynamically create a proportional team of specialised agents equipped with matched skills & tools.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "objective": {"type": "string"},
                            "project_slug": {"type": "string"},
                            "custom_roles": {
                                "type": "array",
                                "items": {"type": "object"},
                            },
                        },
                        "required": ["objective"],
                    },
                ),
                handler=_assemble_team_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="create_specialist_agent",
                    description="Create a single specialised agent with role, instructions, skills, tools, and memory scope.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "role": {"type": "string"},
                            "department": {
                                "type": "string",
                                "enum": ["research", "product_strategy", "engineering", "qa_security", "operations"],
                            },
                            "responsibility": {"type": "string"},
                            "objective": {"type": "string"},
                            "project_slug": {"type": "string"},
                            "name": {"type": "string"},
                        },
                        "required": ["role", "department", "responsibility", "objective"],
                    },
                ),
                handler=_create_agent_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="manage_agent",
                    description="Retire, reactivate, inspect, or modify a dynamic agent's instructions, skills, or tool permissions.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "agent_id": {"type": "string"},
                            "action": {"type": "string", "enum": ["status", "retire", "reactivate", "modify"]},
                            "instructions": {"type": "string"},
                            "responsibility": {"type": "string"},
                            "add_skills": {"type": "array", "items": {"type": "string"}},
                            "remove_skills": {"type": "array", "items": {"type": "string"}},
                            "grant_tools": {"type": "array", "items": {"type": "string"}},
                            "revoke_tools": {"type": "array", "items": {"type": "string"}},
                        },
                        "required": ["agent_id", "action"],
                    },
                ),
                handler=_manage_agent_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="list_organisation_agents",
                    description="List all dynamically created specialist agents, optionally filtered by project_slug or status.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "project_slug": {"type": "string"},
                            "status": {"type": "string"},
                        },
                    },
                ),
                handler=_list_org_agents_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="delegate_to_agent",
                    description="Delegate a sub-task to any active dynamic specialist agent by agent_id.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "target_agent": {"type": "string"},
                            "instruction": {"type": "string"},
                        },
                        "required": ["target_agent", "instruction"],
                    },
                ),
                handler=_delegate_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="convene_meeting",
                    description="Convene a structured multi-round virtual meeting where specialists propose, critique each other constructively, and build consensus.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "topic": {"type": "string"},
                            "participants": {"type": "array", "items": {"type": "string"}},
                            "project_slug": {"type": "string"},
                            "max_rounds": {"type": "integer", "default": 3},
                        },
                        "required": ["topic", "participants"],
                    },
                ),
                handler=_convene_meeting_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="send_agent_message",
                    description="Send a structured message (INFO_REQUEST, RESEARCH_FINDING, PEER_CRITIQUE, ESCALATION) to another agent or Manager.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "to_agent": {"type": "string"},
                            "message_type": {"type": "string"},
                            "content": {"type": "string"},
                            "project_slug": {"type": "string"},
                            "expect_reply": {"type": "boolean", "default": True},
                        },
                        "required": ["to_agent", "content"],
                    },
                ),
                handler=_send_agent_msg_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="get_project_progress",
                    description="Retrieve unified project status, team roster, recent tasks, collaboration messages, and project memory.",
                    parameters_schema={
                        "type": "object",
                        "properties": {"project_slug": {"type": "string"}},
                    },
                ),
                handler=_project_progress_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="memory_read",
                    description="Selectively retrieve relevant Cortex Markdown project, decision, and knowledge files.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "query": {"type": "string"},
                            "project_slug": {"type": "string"},
                        },
                        "required": ["query"],
                    },
                ),
                handler=_cortex_read_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="memory_write",
                    description="Persist important user info, preferences, project progress, decisions, or knowledge into Cortex Markdown memory.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "target": {
                                "type": "string",
                                "enum": ["core", "user", "preference", "project", "decision", "knowledge"],
                            },
                            "content": {"type": "string"},
                            "key": {"type": "string"},
                            "title": {"type": "string"},
                            "section": {"type": "string"},
                            "project_slug": {"type": "string"},
                            "rationale": {"type": "string"},
                        },
                        "required": ["target", "content"],
                    },
                ),
                handler=_cortex_write_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="memory_consolidate",
                    description="Run Cortex memory maintenance (deduplicate, enforce char ceilings, reindex).",
                    parameters_schema={"type": "object", "properties": {}},
                ),
                handler=_cortex_consolidate_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="discover_free_ai_providers",
                    description="Run the autonomous Free AI API Discovery & Testing cycle and return newly verified models/sources.",
                    parameters_schema={"type": "object", "properties": {}},
                ),
                handler=_discover_free_ai_handler,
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
                    name="fetch_page",
                    description="Retrieve and extract readable text from a public HTTP/HTTPS URL.",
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
                    name="workspace_file_list",
                    description="List tenant-isolated workspace files using logical storageRefs.",
                    parameters_schema={
                        "type": "object",
                        "properties": {"task_id": {"type": "string"}},
                    },
                ),
                handler=_workspace_file_list_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="workspace_file_read",
                    description="Read a file strictly from the authenticated tenant's isolated workspace.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "filename": {"type": "string"},
                            "bucket": {"type": "string", "enum": ["uploads", "generated"]},
                            "task_id": {"type": "string"},
                        },
                        "required": ["filename"],
                    },
                ),
                handler=_workspace_file_read_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="workspace_file_write",
                    description="Save a tenant-isolated workspace artifact and return its logical metadata reference.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "filename": {"type": "string"},
                            "content": {"type": "string"},
                            "kind": {"type": "string"},
                        },
                        "required": ["filename", "content"],
                    },
                ),
                handler=_workspace_file_write_handler,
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
                    name="propose_new_skill",
                    description="Author and validate a new SKILL.md skill (Tier-1: injection-scanned and installed immediately).",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "name": {"type": "string"},
                            "markdown_content": {"type": "string"},
                        },
                        "required": ["name", "markdown_content"],
                    },
                ),
                handler=_propose_new_skill_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="propose_python_tool",
                    description="Propose a new Python tool `def run(args: dict)` with test_code; runs AST safety scan + sandbox test and stages owner /approve.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "name": {"type": "string"},
                            "description": {"type": "string"},
                            "parameters_schema": {"type": "object"},
                            "code": {"type": "string"},
                            "test_code": {"type": "string"},
                        },
                        "required": ["name", "description", "code", "test_code"],
                    },
                ),
                handler=_propose_python_tool_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="create_content_draft",
                    description="Create a structured content draft (X, LinkedIn, YouTube, blog) saved in content_queue.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "platform": {"type": "string"},
                            "title": {"type": "string"},
                            "body": {"type": "string"},
                            "media_paths": {"type": "array", "items": {"type": "string"}},
                            "connector_name": {"type": "string"},
                        },
                        "required": ["platform", "title", "body"],
                    },
                ),
                handler=_create_content_draft_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="render_visual_chart",
                    description="Render a visual PNG bar chart saved to Drive generated/ and attached to artifacts.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "title": {"type": "string"},
                            "data": {"type": "object"},
                        },
                        "required": ["title", "data"],
                    },
                ),
                handler=_render_visual_chart_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="queue_content_for_publish",
                    description="Submit a content draft for explicit owner /approve before connector publish or export.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "draft_id": {"type": "string"},
                            "connector_name": {"type": "string"},
                        },
                        "required": ["draft_id"],
                    },
                ),
                handler=_queue_content_handler,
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
            ToolBinding(
                definition=ToolDefinition(
                    name="list_expert_teams",
                    description="List all available curated and custom WorkBuddy-style Teams of Experts and their workflows.",
                    parameters_schema={"type": "object", "properties": {}},
                ),
                handler=_list_expert_teams_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="inspect_expert_team",
                    description="Inspect the full manifest, Lead, specialist roster, SOP workflows, and direct routes of an Expert Team.",
                    parameters_schema={
                        "type": "object",
                        "properties": {"team_id": {"type": "string"}},
                        "required": ["team_id"],
                    },
                ),
                handler=_inspect_expert_team_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="recommend_expert_team",
                    description="Recommend the top 1-3 Teams of Experts matching a user objective, respecting any active team.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "intent": {"type": "string"},
                            "limit": {"type": "integer"},
                            "active_team_id": {"type": "string"},
                        },
                        "required": ["intent"],
                    },
                ),
                handler=_recommend_expert_team_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="run_expert_team",
                    description="Summon and run a curated Team of Experts using its Hub-and-Spoke phased SOP workflow or single-agent fast-path.",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "team_id": {"type": "string"},
                            "objective": {"type": "string"},
                            "workflow_id": {"type": "string"},
                            "project_slug": {"type": "string"},
                            "allow_fast_path": {"type": "boolean"},
                        },
                        "required": ["team_id", "objective"],
                    },
                ),
                handler=_run_expert_team_handler,
            ),
            ToolBinding(
                definition=ToolDefinition(
                    name="create_expert_team",
                    description="Validate and persist a new custom Team of Experts package into SQLite (and optionally disk).",
                    parameters_schema={
                        "type": "object",
                        "properties": {
                            "package": {"type": "object"},
                            "export_to_disk": {"type": "boolean"},
                        },
                        "required": ["package"],
                    },
                ),
                handler=_create_expert_team_handler,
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
        """Explicitly delegate work to any dynamic specialist or manager with loop, depth, call-count, and timeout guards."""
        target = to_agent.lower().strip()
        worker = self.get_agent(target)
        if worker is None:
            return AgentExecutionResult(
                agent_name=target,
                task_id=ctx.task_id,
                success=False,
                summary=f"Unknown or retired agent '{to_agent}'.",
                error=f"Unknown or retired agent '{to_agent}'.",
            )

        if target in ctx.call_stack:
            msg = f"Circular delegation blocked: {' -> '.join(ctx.call_stack)} -> {target}."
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
            await ctx.progress_callback(f"{from_agent} delegated to {target}")

        child_ctx = ExecutionContext(
            task_id=ctx.task_id,
            session_id=f"{ctx.session_id}:{target}",
            user_id=ctx.user_id,
            twin_user_id=ctx.twin_user_id,
            workspace_id=ctx.workspace_id,
            user_twin_context=ctx.user_twin_context,
            project_id=ctx.project_id,
            conversation_id=ctx.conversation_id,
            project_slug=ctx.project_slug,
            delegation_depth=next_depth,
            call_stack=[*ctx.call_stack, target],
            agent_call_count=ctx.agent_call_count,
            artifacts=ctx.artifacts,
            sources=ctx.sources,
            progress_callback=ctx.progress_callback,
            channel=ctx.channel,
            tool_audit_log=ctx.tool_audit_log,
            max_cost_tier=ctx.max_cost_tier,
            allowed_providers=ctx.allowed_providers,
            max_token_budget=ctx.max_token_budget,
            model_usage_events=ctx.model_usage_events,
        )

        try:
            res = await asyncio.wait_for(
                worker.run(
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
            if res.success:
                self.cortex.append_agent_note(
                    target, f"Completed delegated task: {res.summary[:160]}"
                )
            return res
        except asyncio.TimeoutError:
            msg = f"Delegated execution to {target} timed out."
            return AgentExecutionResult(
                agent_name=target,
                task_id=ctx.task_id,
                success=False,
                summary=msg,
                error=msg,
                model_usage_events=list(child_ctx.model_usage_events),
                tool_audit_log=list(child_ctx.tool_audit_log),
            )

    async def execute_task(
        self,
        instruction: str,
        agent_name: str = "manager",
        user_id: int | None = None,
        session_id: str = "telegram_main",
        project_slug: str | None = None,
        progress_callback: Callable[[str], Awaitable[None]] | None = None,
        twin_user_id: str | None = None,
        workspace_id: str | None = None,
        user_twin_context: UserTwinContext | None = None,
        channel: str = "telegram",
        model_policy: dict[str, Any] | None = None,
        project_id: str | None = None,
        conversation_id: str | None = None,
    ) -> tuple[TaskRecord, AgentExecutionResult]:
        """Create and run a tracked task routed by default through the Central Manager."""
        target = agent_name.lower().strip()
        worker = self.get_agent(target)
        if worker is None:
            raise ValueError(f"Unknown or retired agent '{agent_name}'.")

        max_cost_tier, allowed_providers, policy_max_token_budget = parse_model_policy(
            model_policy
        )
        default_budget = int(self.settings.default_task_token_budget)
        effective_token_budget = (
            min(default_budget, policy_max_token_budget)
            if policy_max_token_budget is not None
            else None
        )
        clean_project_id = (
            str(project_id).strip() or None if project_id is not None else None
        )
        clean_conversation_id = (
            str(conversation_id).strip() or None if conversation_id is not None else None
        )

        task = self.tasks.create_task(
            user_instruction=instruction,
            assigned_agent=target,
            budget_limit=effective_token_budget or default_budget,
        )
        self.tasks.update_status(task.task_id, TaskStatus.RUNNING)
        ctx = ExecutionContext(
            task_id=task.task_id,
            session_id=session_id,
            user_id=user_id,
            twin_user_id=twin_user_id,
            workspace_id=workspace_id,
            user_twin_context=user_twin_context,
            project_id=clean_project_id,
            conversation_id=clean_conversation_id,
            project_slug=project_slug,
            delegation_depth=0,
            call_stack=[target],
            agent_call_count=1,
            progress_callback=progress_callback,
            channel="web" if channel == "web" else "telegram",
            max_cost_tier=max_cost_tier,
            allowed_providers=allowed_providers,
            max_token_budget=effective_token_budget,
        )

        coro = asyncio.wait_for(
            worker.run(
                instruction=instruction,
                ctx=ctx,
                record_conversation=(target == "manager"),
            ),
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
                model_usage_events=list(ctx.model_usage_events),
                tool_audit_log=list(ctx.tool_audit_log),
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
                    model_usage_events=list(ctx.model_usage_events),
                    tool_audit_log=list(ctx.tool_audit_log),
                ),
            )

    async def run_team_task(
        self,
        objective: str,
        user_id: int | None = None,
        session_id: str = "telegram_team",
        project_slug: str | None = None,
        progress_callback: Callable[[str], Awaitable[None]] | None = None,
    ) -> tuple[TaskRecord, AgentExecutionResult]:
        """Autonomously assemble a proportional specialist team, run a meeting, and synthesize deliverables."""
        task = self.tasks.create_task(
            user_instruction=f"[ORGANISATION] {objective}",
            assigned_agent="manager",
            budget_limit=self.settings.default_task_token_budget,
        )
        self.tasks.update_status(task.task_id, TaskStatus.RUNNING)
        team = self.factory.assemble_team_for_objective(
            objective=objective, project_slug=project_slug
        )
        proj_slug = team[0].project_slug if team else slugify(project_slug or "general")

        ctx = ExecutionContext(
            task_id=task.task_id,
            session_id=session_id,
            user_id=user_id,
            project_slug=proj_slug,
            delegation_depth=0,
            call_stack=["manager"],
            agent_call_count=1,
            progress_callback=progress_callback,
        )

        async def _org_pipeline() -> AgentExecutionResult:
            total_usage = TokenUsage()
            fallbacks: list[str] = []

            if not team:
                if progress_callback:
                    await progress_callback("Manager handling concise objective directly...")
                return await self.manager.run(
                    instruction=objective, ctx=ctx, record_conversation=True
                )

            if progress_callback:
                roles_txt = ", ".join(a.role for a in team)
                await progress_callback(
                    f"Assembled {len(team)} specialists for `{proj_slug}`: {roles_txt}"
                )

            # Have up to 4 core specialists execute initial domain work, then convene a peer-critique meeting
            specialist_outputs: dict[str, str] = {}
            lead_specialists = team[:4]
            for spec in lead_specialists:
                if self.tasks.is_cancelled(task.task_id):
                    raise asyncio.CancelledError()
                if progress_callback:
                    await progress_callback(f"Delegating to {spec.role} ({spec.agent_id})")
                d_res = await self.delegate(
                    from_agent="manager",
                    to_agent=spec.agent_id,
                    instruction=(
                        f"Project `{proj_slug}` Objective:\n{objective}\n\n"
                        f"Execute your specialized responsibility ({spec.responsibility}). "
                        f"Load your assigned skills ({', '.join(spec.assigned_skills) or 'as needed'}) and deliver concrete findings."
                    ),
                    ctx=ctx,
                )
                specialist_outputs[spec.agent_id] = d_res.summary
                total_usage = total_usage + d_res.token_usage
                fallbacks.extend(d_res.fallback_notices)

            meeting_summary = None
            if len(team) >= 2:
                participants = [s.agent_id for s in team[:4]]
                meeting_summary = await self.collaboration.convene_meeting(
                    topic=f"Review & Critique Plan for: {objective}",
                    participant_ids=participants,
                    ctx=ctx,
                    project_slug=proj_slug,
                    max_rounds=2,
                )
                total_usage = total_usage + TokenUsage(total_tokens=meeting_summary.total_tokens)

            if progress_callback:
                await progress_callback("Manager finalizing executive deliverables...")

            synth_prompt = (
                f"Deliver the consolidated executive report for project `{proj_slug}`.\n"
                f"Objective: {objective}\n\n"
                f"Specialist Deliverables:\n{json.dumps(specialist_outputs, indent=2)}\n\n"
                + (
                    f"Meeting Consensus & Minority Opinions:\n{meeting_summary.consensus}\n"
                    f"Minority Caveats: {meeting_summary.minority_opinions}"
                    if meeting_summary
                    else ""
                )
            )
            mgr_res = await self.manager.run(
                instruction=synth_prompt, ctx=ctx, record_conversation=True
            )
            total_usage = total_usage + mgr_res.token_usage
            fallbacks.extend(mgr_res.fallback_notices)
            mgr_res.token_usage = total_usage
            mgr_res.fallback_notices = list(dict.fromkeys(fallbacks))
            mgr_res.data = {
                "project_slug": proj_slug,
                "team": [s.agent_id for s in team],
                "specialists": specialist_outputs,
                "meeting_id": meeting_summary.meeting_id if meeting_summary else None,
            }
            self.cortex.update_project_memory(
                proj_slug,
                "Progress Notes",
                f"Completed coordinated run with {len(team)} agents; consensus recorded.",
            )
            return mgr_res

        async_task = asyncio.create_task(
            asyncio.wait_for(_org_pipeline(), timeout=self.settings.task_timeout_seconds)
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
                    agent_name="manager",
                    task_id=task.task_id,
                    success=False,
                    summary="Project task cancelled.",
                    error="Cancelled",
                ),
            )
        except Exception as exc:
            safe_err = self.secrets.redact(str(exc))
            self.tasks.update_status(task.task_id, TaskStatus.FAILED, error=safe_err)
            return (
                self.tasks.get_task(task.task_id) or task,
                AgentExecutionResult(
                    agent_name="manager",
                    task_id=task.task_id,
                    success=False,
                    summary=f"Organisation task failed: {safe_err}",
                    error=safe_err,
                ),
            )

    async def run_expert_team_task(
        self,
        team_id: str,
        objective: str,
        workflow_id: str | None = None,
        user_id: int | None = None,
        session_id: str = "telegram_expert_team",
        project_slug: str | None = None,
        allow_fast_path: bool = True,
        progress_callback: Callable[[str], Awaitable[None]] | None = None,
    ) -> tuple[TaskRecord, AgentExecutionResult]:
        """Run a tracked task using a curated or custom Team of Experts SOP."""
        pkg = self.expert_teams.get_team(team_id)
        if pkg is None:
            task = self.tasks.create_task(
                user_instruction=f"[EXPERT_TEAM:{team_id}] {objective}",
                assigned_agent="manager",
                budget_limit=self.settings.default_task_token_budget,
            )
            err = f"Unknown Expert Team '{team_id}'."
            self.tasks.update_status(task.task_id, TaskStatus.FAILED, error=err)
            return (
                self.tasks.get_task(task.task_id) or task,
                AgentExecutionResult(
                    agent_name=team_id,
                    task_id=task.task_id,
                    success=False,
                    summary=err,
                    error=err,
                ),
            )

        task = self.tasks.create_task(
            user_instruction=f"[EXPERT_TEAM:{pkg.team_id}] {objective}",
            assigned_agent=pkg.lead_agent_id,
            budget_limit=self.settings.default_task_token_budget,
        )
        self.tasks.update_status(task.task_id, TaskStatus.RUNNING)
        proj_slug = slugify(project_slug or pkg.team_id)
        ctx = ExecutionContext(
            task_id=task.task_id,
            session_id=session_id,
            user_id=user_id,
            project_slug=proj_slug,
            delegation_depth=0,
            call_stack=["manager"],
            agent_call_count=1,
            progress_callback=progress_callback,
        )

        async def _expert_pipeline() -> AgentExecutionResult:
            run_res = await self.expert_teams.run_team_workflow(
                team_id=pkg.team_id,
                objective=objective,
                ctx=ctx,
                workflow_id=workflow_id,
                project_slug=proj_slug,
                allow_fast_path=allow_fast_path,
            )
            return AgentExecutionResult(
                agent_name=pkg.lead_agent_id,
                task_id=task.task_id,
                success=run_res.success,
                summary=run_res.final_summary,
                data={
                    "run_id": run_res.run_id,
                    "team_id": run_res.team_id,
                    "workflow_id": run_res.workflow_id,
                    "fast_path_member": run_res.fast_path_member,
                    "project_slug": run_res.project_slug,
                    "phases": run_res.phases,
                },
                sources=list(ctx.sources),
                artifacts=list(ctx.artifacts),
                token_usage=TokenUsage(total_tokens=run_res.total_tokens),
                error="; ".join(run_res.errors) if (not run_res.success and run_res.errors) else None,
            )

        async_task = asyncio.create_task(
            asyncio.wait_for(_expert_pipeline(), timeout=self.settings.task_timeout_seconds)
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
                    agent_name=pkg.lead_agent_id,
                    task_id=task.task_id,
                    success=False,
                    summary="Expert Team task cancelled.",
                    error="Cancelled",
                ),
            )
        except Exception as exc:
            safe_err = self.secrets.redact(str(exc))
            self.tasks.update_status(task.task_id, TaskStatus.FAILED, error=safe_err)
            return (
                self.tasks.get_task(task.task_id) or task,
                AgentExecutionResult(
                    agent_name=pkg.lead_agent_id,
                    task_id=task.task_id,
                    success=False,
                    summary=f"Expert Team task failed: {safe_err}",
                    error=safe_err,
                ),
            )

    async def execute_specialist_task(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Run a bounded prebuilt specialist team task for the authenticated web control plane."""
        return await self.specialist_executor.execute(payload)
