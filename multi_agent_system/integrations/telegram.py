"""Telegram Control Centre with strict owner authorization, commands, file I/O, and approvals."""

from __future__ import annotations

import asyncio
import logging
import re
from pathlib import Path
from typing import Any

from telegram import InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.ext import (
    Application,
    CallbackQueryHandler,
    CommandHandler,
    ContextTypes,
    MessageHandler,
    filters,
)

from multi_agent_system.agents.base_agent import AgentExecutionResult
from multi_agent_system.core.orchestrator import Orchestrator
from multi_agent_system.core.permissions import ApprovalRequest
from multi_agent_system.core.task_manager import TaskRecord, TaskStatus

logger = logging.getLogger(__name__)

TELEGRAM_CHUNK_SIZE = 3800


def split_telegram_message(text: str, chunk_size: int = TELEGRAM_CHUNK_SIZE) -> list[str]:
    """Split long outputs cleanly for Telegram's 4096-character limit."""
    if not text:
        return ["(empty response)"]
    if len(text) <= chunk_size:
        return [text]
    chunks: list[str] = []
    remaining = text
    while len(remaining) > chunk_size:
        split_at = remaining.rfind("\n", 0, chunk_size)
        if split_at <= 0:
            split_at = chunk_size
        chunks.append(remaining[:split_at])
        remaining = remaining[split_at:].lstrip("\n")
    if remaining:
        chunks.append(remaining)
    return chunks


class TelegramControlCentre:
    """Owner-only Telegram bot acting as the system's command & control interface."""

    def __init__(self, orchestrator: Orchestrator, bot_token: str | None = None) -> None:
        self.orchestrator = orchestrator
        self.secrets = orchestrator.secrets
        self.settings = orchestrator.settings
        self.bot_token = bot_token or self.secrets.get("TELEGRAM_BOT_TOKEN")
        self.active_agent: str = "jarvis"
        self.application: Application | None = None
        self._owner_chat_id: int | None = self.settings.telegram_owner_id

        # Wire approval notifications to Telegram
        self.orchestrator.permissions.set_notify_callback(self._notify_owner_approval)

    def is_authorized_user(self, user_id: int | None) -> bool:
        """Return True ONLY when user_id matches the configured TELEGRAM_OWNER_ID."""
        owner_id = self.settings.telegram_owner_id
        if owner_id is None or user_id is None:
            return False
        return int(user_id) == int(owner_id)

    async def _guard_owner(self, update: Update) -> bool:
        """Reject any unauthorized Telegram user immediately."""
        user = update.effective_user
        user_id = user.id if user else None
        if self.is_authorized_user(user_id):
            if update.effective_chat:
                self._owner_chat_id = update.effective_chat.id
            return True

        logger.warning(
            "Unauthorized Telegram access attempt blocked (user_id=%s, username=%s)",
            user_id,
            getattr(user, "username", None),
        )
        msg = "⛔ Access Denied. This Personal Multi-Agent AI OS is locked to its configured owner."
        if update.effective_message:
            await update.effective_message.reply_text(msg)
        elif update.callback_query:
            await update.callback_query.answer(msg, show_alert=True)
        return False

    async def _send_safe_text(
        self,
        reply_target: Any,
        text: str,
        reply_markup: InlineKeyboardMarkup | None = None,
    ) -> None:
        """Redact any secrets and send text split within Telegram limits."""
        safe = self.secrets.redact(text)
        chunks = split_telegram_message(safe)
        for idx, chunk in enumerate(chunks):
            markup = reply_markup if idx == len(chunks) - 1 else None
            await reply_target.reply_text(chunk, reply_markup=markup)

    async def _notify_owner_approval(self, req: ApprovalRequest) -> None:
        """Send an interactive approval prompt to the owner over Telegram."""
        if not self.application or not self._owner_chat_id:
            return
        safe_desc = self.secrets.redact(req.description)
        text = (
            f"🛡️ OWNER APPROVAL REQUIRED\n"
            f"Approval ID: `{req.approval_id}`\n"
            f"Task ID: `{req.task_id}`\n"
            f"Agent: {req.agent_name.upper()}\n"
            f"Operation: {req.operation_type}\n"
            f"Details: {safe_desc}\n\n"
            f"Approve with `/approve {req.approval_id}` or reject with `/reject {req.approval_id}`."
        )
        keyboard = InlineKeyboardMarkup(
            [
                [
                    InlineKeyboardButton(
                        "✅ Approve", callback_data=f"approve:{req.approval_id}"
                    ),
                    InlineKeyboardButton(
                        "❌ Reject", callback_data=f"reject:{req.approval_id}"
                    ),
                ]
            ]
        )
        await self.application.bot.send_message(
            chat_id=self._owner_chat_id,
            text=self.secrets.redact(text),
            reply_markup=keyboard,
        )

    # ---- Command Handlers ----

    async def handle_start(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        prov_status = self.orchestrator.gateway.get_provider_status()
        prov_lines = [
            f"- {name}: {'✅' if ok else '⚠️'} {msg}"
            for name, (ok, msg) in prov_status.items()
        ]
        box_st = self.orchestrator.box.status_dict()
        text = (
            "🤖 Personal Multi-Agent AI Operating System\n"
            f"Active Agent: {self.active_agent.upper()}\n"
            f"Storage: {self.settings.base_data_dir}\n\n"
            "AI Providers:\n" + "\n".join(prov_lines) + "\n\n"
            f"Simular Box: {'✅ Connected' if box_st['connected'] else '⚠️ ' + box_st['status']}\n\n"
            "Type any message to chat, use `@stark` / `@friday` / `@bond` to address a specialist directly, "
            "or run /help for all commands."
        )
        await self._send_safe_text(update.effective_message, text)

    async def handle_help(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        text = (
            "📖 Control Centre Commands\n"
            "/start — System dashboard & health\n"
            "/help — Command reference\n"
            "/agents — List Jarvis, Stark, Friday, Bond & their models\n"
            "/status — Tasks, providers, Box MCP, and token usage\n"
            "/models [agent provider model] — Inspect or update agent models\n"
            "/switch <agent> — Switch default chat agent (jarvis|stark|friday|bond)\n"
            "/task <instruction> — Run a tracked background task\n"
            "/team <objective> — Run multi-agent team pipeline (Jarvis->Friday->Bond->Stark->Jarvis)\n"
            "/memory <search|list|delete|update> ... — Inspect/manage SQLite memory\n"
            "/files [list|get <name>] — List or download Drive files\n"
            "/skills [list|info <name>|add <name> <md>] — Manage SKILL.md skills\n"
            "/approve <approval_id> — Approve sensitive operation\n"
            "/reject <approval_id> — Reject sensitive operation\n"
            "/cancel <task_id> — Cancel running or paused task\n"
            "/box_auth [callback_url] — Start or complete Box OAuth flow in Colab\n"
            "/update [git_repo_url] — Pull updates from Git or upload pmas_update.tar.gz (no .ipynb re-upload!)\n\n"
            "Shortcuts: prefix any message with `@stark`, `@friday`, `@bond`, or `@jarvis`. "
            "Upload any PDF/DOCX/CSV/XLSX/TXT/MD file (or pmas_update.tar.gz) directly in chat."
        )
        await self._send_safe_text(update.effective_message, text)

    async def handle_agents(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        lines = ["👥 Configured Agents:"]
        for name, agent in self.orchestrator.agents.items():
            cfg = self.orchestrator.gateway.get_agent_config(name)
            marker = " (ACTIVE)" if name == self.active_agent else ""
            lines.append(
                f"• {name.upper()}{marker} — {agent.role}\n"
                f"  Provider: {cfg.provider} | Model: {cfg.model} | Max tokens: {cfg.max_output_tokens}\n"
                f"  Tools: {', '.join(sorted(agent.permitted_tool_names))}"
            )
        await self._send_safe_text(update.effective_message, "\n".join(lines))

    async def handle_status(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        tasks = self.orchestrator.tasks.list_tasks(limit=8)
        pending_aprs = self.orchestrator.permissions.list_pending_approvals()
        usage = self.orchestrator.gateway.get_total_token_usage()
        box_st = self.orchestrator.box.status_dict()
        mcp_statuses = self.orchestrator.mcp_manager.list_server_statuses()

        task_lines = [
            f"- {t.task_id} [{t.status.value}] ({t.assigned_agent.upper()}): {t.user_instruction[:60]}"
            for t in tasks
        ] or ["(none)"]
        apr_lines = [
            f"- {a.approval_id} [{a.operation_type}] task={a.task_id}: {a.description[:60]}"
            for a in pending_aprs
        ] or ["(none)"]
        mcp_lines = [
            f"- {m['name']}: {'✅' if m['connected'] else '⚠️'} {m['status']}"
            for m in mcp_statuses
        ]

        text = (
            "📊 System Status\n"
            f"Active Agent: {self.active_agent.upper()}\n"
            f"DB Path: {self.settings.db_path}\n"
            f"Token Usage by Provider: {usage or '{}'}\n\n"
            f"Box Computer: connected={box_st['connected']}, auth={box_st['auth_mode']}, "
            f"locked={box_st['locked']} (owner={box_st['lock_owner_task']})\n"
            "MCP Servers:\n" + "\n".join(mcp_lines) + "\n\n"
            "Pending Approvals:\n" + "\n".join(apr_lines) + "\n\n"
            "Recent Tasks:\n" + "\n".join(task_lines)
        )
        await self._send_safe_text(update.effective_message, text)

    async def handle_models(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        if len(args) >= 3:
            agent_name, provider_name = args[0].lower(), args[1].lower()
            model_name = " ".join(args[2:])
            if agent_name not in self.orchestrator.agents:
                await self._send_safe_text(
                    update.effective_message,
                    f"Unknown agent '{agent_name}'. Choose: jarvis, stark, friday, bond.",
                )
                return
            try:
                cfg = self.orchestrator.gateway.set_agent_model(
                    agent_name, provider_name, model_name
                )
                await self._send_safe_text(
                    update.effective_message,
                    f"✅ Updated {agent_name.upper()} to provider={cfg.provider}, model={cfg.model} (saved to Drive).",
                )
            except Exception as exc:
                await self._send_safe_text(update.effective_message, f"❌ Failed: {exc}")
            return

        # Show current configuration and discovered models
        lines = ["🧠 Model Configuration (change via `/models <agent> <provider> <model>`):"]
        for name in self.orchestrator.agents:
            cfg = self.orchestrator.gateway.get_agent_config(name)
            lines.append(f"- {name.upper()}: {cfg.provider} / {cfg.model}")

        discovered = await self.orchestrator.gateway.list_models()
        lines.append("\nDiscovered Provider Models (sample):")
        for prov, models in discovered.items():
            sample = ", ".join(models[:8]) if models else "(unavailable or not configured)"
            lines.append(f"- {prov}: {sample}")
        await self._send_safe_text(update.effective_message, "\n".join(lines))

    async def handle_switch(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        if not args:
            await self._send_safe_text(
                update.effective_message,
                f"Active agent is {self.active_agent.upper()}. Usage: /switch <jarvis|stark|friday|bond>",
            )
            return
        target = args[0].lower().lstrip("@")
        if target not in self.orchestrator.agents:
            await self._send_safe_text(
                update.effective_message,
                f"Unknown agent '{target}'. Valid: jarvis, stark, friday, bond.",
            )
            return
        self.active_agent = target
        await self._send_safe_text(
            update.effective_message,
            f"✅ Switched active agent to {target.upper()} ({self.orchestrator.agents[target].role}).",
        )

    async def _send_task_result(
        self,
        reply_target: Any,
        task: TaskRecord,
        result: AgentExecutionResult,
    ) -> None:
        lines: list[str] = []
        if result.fallback_notices:
            lines.append("\n".join(result.fallback_notices))
        header = (
            f"{'✅' if result.success else '⚠️'} [{task.task_id}] "
            f"{result.agent_name.upper()} ({task.status.value}, {result.token_usage.total_tokens} tokens)"
        )
        lines.append(header)
        lines.append(result.summary)
        if result.sources:
            lines.append("\nSources:\n" + "\n".join(f"- {s}" for s in result.sources[:10]))
        await self._send_safe_text(reply_target, "\n\n".join(lines))

        # Automatically return generated documents back through Telegram
        for artifact_path in result.artifacts:
            p = Path(artifact_path)
            if p.exists() and p.is_file():
                try:
                    with p.open("rb") as f:
                        await reply_target.reply_document(document=f, filename=p.name)
                except Exception as exc:
                    logger.warning("Failed sending artifact %s: %s", p, exc)

    async def handle_task(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        instruction = " ".join(context.args or []).strip()
        if not instruction:
            await self._send_safe_text(
                update.effective_message, "Usage: /task <instruction>"
            )
            return
        await self._run_and_report_task(
            update.effective_message, instruction=instruction, agent_name=self.active_agent
        )

    async def handle_team(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        objective = " ".join(context.args or []).strip()
        if not objective:
            await self._send_safe_text(
                update.effective_message, "Usage: /team <objective>"
            )
            return

        await self._send_safe_text(
            update.effective_message,
            f"🚀 Starting team task: {objective[:150]}...",
        )

        async def _progress(msg: str) -> None:
            await self._send_safe_text(update.effective_message, msg)

        task, result = await self.orchestrator.run_team_task(
            objective=objective,
            user_id=update.effective_user.id if update.effective_user else None,
            progress_callback=_progress,
        )
        await self._send_task_result(update.effective_message, task, result)

    async def handle_memory(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        if not args:
            await self._send_safe_text(
                update.effective_message,
                "Usage:\n/memory search <query>\n/memory list <preference|agent|project|decision|conversation>\n"
                "/memory update <category> <id> <new_text>\n/memory delete <category> <id>",
            )
            return
        sub = args[0].lower()
        mem = self.orchestrator.memory
        if sub == "search":
            q = " ".join(args[1:]).strip()
            hits = mem.search_memories(q, limit=10)
            if not hits:
                await self._send_safe_text(update.effective_message, "No matching memories found.")
                return
            lines = [
                f"- [{h.category}:{h.record_id}] {h.title_or_topic}: {h.content[:200]}"
                for h in hits
            ]
            await self._send_safe_text(update.effective_message, "\n".join(lines))
        elif sub == "list":
            cat = args[1].lower() if len(args) > 1 else "agent"
            try:
                rows = mem.inspect_memory(cat, limit=15)
                if not rows:
                    await self._send_safe_text(update.effective_message, f"No records in '{cat}'.")
                    return
                lines = [f"- {r}" for r in rows]
                await self._send_safe_text(update.effective_message, "\n".join(lines))
            except Exception as exc:
                await self._send_safe_text(update.effective_message, f"Error: {exc}")
        elif sub == "update" and len(args) >= 4:
            cat, rec_id = args[1], args[2]
            new_text = " ".join(args[3:])
            ok = mem.update_memory(cat, rec_id, new_text)
            await self._send_safe_text(
                update.effective_message,
                "✅ Memory updated." if ok else "Record not found.",
            )
        elif sub == "delete" and len(args) >= 3:
            cat, rec_id = args[1], args[2]
            ok = mem.delete_memory(cat, rec_id)
            await self._send_safe_text(
                update.effective_message,
                "✅ Memory deleted." if ok else "Record not found.",
            )
        else:
            await self._send_safe_text(update.effective_message, "Invalid /memory syntax.")

    async def handle_files(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        if args and args[0].lower() == "get" and len(args) >= 2:
            filename = " ".join(args[1:]).strip()
            try:
                path = self.orchestrator.files.resolve_safe_path(filename, bucket="generated")
                if not path.exists():
                    path = self.orchestrator.files.resolve_safe_path(filename, bucket="uploads")
                if not path.exists():
                    await self._send_safe_text(
                        update.effective_message, f"File not found: {filename}"
                    )
                    return
                with path.open("rb") as f:
                    await update.effective_message.reply_document(
                        document=f, filename=path.name
                    )
            except Exception as exc:
                await self._send_safe_text(update.effective_message, f"Error: {exc}")
            return

        listing = self.orchestrator.files.list_files()
        up_lines = [f"- {f['name']} ({f['size_bytes']} B)" for f in listing["uploads"]] or ["(none)"]
        gen_lines = [f"- {f['name']} ({f['size_bytes']} B)" for f in listing["generated"]] or ["(none)"]
        text = (
            "📁 Persistent Drive Files\n\nUploads:\n"
            + "\n".join(up_lines)
            + "\n\nGenerated Reports:\n"
            + "\n".join(gen_lines)
            + "\n\nDownload any file with `/files get <filename>`."
        )
        await self._send_safe_text(update.effective_message, text)

    async def handle_skills(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        sm = self.orchestrator.skills
        if not args or args[0].lower() == "list":
            skills = sm.list_skills()
            lines = [
                f"- {s.name} ({s.source}, agents={s.allowed_agents or ['all']}): {s.description}"
                for s in skills
            ] or ["(no skills installed)"]
            await self._send_safe_text(
                update.effective_message, "🧩 Installed Skills:\n" + "\n".join(lines)
            )
        elif args[0].lower() == "info" and len(args) >= 2:
            try:
                loaded = sm.load_skill(args[1])
                await self._send_safe_text(
                    update.effective_message,
                    f"Skill: {loaded.metadata.name}\nSource: {loaded.metadata.source}\n\n{loaded.raw_instructions[:3000]}",
                )
            except Exception as exc:
                await self._send_safe_text(update.effective_message, f"Error: {exc}")
        elif args[0].lower() == "add" and len(args) >= 3:
            name = args[1]
            md = " ".join(args[2:])
            meta = sm.install_skill(name, md)
            await self._send_safe_text(
                update.effective_message, f"✅ Installed skill '{meta.name}' at {meta.path.name}."
            )
        else:
            await self._send_safe_text(
                update.effective_message,
                "Usage: /skills [list | info <name> | add <name> <markdown>]",
            )

    async def handle_approve(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        if not args:
            pending = self.orchestrator.permissions.list_pending_approvals()
            if not pending:
                await self._send_safe_text(update.effective_message, "No pending approvals.")
                return
            lines = [f"- {p.approval_id}: {p.description}" for p in pending]
            await self._send_safe_text(
                update.effective_message,
                "Pending approvals:\n" + "\n".join(lines) + "\nUse `/approve <id>`.",
            )
            return
        req = self.orchestrator.permissions.resolve_approval(args[0], approved=True)
        if not req:
            await self._send_safe_text(
                update.effective_message, f"Approval ID '{args[0]}' not found."
            )
            return
        await self._send_safe_text(
            update.effective_message,
            f"✅ Approved `{req.approval_id}` for task `{req.task_id}`.",
        )

    async def handle_reject(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        if not args:
            await self._send_safe_text(update.effective_message, "Usage: /reject <approval_id>")
            return
        req = self.orchestrator.permissions.resolve_approval(args[0], approved=False)
        if not req:
            await self._send_safe_text(
                update.effective_message, f"Approval ID '{args[0]}' not found."
            )
            return
        await self._send_safe_text(
            update.effective_message,
            f"❌ Rejected `{req.approval_id}` for task `{req.task_id}`.",
        )

    async def handle_cancel(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        if not args:
            running = self.orchestrator.tasks.list_tasks(status=TaskStatus.RUNNING)
            if not running:
                await self._send_safe_text(update.effective_message, "No running tasks.")
                return
            lines = [f"- {t.task_id}: {t.user_instruction[:60]}" for t in running]
            await self._send_safe_text(
                update.effective_message,
                "Running tasks:\n" + "\n".join(lines) + "\nUse `/cancel <task_id>`.",
            )
            return
        ok, msg = self.orchestrator.tasks.cancel_task(args[0])
        await self._send_safe_text(update.effective_message, msg)

    async def handle_box_auth(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        """Start or finish manual PKCE OAuth flow for Simular Box from Telegram."""
        if not await self._guard_owner(update):
            return
        args = context.args or []
        if not args:
            try:
                flow = await self.orchestrator.box.start_manual_oauth_flow()
                await self._send_safe_text(
                    update.effective_message,
                    "🔐 Simular Box OAuth Sign-In\n"
                    f"1. Open this URL in your browser and click Allow:\n{flow.authorization_url}\n\n"
                    "2. Your browser will redirect to localhost. Copy the full URL (or `?code=...` value) "
                    "and send:\n`/box_auth <pasted_callback_url_or_code>`",
                )
            except Exception as exc:
                await self._send_safe_text(update.effective_message, f"Failed starting OAuth: {exc}")
            return

        callback_input = " ".join(args).strip()
        try:
            await self.orchestrator.box.complete_manual_oauth_flow(callback_input)
            ok, msg = await self.orchestrator.box.connect()
            await self._send_safe_text(
                update.effective_message,
                f"{'✅' if ok else '⚠️'} Box connection: {msg}",
            )
        except Exception as exc:
            await self._send_safe_text(update.effective_message, f"❌ Box OAuth failed: {exc}")

    async def _post_update_refresh(self) -> tuple[list[str], tuple[bool, str] | None]:
        """Deep hot-reload: reload modules, rebind classes, rebuild tools/agents, and resync handlers."""
        from multi_agent_system.agents import (
            BondAgent,
            FridayAgent,
            JarvisAgent,
            StarkAgent,
        )
        from multi_agent_system.core import model_gateway as _gw_mod
        from multi_agent_system.core import orchestrator as _orch_mod
        from multi_agent_system.core import permissions as _perm_mod
        from multi_agent_system.core import task_manager as _tm_mod
        from multi_agent_system.core.updater import hot_reload_modules
        from multi_agent_system.files import file_manager as _fm_mod
        from multi_agent_system.integrations import box_mcp as _box_mod
        from multi_agent_system.integrations import mcp_manager as _mcp_mod
        from multi_agent_system.integrations import telegram as _tg_mod
        from multi_agent_system.integrations import web_research as _web_mod
        from multi_agent_system.skills import skill_manager as _sm_mod

        reloaded = hot_reload_modules()

        orch = self.orchestrator
        self.__class__ = _tg_mod.TelegramControlCentre
        orch.__class__ = _orch_mod.Orchestrator
        orch.gateway.__class__ = _gw_mod.ModelGateway
        orch.permissions.__class__ = _perm_mod.PermissionManager
        orch.tasks.__class__ = _tm_mod.TaskManager
        orch.files.__class__ = _fm_mod.FileManager
        orch.skills.__class__ = _sm_mod.SkillManager
        orch.mcp_manager.__class__ = _mcp_mod.MCPManager
        orch.box.__class__ = _box_mod.BoxMCPIntegration
        orch.web_research.__class__ = _web_mod.WebResearchAdapter

        # Rebuild tool registry and re-instantiate agent personas with updated prompts/tools
        orch.tool_registry = orch._build_tool_registry()
        orch.agents = {
            "jarvis": JarvisAgent(
                orch.gateway, orch.memory, orch.skills, orch.tasks, orch.permissions, orch.tool_registry
            ),
            "stark": StarkAgent(
                orch.gateway, orch.memory, orch.skills, orch.tasks, orch.permissions, orch.tool_registry
            ),
            "friday": FridayAgent(
                orch.gateway, orch.memory, orch.skills, orch.tasks, orch.permissions, orch.tool_registry
            ),
            "bond": BondAgent(
                orch.gateway, orch.memory, orch.skills, orch.tasks, orch.permissions, orch.tool_registry
            ),
        }
        orch.skills.discover_skills()

        if self.application is not None:
            self.application.handlers.clear()
            self._register_handlers(self.application)

        box_status: tuple[bool, str] | None = None
        if orch.box.auth_mode() != "unauthenticated" and not orch.box.is_connected():
            box_status = await orch.box.connect()
        elif orch.box.is_connected():
            box_status = (True, f"Connected ({len(orch.box.get_discovered_tools())} tools)")
        return reloaded, box_status

    async def handle_update(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        """Pull codebase updates via Git into Drive repo and hot-reload modules."""
        if not await self._guard_owner(update):
            return
        from multi_agent_system.core.updater import git_pull_update

        args = context.args or []
        repo_url = args[0].strip() if args else None
        ok, msg = git_pull_update(repo_url=repo_url)
        if not ok:
            await self._send_safe_text(
                update.effective_message,
                f"⚠️ {msg}\n\nTip: You can also send `pmas_update.tar.gz` directly in this chat to update live!",
            )
            return
        reloaded, box_status = await self._post_update_refresh()
        box_line = (
            f"\nBox: {'✅' if box_status[0] else '⚠️'} {box_status[1]}"
            if box_status
            else ""
        )
        await self._send_safe_text(
            update.effective_message,
            f"✅ Updated Drive codebase: {msg}\nReloaded {len(reloaded)} modules and refreshed skills.{box_line}",
        )

    async def handle_callback_query(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        query = update.callback_query
        if not query or not query.data:
            return
        await query.answer()
        action, _, apr_id = query.data.partition(":")
        if action in ("approve", "reject") and apr_id:
            approved = action == "approve"
            req = self.orchestrator.permissions.resolve_approval(apr_id, approved=approved)
            status_txt = (
                f"{'✅ APPROVED' if approved else '❌ REJECTED'} `{apr_id}`"
                if req
                else f"Approval `{apr_id}` not found."
            )
            await query.edit_message_text(text=status_txt)

    async def handle_document(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        doc = update.effective_message.document if update.effective_message else None
        if not doc:
            return
        try:
            self.orchestrator.files.validate_size(doc.file_size or 0)
            fname = doc.file_name or "upload.txt"
            if fname.endswith(".tar.gz") or fname.endswith(".tgz"):
                from multi_agent_system.core.updater import apply_tar_bundle_bytes

                tg_file = await doc.get_file()
                raw_bytes = bytes(await tg_file.download_as_bytearray())
                updated_files = apply_tar_bundle_bytes(raw_bytes)
                reloaded, box_status = await self._post_update_refresh()
                box_line = (
                    f"\nBox: {'✅' if box_status[0] else '⚠️'} {box_status[1]}"
                    if box_status
                    else ""
                )
                await self._send_safe_text(
                    update.effective_message,
                    f"🚀 Over-the-air update applied!\n"
                    f"Updated {len(updated_files)} files on Drive, hot-reloaded {len(reloaded)} modules, "
                    f"and refreshed skills (zero .ipynb re-upload needed).{box_line}",
                )
                return

            self.orchestrator.files.validate_extension(fname)
            tg_file = await doc.get_file()
            raw_bytes = bytes(await tg_file.download_as_bytearray())
            saved = self.orchestrator.files.save_uploaded_bytes(fname, raw_bytes)
            # If user uploaded a SKILL.md, offer direct installation
            if saved.name.lower() == "skill.md":
                content = saved.read_text(encoding="utf-8", errors="replace")
                meta = self.orchestrator.skills.install_skill(saved.stem, content)
                await self._send_safe_text(
                    update.effective_message,
                    f"🧩 Uploaded and installed skill '{meta.name}'.",
                )
                return

            read_res = self.orchestrator.files.read_document(saved.name, bucket="uploads")
            await self._send_safe_text(
                update.effective_message,
                f"📄 Uploaded `{saved.name}` ({read_res.size_bytes} bytes) to Drive.\n"
                f"Metadata: {read_res.metadata}\n"
                "Ask any agent to analyze or summarize it.",
            )
        except Exception as exc:
            await self._send_safe_text(
                update.effective_message, f"❌ Document upload rejected: {exc}"
            )

    async def handle_text_message(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        text = (update.effective_message.text or "").strip()
        if not text:
            return

        # Support direct addressing: @stark ..., @friday ..., @bond ..., @jarvis ...
        target_agent = self.active_agent
        cleaned_text = text
        match = re.match(r"^@(jarvis|stark|friday|bond)\b[:,\s]*(.+)$", text, re.IGNORECASE | re.DOTALL)
        if match:
            target_agent = match.group(1).lower()
            cleaned_text = match.group(2).strip()

        await self._run_and_report_task(
            update.effective_message,
            instruction=cleaned_text,
            agent_name=target_agent,
            user_id=update.effective_user.id if update.effective_user else None,
        )

    async def _run_and_report_task(
        self,
        reply_target: Any,
        instruction: str,
        agent_name: str,
        user_id: int | None = None,
    ) -> None:
        async def _progress(msg: str) -> None:
            await self._send_safe_text(reply_target, msg)

        task, result = await self.orchestrator.execute_task(
            instruction=instruction,
            agent_name=agent_name,
            user_id=user_id,
            progress_callback=_progress,
        )
        await self._send_task_result(reply_target, task, result)

    def _register_handlers(self, app: Application) -> None:
        """Attach all command, callback, document, and text handlers."""
        app.add_handler(CommandHandler("start", self.handle_start))
        app.add_handler(CommandHandler("help", self.handle_help))
        app.add_handler(CommandHandler("agents", self.handle_agents))
        app.add_handler(CommandHandler("status", self.handle_status))
        app.add_handler(CommandHandler("models", self.handle_models))
        app.add_handler(CommandHandler("switch", self.handle_switch))
        app.add_handler(CommandHandler("task", self.handle_task))
        app.add_handler(CommandHandler("team", self.handle_team))
        app.add_handler(CommandHandler("memory", self.handle_memory))
        app.add_handler(CommandHandler("files", self.handle_files))
        app.add_handler(CommandHandler("skills", self.handle_skills))
        app.add_handler(CommandHandler("approve", self.handle_approve))
        app.add_handler(CommandHandler("reject", self.handle_reject))
        app.add_handler(CommandHandler("cancel", self.handle_cancel))
        app.add_handler(CommandHandler("box_auth", self.handle_box_auth))
        app.add_handler(CommandHandler("update", self.handle_update))
        app.add_handler(CallbackQueryHandler(self.handle_callback_query))
        app.add_handler(MessageHandler(filters.Document.ALL, self.handle_document))
        app.add_handler(
            MessageHandler(filters.TEXT & ~filters.COMMAND, self.handle_text_message)
        )

    def build_application(self) -> Application:
        """Build and configure the python-telegram-bot Application."""
        if not self.bot_token:
            raise ValueError("TELEGRAM_BOT_TOKEN is not configured.")
        app = Application.builder().token(self.bot_token).build()
        self._register_handlers(app)
        self.application = app
        return app

    async def start_async(self) -> None:
        """Start Telegram polling inside an existing asyncio loop (Google Colab compatible)."""
        app = self.build_application()
        await app.initialize()
        me = await app.bot.get_me()
        logger.info("Telegram bot authenticated as @%s (id=%s)", me.username, me.id)
        await app.start()
        if app.updater is None:
            raise RuntimeError("Telegram Application updater is unavailable.")
        await app.updater.start_polling(drop_pending_updates=True)

    async def stop_async(self) -> None:
        """Gracefully stop Telegram polling and application."""
        if self.application is None:
            return
        try:
            if self.application.updater and self.application.updater.running:
                await self.application.updater.stop()
            if self.application.running:
                await self.application.stop()
            await self.application.shutdown()
        finally:
            self.application = None
