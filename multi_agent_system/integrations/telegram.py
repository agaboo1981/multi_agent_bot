"""Telegram Control Centre with strict owner authorization, commands, file I/O, and approvals."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from pathlib import Path
from typing import Any

import httpx
from telegram import BotCommand, InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.constants import ChatAction, ParseMode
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
from multi_agent_system.integrations.telegram_renderer import (
    format_milestone_status,
    format_token_count,
    markdown_to_telegram_html,
    sanitize_chat_reply_markdown,
    split_text_chunks,
    strip_markdown_fallback,
)

logger = logging.getLogger(__name__)

TELEGRAM_CHUNK_SIZE = 3800


def split_telegram_message(text: str, chunk_size: int = TELEGRAM_CHUNK_SIZE) -> list[str]:
    """Split long outputs cleanly for Telegram's 4096-character limit."""
    return split_text_chunks(text, chunk_size=chunk_size)


class TelegramControlCentre:
    """Owner-only Telegram bot acting as the system's command & control interface."""

    def __init__(self, orchestrator: Orchestrator, bot_token: str | None = None) -> None:
        self.orchestrator = orchestrator
        self.secrets = orchestrator.secrets
        self.settings = orchestrator.settings
        self.bot_token = bot_token or self.secrets.get("TELEGRAM_BOT_TOKEN")
        self.active_agent: str = "manager"
        self.response_mode: str = "balanced"  # concise | balanced | deep
        self.application: Application | None = None
        self._owner_chat_id: int | None = self.settings.telegram_owner_id
        self._draft_api_supported: bool = True
        self._recent_prompts: dict[str, tuple[str, str]] = {}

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
        try:
            self.orchestrator.audit.log_event(
                event_type="unauthorized_telegram_access",
                actor=str(user_id or "unknown"),
                severity="warning",
                details={"username": getattr(user, "username", None)},
            )
        except Exception:
            pass
        msg = "Access Denied. This Personal Multi-Agent AI OS is locked to its configured owner."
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
        already_html: bool = False,
        quote_user: bool = True,
    ) -> Any:
        """Redact secrets, convert Markdown to Telegram HTML, and fall back safely if needed."""
        safe_raw = self.secrets.redact(text)
        rendered = safe_raw if already_html else markdown_to_telegram_html(safe_raw)
        chunks = split_telegram_message(rendered)
        last_msg = None
        use_standalone_send = (
            not quote_user
            and self.application is not None
            and self._owner_chat_id is not None
            and hasattr(self.application, "bot")
        )
        for idx, chunk in enumerate(chunks):
            markup = reply_markup if idx == len(chunks) - 1 else None
            try:
                if use_standalone_send:
                    last_msg = await self.application.bot.send_message(
                        chat_id=self._owner_chat_id,
                        text=chunk,
                        parse_mode=ParseMode.HTML,
                        disable_web_page_preview=True,
                        reply_markup=markup,
                    )
                else:
                    last_msg = await reply_target.reply_text(
                        chunk,
                        parse_mode=ParseMode.HTML,
                        disable_web_page_preview=True,
                        reply_markup=markup,
                    )
            except TypeError:
                # Support minimal test fakes whose reply_text only accepts (msg, **kwargs) or (msg)
                last_msg = await reply_target.reply_text(strip_markdown_fallback(safe_raw))
                break
            except Exception as exc:
                logger.debug("HTML send failed (%s); falling back to plaintext.", exc)
                for p_chunk in split_telegram_message(strip_markdown_fallback(safe_raw)):
                    if use_standalone_send:
                        last_msg = await self.application.bot.send_message(
                            chat_id=self._owner_chat_id,
                            text=p_chunk,
                            reply_markup=markup,
                        )
                    else:
                        last_msg = await reply_target.reply_text(p_chunk, reply_markup=markup)
                break
        return last_msg

    async def _edit_safe_html(
        self,
        message_obj: Any,
        html_text: str,
        fallback_raw: str,
        reply_markup: InlineKeyboardMarkup | None = None,
    ) -> None:
        """Edit an existing Telegram message in place with HTML fallback protection."""
        safe_html = self.secrets.redact(html_text)
        if len(safe_html) > TELEGRAM_CHUNK_SIZE:
            safe_html = safe_html[: TELEGRAM_CHUNK_SIZE - 40] + "\n...</blockquote>" if "<blockquote" in safe_html else safe_html[:TELEGRAM_CHUNK_SIZE]
        try:
            await message_obj.edit_text(
                safe_html,
                parse_mode=ParseMode.HTML,
                disable_web_page_preview=True,
                reply_markup=reply_markup,
            )
        except Exception as exc:
            if "message is not modified" in str(exc).lower():
                return
            try:
                await message_obj.edit_text(
                    strip_markdown_fallback(self.secrets.redact(fallback_raw))[:TELEGRAM_CHUNK_SIZE],
                    reply_markup=reply_markup,
                )
            except Exception:
                pass

    async def _send_message_draft(
        self, chat_id: int, draft_id: int, html_text: str
    ) -> bool:
        """Stream ephemeral status/draft preview via Telegram Bot API 9.3+ sendMessageDraft."""
        if not self._draft_api_supported or not self.bot_token or not chat_id:
            return False
        safe_html = self.secrets.redact(html_text)[:4096]
        url = f"https://api.telegram.org/bot{self.bot_token}/sendMessageDraft"
        try:
            async with httpx.AsyncClient(timeout=4.0) as client:
                resp = await client.post(
                    url,
                    json={
                        "chat_id": int(chat_id),
                        "draft_id": int(max(1, draft_id)),
                        "text": safe_html,
                        "parse_mode": "HTML",
                    },
                )
            if resp.status_code == 200 and resp.json().get("ok"):
                return True
            if resp.status_code in (400, 404):
                self._draft_api_supported = False
            return False
        except Exception:
            self._draft_api_supported = False
            return False

    async def _notify_owner_approval(self, req: ApprovalRequest) -> None:
        """Send an interactive approval prompt to the owner over Telegram."""
        if not self.application or not self._owner_chat_id:
            return
        safe_desc = self.secrets.redact(req.description)
        text = (
            f"**OWNER APPROVAL REQUIRED**\n"
            f"Approval ID: `{req.approval_id}`\n"
            f"Task ID: `{req.task_id}`\n"
            f"Agent: **{req.agent_name.upper()}**\n"
            f"Operation: `{req.operation_type}`\n"
            f"Details: {safe_desc}\n\n"
            f"Approve with `/approve {req.approval_id}` or reject with `/reject {req.approval_id}`."
        )
        keyboard = InlineKeyboardMarkup(
            [
                [
                    InlineKeyboardButton(
                        "Approve", callback_data=f"approve:{req.approval_id}"
                    ),
                    InlineKeyboardButton(
                        "Reject", callback_data=f"reject:{req.approval_id}"
                    ),
                ]
            ]
        )
        await self.application.bot.send_message(
            chat_id=self._owner_chat_id,
            text=markdown_to_telegram_html(self.secrets.redact(text)),
            parse_mode=ParseMode.HTML,
            reply_markup=keyboard,
        )

    async def send_proactive_notice(self, text: str) -> None:
        """Send an asynchronous system notification to the owner chat."""
        if not self.application or not self._owner_chat_id:
            return
        safe = self.secrets.redact(text)
        chunks = split_telegram_message(markdown_to_telegram_html(safe))
        for chunk in chunks:
            try:
                await self.application.bot.send_message(
                    chat_id=self._owner_chat_id,
                    text=chunk,
                    parse_mode=ParseMode.HTML,
                )
            except Exception as exc:
                logger.warning("Proactive HTML send failed, falling back to plain text: %s", exc)
                await self.application.bot.send_message(
                    chat_id=self._owner_chat_id,
                    text=safe[:4000],
                )

    # ---- Command Handlers ----

    def _build_response_action_bar(self, task_id: str) -> InlineKeyboardMarkup:
        """Compact 1-row Grok-style post-response refinement bar."""
        return InlineKeyboardMarkup(
            [
                [
                    InlineKeyboardButton("Retry", callback_data=f"act:retry:{task_id}"),
                    InlineKeyboardButton("Shorter", callback_data=f"act:shorter:{task_id}"),
                    InlineKeyboardButton("Deeper", callback_data=f"act:deeper:{task_id}"),
                    InlineKeyboardButton("Team", callback_data=f"act:team:{task_id}"),
                ]
            ]
        )

    def _build_dashboard_keyboard(self) -> InlineKeyboardMarkup:
        """Build interactive Grok-inspired Control Centre inline menu + response mode row."""
        return InlineKeyboardMarkup(
            [
                [
                    InlineKeyboardButton(
                        f"{'• ' if self.response_mode == 'concise' else ''}Fast",
                        callback_data="ui:mode:concise",
                    ),
                    InlineKeyboardButton(
                        f"{'• ' if self.response_mode == 'balanced' else ''}Balanced",
                        callback_data="ui:mode:balanced",
                    ),
                    InlineKeyboardButton(
                        f"{'• ' if self.response_mode == 'deep' else ''}Deep",
                        callback_data="ui:mode:deep",
                    ),
                ],
                [
                    InlineKeyboardButton("Agents", callback_data="ui:agents"),
                    InlineKeyboardButton("Status", callback_data="ui:status"),
                    InlineKeyboardButton("Models", callback_data="ui:models"),
                ],
                [
                    InlineKeyboardButton("Memory", callback_data="ui:memory"),
                    InlineKeyboardButton("Audit", callback_data="ui:audit"),
                    InlineKeyboardButton("Content", callback_data="ui:content"),
                ],
                [
                    InlineKeyboardButton("Discover AI", callback_data="ui:discover"),
                    InlineKeyboardButton("Budget", callback_data="ui:budget"),
                    InlineKeyboardButton("Refresh", callback_data="ui:home"),
                ],
            ]
        )

    def _build_dashboard_text(self) -> str:
        prov_status = self.orchestrator.gateway.get_provider_status()
        prov_badges = " | ".join(
            f"{'[ON]' if ok else '[OFF]'} {name}" for name, (ok, _) in prov_status.items()
        )
        box_st = self.orchestrator.box.status_dict()
        dyn_count = len(self.orchestrator.registry.list_agents(status="active"))
        pending_count = len(self.orchestrator.permissions.list_pending_approvals())
        return (
            "**Autonomous Multi-Agent AI Operating System**\n"
            "──────────\n"
            f"**Active Target:** `{self.active_agent}`  |  **Specialists:** `{dyn_count}`\n"
            f"**Task Budget:** `{self.settings.default_task_token_budget:,}` tokens  |  "
            f"**Approvals:** `{pending_count}`\n"
            f"**AI Providers:** {prov_badges}\n"
            f"**Simular Box:** {'Connected' if box_st['connected'] else box_st['status']}\n"
            "──────────\n"
            "Message directly, run `/team <objective>` to assemble a team, "
            "or tap a button below."
        )

    async def handle_start(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        await self._send_safe_text(
            update.effective_message,
            self._build_dashboard_text(),
            reply_markup=self._build_dashboard_keyboard(),
        )

    async def handle_help(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        text = (
            "**Control Centre Commands**\n"
            "/start — Interactive dashboard & health\n"
            "/help — Command reference\n"
            "/agents — Manage Central Manager & specialists\n"
            "/status — Tasks, polyglot engines, Box MCP & usage\n"
            "/budget `[tokens]` — Inspect or update task token budget\n"
            "/models `[agent provider model]` — Inspect/update models & smart router\n"
            "/switch `<agent_id>` — Switch default chat target\n"
            "/task `<instruction>` — Run a tracked task\n"
            "/team `<objective>` — Dynamically assemble & run an AI team\n"
            "/experts `[list|info|recommend|run|runs]` — Browse & run Teams of Experts\n"
            "/meeting `[project_slug] <topic>` — Hold a multi-round virtual meeting\n"
            "/bots `[list|create|register|stop|forward]` — Sub-bot factory & alerts\n"
            "/discover `[status]` — Free AI API Discovery & Testing\n"
            "/autonomy `[status|enable|disable|run]` — Background scheduler\n"
            "/audit `[verify|recent [N]|watchdog]` — Tamper-evident security audit & watchdog\n"
            "/content `[list|draft|chart|queue]` — Content, charts & publishing studio\n"
            "/mcp `[list|search|add|connect|remove|tools|auth]` — Universal MCP Hub\n"
            "/connectors `[list|add|auth|call]` — Direct REST & Webhook Connectors\n"
            "/memory `<search|list|delete|update|cortex>` — SQLite & Cortex memory\n"
            "/files `[list|get <name>]` — List or download Drive files\n"
            "/skills `[list|info <name>|add <name> <md>]` — Manage SKILL.md skills\n"
            "/approve `<id>` / `/reject <id>` — Approve or reject sensitive actions\n"
            "/cancel `<task_id>` — Cancel running or paused task\n"
            "/box_auth `[callback_url]` — Box OAuth setup\n"
            "/backup `[restore]` — Encrypted Gist backup & restore\n"
            "/update `[git_repo_url]` — Pull Git updates & hot-reload\n\n"
            "Shortcuts: prefix a message with `@<agent_id>`, "
            "or paste a `{\"mcpServers\": ...}` JSON block to connect MCP servers."
        )
        await self._send_safe_text(update.effective_message, text)

    async def handle_agents(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        mgr = self.orchestrator.manager
        mgr_cfg = self.orchestrator.gateway.get_agent_config("manager")
        marker = " [ACTIVE]" if self.active_agent == "manager" else ""
        lines = [
            "**Central Coordinator:**",
            f"• `manager`{marker} — {mgr.role}\n"
            f"  Model: `{mgr_cfg.provider}/{mgr_cfg.model}` · Tools: {len(mgr.permitted_tool_names)}",
        ]
        dyn = self.orchestrator.registry.list_agents()
        lines.append(f"\n**Dynamic Specialists ({len(dyn)}):**")
        switch_buttons: list[list[InlineKeyboardButton]] = [
            [
                InlineKeyboardButton(
                    f"{'* ' if self.active_agent == 'manager' else ''}Switch → manager",
                    callback_data="ui:switch:manager",
                )
            ]
        ]
        if not dyn:
            lines.append("• (none created yet — describe a complex project or run `/team <objective>`)")
        else:
            row_btns: list[InlineKeyboardButton] = []
            for idx, spec in enumerate(dyn[:20]):
                m = " [ACTIVE]" if spec.agent_id == self.active_agent else ""
                proj = f" | proj={spec.project_slug}" if spec.project_slug else ""
                lines.append(
                    f"• `{spec.agent_id}`{m} [{spec.status}] — {spec.role} ({spec.department}{proj})\n"
                    f"  Skills: {', '.join(spec.assigned_skills) or '(none)'} | Tools: {', '.join(spec.allowed_tools)}"
                )
                if idx < 6 and spec.status == "active":
                    label = f"{'* ' if spec.agent_id == self.active_agent else ''}{spec.agent_id[:18]}"
                    row_btns.append(InlineKeyboardButton(label, callback_data=f"ui:switch:{spec.agent_id}"))
                    if len(row_btns) == 2:
                        switch_buttons.append(row_btns)
                        row_btns = []
            if row_btns:
                switch_buttons.append(row_btns)
        switch_buttons.append([InlineKeyboardButton("Home", callback_data="ui:home")])
        await self._send_safe_text(
            update.effective_message,
            "\n".join(lines),
            reply_markup=InlineKeyboardMarkup(switch_buttons),
        )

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
            f"- {m['name']}: {'OK' if m['connected'] else 'WARN'} {m['status']}"
            for m in mcp_statuses
        ]

        poly_st = self.orchestrator.polyglot.get_runtime_status()
        poly_line = (
            f"Python=OK | "
            f"Rust Guard={'OK' if poly_st['rust_guard']['available'] else 'fallback'} | "
            f"Node Worker={'OK' if poly_st['node_worker']['available'] else 'fallback'} | "
            f"SQLite FTS5={'OK' if poly_st['sqlite_fts5'] else 'fallback'}"
        )

        text = (
            "System Status\n"
            f"Active Agent: {self.active_agent.upper()}\n"
            f"Polyglot Runtimes: {poly_line}\n"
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
            target_obj = self.orchestrator.get_agent(agent_name)
            if target_obj is None:
                await self._send_safe_text(
                    update.effective_message,
                    f"Unknown agent '{agent_name}'. Use `/agents` to see `manager` and active dynamic IDs.",
                )
                return
            try:
                cfg = self.orchestrator.gateway.set_agent_model(
                    agent_name, provider_name, model_name
                )
                await self._send_safe_text(
                    update.effective_message,
                    f"Updated `{agent_name}` to provider={cfg.provider}, model={cfg.model}.",
                )
            except Exception as exc:
                await self._send_safe_text(update.effective_message, f"Failed: {exc}")
            return

        # Show current configuration, CLI capabilities, router profiles, and discovered models
        from multi_agent_system.providers.cli_oauth_adapter import inspect_official_cli_capabilities

        lines = [
            f"Model Configuration (auto_routing={'ON' if self.settings.auto_routing_enabled else 'OFF'}; change via `/models <agent> <provider> <model>`):"
        ]
        mgr_cfg = self.orchestrator.gateway.get_agent_config("manager")
        lines.append(f"- MANAGER: {mgr_cfg.provider} / {mgr_cfg.model}")
        for spec in self.orchestrator.registry.list_agents(status="active")[:10]:
            cfg = self.orchestrator.gateway.get_agent_config(spec.agent_id)
            lines.append(f"- {spec.agent_id} ({spec.role}): {cfg.provider} / {cfg.model}")

        caps = inspect_official_cli_capabilities()
        lines.append(
            "\nOfficial CLI Adapters: "
            + ", ".join(f"{k}={'OK' if v['available'] else 'OFF'}" for k, v in caps.items())
        )

        routed = self.orchestrator.gateway.router.list_models()[:12]
        if routed:
            lines.append("\nRegistered Router Profiles:")
            for p in routed:
                lines.append(
                    f"- {p.provider}/{p.model_id} [{'free' if p.is_free else 'paid'}] ctx={p.context_window} cost={p.cost_tier}"
                )

        discovered = await self.orchestrator.gateway.list_models()
        lines.append("\nDiscovered Provider Models (sample):")
        for prov, models in discovered.items():
            sample = ", ".join(models[:6]) if models else "(unavailable or not configured)"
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
                f"Active agent is `{self.active_agent}`. Usage: `/switch <manager | dynamic_agent_id>` (see `/agents`).",
            )
            return
        target = args[0].lower().lstrip("@")
        target_agent = self.orchestrator.get_agent(target)
        if target_agent is None:
            await self._send_safe_text(
                update.effective_message,
                f"Unknown agent '{target}'. Valid: `manager` or any active ID listed in `/agents`.",
            )
            return
        self.active_agent = target
        await self._send_safe_text(
            update.effective_message,
            f"Switched active chat target to `{target}` ({target_agent.role}).",
        )

    @staticmethod
    def _humanize_milestone(step_text: str) -> str:
        """Convert raw internal progress strings into clean user-facing milestones."""
        clean = (step_text or "").replace("`", "").strip()
        if not clean:
            return "Working on request"

        # Strip echoed user topics (e.g. "Convening meeting (3 specialists) on: <question>")
        clean = re.sub(r"\s+on:\s+.*$", "", clean, flags=re.IGNORECASE)

        tool_match = re.match(r"^[A-Za-z0-9_.-]+\s+running\s+([a-zA-Z0-9_.-]+)$", clean)
        if tool_match:
            tool = tool_match.group(1).lower()
            if tool in {"web_search", "fetch_webpage"}:
                return "Researching information"
            if tool in {"memory_read", "memory_search", "memory_write", "memory_store", "memory_consolidate"}:
                return "Checking memory"
            if tool == "load_skill":
                return "Loading specialist guidelines"
            if tool in {"assemble_project_team", "create_specialist_agent"}:
                return "Setting up specialist team"
            if tool == "delegate_to_agent":
                return "Working with specialist"
            if tool == "convene_meeting":
                return "Aligning team findings"
            if tool in {"run_expert_team", "recommend_expert_team", "inspect_expert_team", "list_expert_teams"}:
                return "Running expert team"
            if tool in {"file_read", "file_list", "file_write"}:
                return "Working with files"
            if tool in {"python_exec", "shell_exec"}:
                return "Running analysis"
            if tool.startswith(("mcp_", "connector_", "box_")):
                return "Using connected tool"
            return "Working on task"

        if re.match(r"^[A-Za-z0-9_.-]+\s+delegated\s+to\s+", clean):
            return "Consulting specialist"
        if re.match(r"^[A-Za-z0-9_.-]+\s+messaged\s+", clean):
            return "Coordinating with specialist"

        # Clean up "[Team] Phase 1/2: Name (parallel · member1, member2)" -> "Phase 1/2: Name"
        phase_match = re.match(r"^\[[^\]]+\]\s*(Phase\s+\d+/\d+:\s*[^()]+)", clean)
        if phase_match:
            return phase_match.group(1).strip()

        # Strip "[Team Name] " prefix and any trailing parenthetical member lists
        clean = re.sub(r"^\[[^\]]+\]\s*", "", clean)
        clean = re.sub(r"\s*\((?:parallel|serial)\s*·[^)]*\)", "", clean)
        return clean.strip() or "Working on request"

    async def _send_task_result(
        self,
        reply_target: Any,
        task: TaskRecord,
        result: AgentExecutionResult,
        thought_bubble: Any = None,
    ) -> None:
        self._recent_prompts[task.task_id] = (task.user_instruction, result.agent_name)
        if len(self._recent_prompts) > 40:
            oldest_key = next(iter(self._recent_prompts))
            self._recent_prompts.pop(oldest_key, None)

        summary_clean = sanitize_chat_reply_markdown(result.summary.strip()) or "(empty response)"
        lines: list[str] = [summary_clean]
        if result.fallback_notices:
            lines.append("\n".join(result.fallback_notices))

        elapsed = (
            thought_bubble.elapsed_seconds()
            if thought_bubble is not None and hasattr(thought_bubble, "elapsed_seconds")
            else None
        )
        tok_str = format_token_count(result.token_usage.total_tokens)
        dur_str = f" · {elapsed:.1f}s" if elapsed is not None and elapsed > 0.1 else ""
        badge = "OK" if result.success else "ERR"
        footer = f"──────────\n_{badge} {result.agent_name} · {tok_str} tok{dur_str} · #{task.task_id}_"
        lines.append(footer)
        body_md = "\n\n".join(lines)
        action_bar = self._build_response_action_bar(task.task_id)

        if thought_bubble is not None:
            await thought_bubble.finalize(
                body_md,
                sources=None,
                reply_markup=action_bar,
            )
        else:
            safe_md = self.secrets.redact(body_md)
            html_body = markdown_to_telegram_html(
                sanitize_chat_reply_markdown(safe_md),
                allow_code_blocks=False,
                allow_links=False,
            )
            await self._send_safe_text(
                reply_target,
                html_body or "(empty response)",
                reply_markup=action_bar,
                already_html=True,
                quote_user=False,
            )

        # Automatically return generated images/documents back through Telegram
        for artifact_path in result.artifacts:
            p = Path(artifact_path)
            if p.exists() and p.is_file():
                try:
                    is_img = p.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"}
                    with p.open("rb") as f:
                        if is_img and hasattr(reply_target, "reply_photo"):
                            await reply_target.reply_photo(photo=f, caption=f"{p.name}")
                        else:
                            await reply_target.reply_document(document=f, filename=p.name)
                except Exception as exc:
                    logger.warning("Failed sending artifact %s: %s", p, exc)

    def _create_thought_bubble(self, reply_target: Any, initial_label: str = "Starting...") -> Any:
        """Create a clean live milestone tracker (no CoT dropdown, no echoed question)."""
        tg = self

        class _LiveThoughtBubble:
            def __init__(self) -> None:
                self.steps: list[str] = []
                self.status_msg: Any = None
                self._last_edit: float = 0.0
                self._started_at: float = time.monotonic()
                self._draft_id: int = max(1, int(time.time() * 1000) % 2_000_000_000)
                self._using_draft: bool = False
                self._typing_task: asyncio.Task[None] | None = None
                self._closed = False

            def elapsed_seconds(self) -> float:
                return max(0.0, time.monotonic() - self._started_at)

            async def start(self) -> None:
                self._started_at = time.monotonic()
                if tg.application is not None and tg._owner_chat_id is not None:
                    self._typing_task = asyncio.create_task(self._typing_loop())
                    first_milestone = tg._humanize_milestone(initial_label)
                    self.steps.append(first_milestone)
                    init_html = format_milestone_status([], current=first_milestone)
                    if tg._draft_api_supported:
                        ok = await tg._send_message_draft(
                            tg._owner_chat_id, self._draft_id, init_html
                        )
                        if ok:
                            self._using_draft = True
                            self._last_edit = time.monotonic()
                            return
                    try:
                        # Use bot.send_message so Telegram does not quote the user's question
                        self.status_msg = await tg.application.bot.send_message(
                            chat_id=tg._owner_chat_id,
                            text=init_html,
                            parse_mode=ParseMode.HTML,
                        )
                        self._last_edit = time.monotonic()
                    except Exception:
                        self.status_msg = None

            async def _typing_loop(self) -> None:
                while not self._closed and tg.application and tg._owner_chat_id:
                    try:
                        await tg.application.bot.send_chat_action(
                            chat_id=tg._owner_chat_id, action=ChatAction.TYPING
                        )
                    except Exception:
                        pass
                    await asyncio.sleep(4.0)

            async def push_step(self, step_text: str) -> None:
                milestone = tg._humanize_milestone(tg.secrets.redact(step_text.strip()))
                if milestone and (not self.steps or self.steps[-1] != milestone):
                    self.steps.append(milestone)
                now = time.monotonic()
                if now - self._last_edit < 0.7:
                    return
                self._last_edit = now
                html_txt = format_milestone_status(
                    self.steps[:-1],
                    current=self.steps[-1] if self.steps else milestone,
                    elapsed_seconds=self.elapsed_seconds(),
                )
                if not html_txt:
                    return
                if self._using_draft and tg._owner_chat_id is not None:
                    ok = await tg._send_message_draft(tg._owner_chat_id, self._draft_id, html_txt)
                    if ok:
                        return
                    self._using_draft = False
                if self.status_msg is not None and hasattr(self.status_msg, "edit_text"):
                    await tg._edit_safe_html(self.status_msg, html_txt, milestone)

            async def finalize(
                self,
                final_markdown: str,
                sources: list[str] | None = None,
                reply_markup: InlineKeyboardMarkup | None = None,
            ) -> None:
                self._closed = True
                if self._typing_task is not None:
                    self._typing_task.cancel()
                    try:
                        await self._typing_task
                    except asyncio.CancelledError:
                        pass

                safe_md = sanitize_chat_reply_markdown(tg.secrets.redact(final_markdown))
                combined_html = (
                    markdown_to_telegram_html(
                        safe_md,
                        allow_code_blocks=False,
                        allow_links=False,
                    )
                    or "(empty response)"
                )

                if self.status_msg is not None and hasattr(self.status_msg, "edit_text"):
                    chunks = split_telegram_message(combined_html)
                    if len(chunks) == 1:
                        await tg._edit_safe_html(
                            self.status_msg, chunks[0], safe_md, reply_markup=reply_markup
                        )
                    else:
                        await tg._edit_safe_html(self.status_msg, chunks[0], safe_md)
                        for idx, extra_chunk in enumerate(chunks[1:], start=1):
                            rm = reply_markup if idx == len(chunks) - 1 else None
                            await tg._send_safe_text(
                                reply_target,
                                extra_chunk,
                                reply_markup=rm,
                                already_html=True,
                                quote_user=False,
                            )
                else:
                    chunks = split_telegram_message(combined_html)
                    for idx, chunk in enumerate(chunks):
                        rm = reply_markup if idx == len(chunks) - 1 else None
                        await tg._send_safe_text(
                            reply_target,
                            chunk,
                            reply_markup=rm,
                            already_html=True,
                            quote_user=False,
                        )

            finish = finalize

        return _LiveThoughtBubble()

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

        bubble = self._create_thought_bubble(
            update.effective_message, initial_label="Coordinating team pipeline..."
        )
        await bubble.start()

        task, result = await self.orchestrator.run_team_task(
            objective=objective,
            user_id=update.effective_user.id if update.effective_user else None,
            progress_callback=bubble.push_step,
        )
        await self._send_task_result(
            update.effective_message, task, result, thought_bubble=bubble
        )

    async def handle_experts(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        """Browse, inspect, recommend, and run WorkBuddy-style Teams of Experts."""
        if not await self._guard_owner(update):
            return
        args = context.args or []
        sub = args[0].lower() if args else "list"
        mgr = self.orchestrator.expert_teams

        if sub == "list":
            teams = mgr.list_teams()
            lines = [f"**Teams of Experts ({len(teams)}):**"]
            for t in teams:
                wf_names = ", ".join(w.workflow_id for w in t.workflows)
                lines.append(
                    f"• `{t.team_id}` — **{t.display_name}** (`{t.category_id}`, {len(t.members)} roles)\n"
                    f"  {t.description}\n"
                    f"  Workflows: `{wf_names}` | Try: `/experts info {t.team_id}`"
                )
            lines.append("\nRun a team: `/experts run <team_id> <objective>`")
            await self._send_safe_text(update.effective_message, "\n".join(lines))
            return

        if sub == "info":
            if len(args) < 2:
                await self._send_safe_text(
                    update.effective_message, "Usage: `/experts info <team_id>`"
                )
                return
            pkg = mgr.get_team(args[1])
            if pkg is None:
                await self._send_safe_text(
                    update.effective_message, f"Unknown Expert Team `{args[1]}`."
                )
                return
            roster = "\n".join(
                f"- `{m.member_id}` ({m.role}) — **{m.name}**, {m.profession}: {m.responsibility}"
                for m in pkg.members
            )
            wfs = "\n".join(
                f"- `{w.workflow_id}` ({w.name}): "
                + " -> ".join(f"{p.name} [{p.mode}]" for p in w.phases)
                for w in pkg.workflows
            )
            prompts = "\n".join(f"- `{qp}`" for qp in pkg.quick_prompts)
            text = (
                f"**{pkg.display_name}** (`{pkg.team_id}` · `{pkg.category_id}`)\n"
                f"{pkg.description}\n"
                f"Tags: {', '.join(pkg.tags)}\n\n"
                f"**Roster ({len(pkg.members)}):**\n{roster}\n\n"
                f"**SOP Workflows:**\n{wfs}\n\n"
                f"**Quick Prompts:**\n{prompts}\n\n"
                f"Run: `/experts run {pkg.team_id} <objective>`"
            )
            await self._send_safe_text(update.effective_message, text)
            return

        if sub == "recommend":
            intent = " ".join(args[1:]).strip()
            if not intent:
                await self._send_safe_text(
                    update.effective_message, "Usage: `/experts recommend <objective>`"
                )
                return
            rec = mgr.recommend_teams(intent=intent, limit=3)
            recs = rec.get("recommendations") or []
            if not recs:
                await self._send_safe_text(
                    update.effective_message, "No matching Expert Teams found."
                )
                return
            lines = ["**Recommended Expert Teams:**"]
            for r in recs:
                lines.append(
                    f"• `{r['team_id']}` — **{r['display_name']}** (`{r['category_id']}`)\n"
                    f"  {r['description']}\n"
                    f"  Run: `/experts run {r['team_id']} {intent[:80]}`"
                )
            await self._send_safe_text(update.effective_message, "\n".join(lines))
            return

        if sub == "runs":
            team_filter = args[1] if len(args) > 1 else None
            runs = mgr.list_runs(team_id=team_filter, limit=8)
            if not runs:
                await self._send_safe_text(
                    update.effective_message, "No Expert Team runs recorded yet."
                )
                return
            lines = ["**Recent Expert Team Runs:**"]
            for r in runs:
                lines.append(
                    f"• `{r['run_id']}` | `{r['team_id']}` (`{r['workflow_id']}`) — "
                    f"`{r['status']}` · {r['total_tokens']} tokens\n"
                    f"  {str(r['objective'])[:90]}"
                )
            await self._send_safe_text(update.effective_message, "\n".join(lines))
            return

        if sub == "run":
            if len(args) < 3:
                await self._send_safe_text(
                    update.effective_message,
                    "Usage: `/experts run <team_id> [--workflow <wf_id>] <objective>`",
                )
                return
            team_id = args[1]
            rest = args[2:]
            workflow_id = None
            if len(rest) >= 2 and rest[0] in ("--workflow", "-w"):
                workflow_id = rest[1]
                rest = rest[2:]
            objective = " ".join(rest).strip()
            if not objective:
                await self._send_safe_text(
                    update.effective_message,
                    "Usage: `/experts run <team_id> [--workflow <wf_id>] <objective>`",
                )
                return

            bubble = self._create_thought_bubble(
                update.effective_message,
                initial_label=f"Summoning Expert Team `{team_id}`...",
            )
            await bubble.start()
            task, result = await self.orchestrator.run_expert_team_task(
                team_id=team_id,
                objective=objective,
                workflow_id=workflow_id,
                user_id=update.effective_user.id if update.effective_user else None,
                progress_callback=bubble.push_step,
            )
            await self._send_task_result(
                update.effective_message, task, result, thought_bubble=bubble
            )
            return

        await self._send_safe_text(
            update.effective_message,
            "Usage:\n"
            "/experts list\n"
            "/experts info `<team_id>`\n"
            "/experts recommend `<objective>`\n"
            "/experts run `<team_id>` `[--workflow <wf_id>]` `<objective>`\n"
            "/experts runs `[team_id]`",
        )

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
                "/memory update <category> <id> <new_text>\n/memory delete <category> <id>\n"
                "/memory cortex <snapshot|consolidate|read <query>>",
            )
            return
        sub = args[0].lower()
        mem = self.orchestrator.memory
        if sub == "cortex":
            c_sub = args[1].lower() if len(args) > 1 else "snapshot"
            cortex = self.orchestrator.cortex
            if c_sub == "snapshot":
                await self._send_safe_text(
                    update.effective_message,
                    "**Cortex Memory Frozen Snapshot:**\n" + cortex.get_frozen_snapshot(),
                )
            elif c_sub == "consolidate":
                stats = cortex.maintain_and_consolidate()
                await self._send_safe_text(
                    update.effective_message,
                    f"**Cortex Memory Maintenance Complete:** `{stats}`",
                )
            elif c_sub == "read":
                q = " ".join(args[2:]).strip()
                hits = cortex.retrieve_relevant_context(q or "overview")
                body = (
                    "\n".join(
                        f"- **{m.title}** (`{m.rel_path}`, score={m.score:.1f}):\n{m.content[:400]}"
                        for m in hits
                    )
                    if hits
                    else "(no matching entries)"
                )
                await self._send_safe_text(
                    update.effective_message,
                    "**Cortex Selective Retrieval:**\n" + body,
                )
            else:
                await self._send_safe_text(
                    update.effective_message,
                    "Usage: `/memory cortex <snapshot|consolidate|read <query>>`",
                )
            return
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
                "Memory updated." if ok else "Record not found.",
            )
        elif sub == "delete" and len(args) >= 3:
            cat, rec_id = args[1], args[2]
            ok = mem.delete_memory(cat, rec_id)
            await self._send_safe_text(
                update.effective_message,
                "Memory deleted." if ok else "Record not found.",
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
            "Persistent Drive Files\n\nUploads:\n"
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
                update.effective_message, "Installed Skills:\n" + "\n".join(lines)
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
                update.effective_message, f"Installed skill '{meta.name}' at {meta.path.name}."
            )
        else:
            await self._send_safe_text(
                update.effective_message,
                "Usage: /skills [list | info <name> | add <name> <markdown>]",
            )

    async def _apply_approval_side_effects(self, req: Any, approved: bool) -> str:
        """Apply post-approval side effects such as AI providers, custom tools, and content publishing."""
        if not req:
            return ""
        try:
            self.orchestrator.audit.log_event(
                event_type="approval_resolved",
                actor="owner",
                severity="info",
                task_id=req.task_id,
                details={"approval_id": req.approval_id, "approved": approved, "op": req.operation_type},
            )
        except Exception:
            pass

        if req.task_id == "ai_discovery" and isinstance(req.payload, dict):
            prov = str(req.payload.get("provider", "")).strip()
            model_id = str(req.payload.get("model_id", "")).strip()
            base_url = str(req.payload.get("base_url", "")).strip()
            cand_id = str(req.payload.get("candidate_id", "")).strip()
            if approved and prov and model_id and base_url:
                from multi_agent_system.core.model_router import ModelProfile

                self.orchestrator.gateway.register_external_provider(
                    ModelProfile(
                        registry_id=f"{prov}:{model_id}",
                        provider=prov,
                        model_id=model_id,
                        base_url=base_url,
                        is_free=True,
                        supports_tools=bool(req.payload.get("supports_tools", True)),
                        context_window=int(req.payload.get("context_window", 32768) or 32768),
                        cost_tier=0,
                        avg_latency_ms=float(req.payload.get("latency_ms", 0) or 0),
                        status="active",
                    ),
                    api_key=(
                        self.secrets.get(req.payload["api_key_secret_name"])
                        if req.payload.get("api_key_secret_name")
                        else None
                    ),
                )
                if cand_id:
                    self.orchestrator.db.execute(
                        "UPDATE discovered_providers SET approval_status='approved' WHERE candidate_id=?",
                        (cand_id,),
                    )
                return f"\nRegistered `{prov}/{model_id}` into active ModelGateway & ModelRouter."
            elif not approved and cand_id:
                self.orchestrator.db.execute(
                    "UPDATE discovered_providers SET approval_status='rejected' WHERE candidate_id=?",
                    (cand_id,),
                )
                return "\nMarked discovered provider candidate as rejected."

        if req.task_id == "self_improvement" and isinstance(req.payload, dict):
            tool_id = str(req.payload.get("tool_id", "")).strip()
            if approved and tool_id:
                ok, msg = self.orchestrator.self_improvement.activate_approved_tool(
                    tool_id,
                    self.orchestrator.tool_registry,
                    self.orchestrator.manager.permitted_tool_names,
                )
                return f"\n{msg}" if ok else f"\nActivation failed: {msg}"
            elif not approved and tool_id:
                self.orchestrator.self_improvement.reject_tool(tool_id)
                return f"\nMarked proposed tool `{tool_id}` as rejected."

        if req.task_id == "content_publish" and isinstance(req.payload, dict):
            draft_id = str(req.payload.get("draft_id", "")).strip()
            if approved and draft_id:
                ok, msg = await self.orchestrator.content.publish_approved_draft(draft_id)
                return f"\n{msg}" if ok else f"\nPublish failed: {msg}"
            elif not approved and draft_id:
                self.orchestrator.content.reject_draft(draft_id)
                return f"\nMarked content draft `{draft_id}` as rejected."

        return ""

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
        note = await self._apply_approval_side_effects(req, approved=True)
        await self._send_safe_text(
            update.effective_message,
            f"Approved `{req.approval_id}` for task `{req.task_id}`.{note}",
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
        note = await self._apply_approval_side_effects(req, approved=False)
        await self._send_safe_text(
            update.effective_message,
            f"Rejected `{req.approval_id}` for task `{req.task_id}`.{note}",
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
                    "Simular Box OAuth Sign-In\n"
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
            await self._auto_cloud_backup()
            await self._send_safe_text(
                update.effective_message,
                f"{'OK' if ok else 'WARN'} Box connection: {msg}",
            )
        except Exception as exc:
            await self._send_safe_text(update.effective_message, f"Box OAuth failed: {exc}")

    async def _post_update_refresh(self) -> tuple[list[str], tuple[bool, str] | None]:
        """Deep hot-reload: reload modules, rebind classes, rebuild tools/agents, and resync handlers."""
        from multi_agent_system.agents.manager import ManagerAgent
        from multi_agent_system.core import agent_factory as _af_mod
        from multi_agent_system.core import agent_registry as _ar_mod
        from multi_agent_system.core import ai_discovery as _disc_mod
        from multi_agent_system.core import collaboration as _col_mod
        from multi_agent_system.core import model_gateway as _gw_mod
        from multi_agent_system.core import model_router as _mr_mod
        from multi_agent_system.core import content_studio as _cs_mod
        from multi_agent_system.core import orchestrator as _orch_mod
        from multi_agent_system.core import permissions as _perm_mod
        from multi_agent_system.core import polyglot_bridge as _poly_mod
        from multi_agent_system.core import scheduler as _sched_mod
        from multi_agent_system.core import security_audit as _aud_mod
        from multi_agent_system.core import self_improvement as _si_mod
        from multi_agent_system.core import task_manager as _tm_mod
        from multi_agent_system.core.updater import hot_reload_modules
        from multi_agent_system.files import file_manager as _fm_mod
        from multi_agent_system.integrations import bot_factory as _bf_mod
        from multi_agent_system.integrations import box_mcp as _box_mod
        from multi_agent_system.integrations import connectors as _conn_mod
        from multi_agent_system.integrations import mcp_catalog as _cat_mod
        from multi_agent_system.integrations import mcp_manager as _mcp_mod
        from multi_agent_system.integrations import telegram as _tg_mod
        from multi_agent_system.integrations import web_research as _web_mod
        from multi_agent_system.memory import cortex_memory as _cm_mod
        from multi_agent_system.skills import skill_manager as _sm_mod

        reloaded = hot_reload_modules()

        orch = self.orchestrator
        self.__class__ = _tg_mod.TelegramControlCentre
        orch.__class__ = _orch_mod.Orchestrator
        orch.gateway.__class__ = _gw_mod.ModelGateway
        orch.gateway.router.__class__ = _mr_mod.ModelRouter
        orch.permissions.__class__ = _perm_mod.PermissionManager
        orch.tasks.__class__ = _tm_mod.TaskManager
        orch.files.__class__ = _fm_mod.FileManager
        orch.skills.__class__ = _sm_mod.SkillManager
        orch.cortex.__class__ = _cm_mod.CortexMemoryEngine
        orch.polyglot.__class__ = _poly_mod.PolyglotBridge
        orch.audit.__class__ = _aud_mod.SecurityAuditLogger
        orch.self_improvement.__class__ = _si_mod.SelfImprovementEngine
        orch.content.__class__ = _cs_mod.ContentStudio
        orch.secrets.attach_polyglot_bridge(orch.polyglot)
        orch.registry.__class__ = _ar_mod.AgentRegistry
        orch.factory.__class__ = _af_mod.AgentFactory
        orch.collaboration.__class__ = _col_mod.CollaborationEngine
        orch.discovery.__class__ = _disc_mod.AIDiscoveryService
        orch.scheduler.__class__ = _sched_mod.BackgroundScheduler
        orch.bot_factory.__class__ = _bf_mod.TelegramBotFactory
        orch.mcp_manager.__class__ = _mcp_mod.MCPManager
        orch.mcp_catalog.__class__ = _cat_mod.MCPCatalog
        orch.connectors.__class__ = _conn_mod.ConnectorManager
        orch.box.__class__ = _box_mod.BoxMCPIntegration
        orch.web_research.__class__ = _web_mod.WebResearchAdapter
        orch.secrets.load_vault_secrets(orch.db)

        if orch.settings.default_task_token_budget < 200000:
            orch.settings.default_task_token_budget = 250000
            orch.settings.save_runtime_config()

        # Rebuild tool registry and re-instantiate Central Manager & dynamic resolver
        orch.tool_registry = orch._build_tool_registry()
        orch.manager = ManagerAgent(
            gateway=orch.gateway,
            memory=orch.memory,
            skills=orch.skills,
            tasks=orch.tasks,
            permissions=orch.permissions,
            tool_registry=orch.tool_registry,
            cortex_memory=orch.cortex,
        )
        orch.self_improvement.load_active_generated_tools(
            orch.tool_registry, orch.manager.permitted_tool_names
        )
        orch.agents = {"manager": orch.manager}
        orch.collaboration.invoke_agent_fn = orch._invoke_any_agent
        orch.skills.discover_skills()

        if self.application is not None:
            self.application.handlers.clear()
            self._register_handlers(self.application)
            await self._register_bot_menu(self.application)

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
                f"{msg}\n\nTip: You can also send `pmas_update.tar.gz` directly in this chat to update live!",
            )
            return
        reloaded, box_status = await self._post_update_refresh()
        box_line = (
            f"\nBox: {'OK:' if box_status[0] else 'WARN:'} {box_status[1]}"
            if box_status
            else ""
        )
        await self._send_safe_text(
            update.effective_message,
            f"Updated Drive codebase: {msg}\nReloaded {len(reloaded)} modules and refreshed skills.{box_line}",
        )

    async def _auto_cloud_backup(self) -> None:
        """Persist encrypted cloud snapshot when GITHUB_BACKUP_TOKEN is configured."""
        from multi_agent_system.memory.cloud_sync import CloudStateSync

        sync = CloudStateSync(settings=self.settings, secrets=self.secrets)
        if sync.is_configured():
            try:
                await sync.backup_to_gist(db=self.orchestrator.db)
            except Exception as exc:
                logger.warning("Auto cloud backup failed: %s", exc)

    async def _delete_secret_message(self, update: Update) -> None:
        """Delete user's secret-containing Telegram message so credentials never sit in chat."""
        if update.effective_message and hasattr(update.effective_message, "delete"):
            try:
                await update.effective_message.delete()
            except Exception:
                pass

    async def handle_mcp(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        """Universal MCP Hub command: list, search global registries, add, connect, auth, tools."""
        if not await self._guard_owner(update):
            return
        args = context.args or []
        sub = args[0].lower() if args else "list"
        mgr = self.orchestrator.mcp_manager
        cat = self.orchestrator.mcp_catalog

        if sub == "list":
            statuses = mgr.list_server_statuses()
            srv_lines = [
                f"• **{s['name']}** (`{s['transport']}`) — {'Connected' if s['connected'] else '' + s['status']} ({s['tool_count']} tools)"
                for s in statuses
            ] or ["(none)"]
            cat_ids = ", ".join(f"`{k}`" for k in sorted(cat.builtin))
            await self._send_safe_text(
                update.effective_message,
                "**Registered MCP Servers**\n"
                + "\n".join(srv_lines)
                + f"\n\n**1-Click Built-in Catalog:** {cat_ids}\n"
                + "Use `/mcp search <query>`, `/mcp add <catalog_id_or_url>`, `/mcp auth <KEY> <VALUE>`, or paste `{\"mcpServers\": ...}` JSON.",
            )
            return

        if sub == "search" and len(args) >= 2:
            query = " ".join(args[1:]).strip()
            res = await cat.search_global_registries(query, limit=6)
            lines = [f"**Global MCP Search:** `{query}`"]
            if res["builtin_matches"]:
                lines.append("\n**Built-in 1-Click Catalog:**")
                for b in res["builtin_matches"]:
                    req = f" (needs: {', '.join(b['required_secrets'])})" if b["required_secrets"] else ""
                    lines.append(f"• `{b['id']}` — {b['description']}{req}")
            if res["global_registry_matches"]:
                lines.append("\n**Official MCP Registry & Smithery:**")
                for r in res["global_registry_matches"]:
                    loc = r.get("url") or r.get("package") or ""
                    lines.append(f"• **{r['name']}** (`{r['source']}`, `{r['transport']}`): {r['description']} `{loc}`")
            if not res["builtin_matches"] and not res["global_registry_matches"]:
                lines.append("No matching MCP servers found.")
            await self._send_safe_text(update.effective_message, "\n".join(lines))
            return

        if sub == "add" and len(args) >= 2:
            raw_rest = " ".join(args[1:]).strip()
            try:
                if raw_rest.startswith("{"):
                    cfgs = mgr.import_mcp_json(raw_rest)
                    results = []
                    for cfg in cfgs:
                        ok, msg = await mgr.connect_server(cfg.name)
                        results.append(f"• `{cfg.name}` ({cfg.transport}): {'OK' if ok else 'WARN'} {msg}")
                    await self._send_safe_text(
                        update.effective_message, "Imported MCP config:\n" + "\n".join(results)
                    )
                elif len(args) >= 3 and args[2].startswith(("http://", "https://")):
                    name, url = args[1], args[2]
                    auth_key = args[3] if len(args) >= 4 else None
                    cfg = cat.install_remote_url(name, url, auth_secret_key=auth_key)
                    ok, msg = await mgr.connect_server(cfg.name)
                    await self._send_safe_text(
                        update.effective_message,
                        f"Registered `{cfg.name}` (`{cfg.transport}`): {'OK' if ok else 'WARN'} {msg}",
                    )
                else:
                    cfg = cat.install_from_catalog(args[1])
                    ok, msg = await mgr.connect_server(cfg.name)
                    req = cat.builtin[cfg.name].required_secrets
                    hint = (
                        f"\nSet credentials via: `/mcp auth {req[0]} <value>`"
                        if (not ok and req)
                        else ""
                    )
                    await self._send_safe_text(
                        update.effective_message,
                        f"Installed `{cfg.name}` (`{cfg.transport}`): {'OK' if ok else 'WARN'} {msg}{hint}",
                    )
            except Exception as exc:
                await self._send_safe_text(update.effective_message, f"Failed adding MCP: {exc}")
            return

        if sub == "connect" and len(args) >= 2:
            name = args[1].strip().lower()
            ok, msg = await (
                self.orchestrator.box.connect() if name == "box" else mgr.connect_server(name)
            )
            await self._send_safe_text(
                update.effective_message, f"{'OK' if ok else 'WARN'} `{name}`: {msg}"
            )
            return

        if sub == "remove" and len(args) >= 2:
            name = args[1].strip().lower()
            await mgr.disconnect_server(name)
            ok = mgr.remove_server(name)
            await self._send_safe_text(
                update.effective_message,
                f"Removed `{name}`." if ok else f"Server `{name}` not found.",
            )
            return

        if sub == "tools":
            q = " ".join(args[1:]).strip()
            hits = mgr.search_tools(q, limit=20)
            lines = [f"• `{t.server_name}.{t.name}` — {t.description[:100]}" for t in hits] or ["(no connected tools matched)"]
            await self._send_safe_text(
                update.effective_message, "**MCP Tools**\n" + "\n".join(lines)
            )
            return

        if sub == "auth" and len(args) >= 3:
            key = args[1].strip()
            val = " ".join(args[2:]).strip()
            self.secrets.set_vault_secret(self.orchestrator.db, key, val)
            await self._delete_secret_message(update)
            await self._auto_cloud_backup()
            await self._send_safe_text(
                update.effective_message,
                f"Saved `{key}` in encrypted SQLite vault (your message was auto-deleted).",
            )
            return

        await self._send_safe_text(
            update.effective_message,
            "Usage: `/mcp [list | search <q> | add <id|name url|json> | connect <name> | remove <name> | tools [q] | auth <KEY> <VALUE>]`",
        )

    async def handle_connectors(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        """Manage direct REST/OAuth/Webhook connectors from Telegram."""
        if not await self._guard_owner(update):
            return
        args = context.args or []
        sub = args[0].lower() if args else "list"
        cm = self.orchestrator.connectors

        if sub == "list":
            items = cm.list_connectors()
            lines = [
                f"• **{c['name']}** (`{c['kind']}`) — {'Ready' if c['configured'] else 'Needs `' + str(c['auth_secret_key']) + '`'}\n  Actions: {', '.join(c['actions']) or 'generic REST'}"
                for c in items
            ]
            await self._send_safe_text(
                update.effective_message,
                "**API & Webhook Connectors**\n"
                + "\n".join(lines)
                + "\n\nUse `/connectors auth <KEY> <VALUE>`, `/connectors add <name> <base_url> [AUTH_KEY]`, or `/connectors call <name> <action> [json]`.",
            )
            return

        if sub == "auth" and len(args) >= 3:
            key = args[1].strip()
            val = " ".join(args[2:]).strip()
            self.secrets.set_vault_secret(self.orchestrator.db, key, val)
            await self._delete_secret_message(update)
            await self._auto_cloud_backup()
            await self._send_safe_text(
                update.effective_message,
                f"Saved `{key}` in encrypted SQLite vault (your message was auto-deleted).",
            )
            return

        if sub == "add" and len(args) >= 3:
            from multi_agent_system.integrations.connectors import ConnectorConfig

            name, base_url = args[1], args[2]
            auth_key = args[3] if len(args) >= 4 else None
            cfg = cm.register_connector(
                ConnectorConfig(
                    name=name,
                    kind="rest",
                    base_url=base_url,
                    auth_secret_key=auth_key,
                    description=f"Custom REST/Webhook connector ({base_url})",
                )
            )
            await self._send_safe_text(
                update.effective_message,
                f"Registered connector `{cfg.name}` -> `{cfg.base_url}`",
            )
            return

        if sub == "call" and len(args) >= 3:
            cname, action = args[1], args[2]
            raw_json = " ".join(args[3:]).strip() if len(args) >= 4 else "{}"
            try:
                params = json.loads(raw_json) if raw_json else {}
                res = await cm.call_connector(cname, action, params)
                await self._send_safe_text(
                    update.effective_message,
                    f"Connector `{cname}.{action}` (HTTP {res['status_code']}):\n```json\n{res['output'][:2500]}\n```",
                )
            except Exception as exc:
                await self._send_safe_text(update.effective_message, f"Connector call failed: {exc}")
            return

        await self._send_safe_text(
            update.effective_message,
            "Usage: `/connectors [list | auth <KEY> <VALUE> | add <name> <url> [KEY] | call <name> <action> [json]]`",
        )

    async def handle_backup(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        """Create or restore an encrypted cloud snapshot (for Heroku ephemeral dynos)."""
        if not await self._guard_owner(update):
            return
        from multi_agent_system.memory.cloud_sync import CloudStateSync

        sync = CloudStateSync(settings=self.settings, secrets=self.secrets)
        if not sync.is_configured():
            await self._send_safe_text(
                update.effective_message,
                "Cloud backup requires `GITHUB_BACKUP_TOKEN` (a GitHub PAT with `gist` scope) "
                "set in Heroku Config Vars or `/mcp auth GITHUB_BACKUP_TOKEN <token>`.",
            )
            return

        args = context.args or []
        if args and args[0].lower() == "restore":
            ok, msg = await sync.restore_from_gist()
            if ok:
                self.secrets.load_vault_secrets(self.orchestrator.db)
                self.orchestrator.mcp_manager.reload_configs()
            await self._send_safe_text(
                update.effective_message, f"{'OK' if ok else 'WARN'} {msg}"
            )
            return

        ok, msg = await sync.backup_to_gist(db=self.orchestrator.db)
        await self._send_safe_text(
            update.effective_message, f"{'OK' if ok else 'WARN'} {msg}"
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
        data = query.data
        if data.startswith("approve:") or data.startswith("reject:"):
            action, _, apr_id = data.partition(":")
            approved = action == "approve"
            req = self.orchestrator.permissions.resolve_approval(apr_id, approved=approved)
            note = await self._apply_approval_side_effects(req, approved=approved) if req else ""
            status_txt = (
                f"{'APPROVED' if approved else 'REJECTED'} `{apr_id}`{note}"
                if req
                else f"Approval `{apr_id}` not found."
            )
            await query.edit_message_text(text=status_txt)
            return

        msg_target = getattr(query, "message", None) or update.effective_message
        if data == "ui:home":
            await self._send_safe_text(
                msg_target,
                self._build_dashboard_text(),
                reply_markup=self._build_dashboard_keyboard(),
            )
        elif data == "ui:agents":
            await self.handle_agents(update, context)
        elif data == "ui:status":
            await self.handle_status(update, context)
        elif data == "ui:models":
            await self.handle_models(update, context)
        elif data == "ui:memory":
            snapshot = self.orchestrator.cortex.get_frozen_snapshot()
            await self._send_safe_text(msg_target, "**Cortex Core Snapshot:**\n" + snapshot)
        elif data == "ui:audit":
            await self.handle_audit(update, context)
        elif data == "ui:content":
            await self.handle_content(update, context)
        elif data == "ui:discover":
            await self.handle_discover(update, context)
        elif data == "ui:budget":
            await self.handle_budget(update, context)
        elif data.startswith("ui:switch:"):
            target = data.split("ui:switch:", 1)[1].lower().strip()
            target_agent = self.orchestrator.get_agent(target)
            if target_agent is not None:
                self.active_agent = target
                await self._send_safe_text(
                    msg_target,
                    f"Switched active chat target to `{target}` ({target_agent.role}).",
                )
            else:
                await self._send_safe_text(msg_target, f"Agent `{target}` is not active.")
        elif data.startswith("ui:mode:"):
            mode = data.split("ui:mode:", 1)[1].lower().strip()
            if mode in {"concise", "balanced", "deep"}:
                self.response_mode = mode
                await self._send_safe_text(
                    msg_target,
                    self._build_dashboard_text(),
                    reply_markup=self._build_dashboard_keyboard(),
                )
        elif data.startswith("act:"):
            parts = data.split(":", 2)
            if len(parts) == 3:
                act_kind, t_id = parts[1], parts[2]
                saved = self._recent_prompts.get(t_id)
                if not saved:
                    await self._send_safe_text(
                        msg_target, "Original prompt expired from memory; resend your message."
                    )
                    return
                orig_prompt, orig_agent = saved
                uid = update.effective_user.id if update.effective_user else None
                if act_kind == "team":
                    bubble = self._create_thought_bubble(
                        msg_target, initial_label="Escalating to team..."
                    )
                    await bubble.start()
                    task, result = await self.orchestrator.run_team_task(
                        objective=orig_prompt, user_id=uid, progress_callback=bubble.push_step
                    )
                    await self._send_task_result(msg_target, task, result, thought_bubble=bubble)
                    return
                if act_kind == "shorter":
                    prompt_to_run = (
                        f"Condense the answer into crisp, high-signal bullet points: {orig_prompt}"
                    )
                elif act_kind == "deeper":
                    prompt_to_run = (
                        f"Provide a deep, comprehensive technical & strategic breakdown for: {orig_prompt}"
                    )
                else:
                    prompt_to_run = orig_prompt
                await self._run_and_report_task(
                    msg_target,
                    instruction=prompt_to_run,
                    agent_name=orig_agent,
                    user_id=uid,
                    apply_mode_prefix=False,
                )

    async def handle_budget(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        if not args:
            wd = self.orchestrator.audit.run_watchdog_check(
                self.orchestrator.gateway, self.orchestrator.permissions
            )
            await self._send_safe_text(
                update.effective_message,
                f"**Token Budget Settings**\n"
                f"• Per-Task Token Budget: `{self.settings.default_task_token_budget:,}`\n"
                f"• Daily Background Cap: `{self.settings.daily_background_token_budget:,}`\n"
                f"• Today's Total Spend: `{wd['daily_tokens']:,} / {wd['daily_token_cap']:,}`\n\n"
                "Update live with `/budget <new_task_tokens>` (e.g. `/budget 350000`).",
            )
            return
        try:
            new_val = max(10000, int(args[0].replace(",", "")))
        except ValueError:
            await self._send_safe_text(update.effective_message, "Usage: `/budget <integer_tokens>`")
            return
        self.settings.default_task_token_budget = new_val
        self.settings.save_runtime_config()
        await self._send_safe_text(
            update.effective_message,
            f"Updated per-task token budget to `{new_val:,}` tokens (saved to runtime config).",
        )

    async def handle_meeting(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        if not args:
            await self._send_safe_text(
                update.effective_message,
                "Usage: `/meeting <topic>` or `/meeting <project_slug> <topic>`",
            )
            return

        active_specs = self.orchestrator.registry.list_agents(status="active")
        known_projects = {s.project_slug for s in active_specs if s.project_slug}
        if len(args) >= 2 and args[0].lower() in known_projects:
            project_slug = args[0].lower()
            topic = " ".join(args[1:]).strip()
            participants = [
                s.agent_id for s in active_specs if s.project_slug == project_slug
            ]
        else:
            project_slug = next((s.project_slug for s in active_specs if s.project_slug), "general")
            topic = " ".join(args).strip()
            participants = [s.agent_id for s in active_specs[:4]]

        if not participants:
            await self._send_safe_text(
                update.effective_message,
                "No active dynamic specialists found yet. Run `/team <objective>` first or ask Manager to assemble a team.",
            )
            return

        from multi_agent_system.agents.base_agent import ExecutionContext
        from multi_agent_system.core.task_manager import TaskStatus

        task = self.orchestrator.tasks.create_task(
            user_instruction=f"Meeting: {topic}",
            assigned_agent="manager",
        )
        self.orchestrator.tasks.update_status(task.task_id, TaskStatus.RUNNING)
        bubble = self._create_thought_bubble(
            update.effective_message, initial_label=f"Convening meeting ({len(participants)} specialists)..."
        )
        await bubble.start()
        try:
            ctx = ExecutionContext(
                task_id=task.task_id,
                session_id="telegram_meeting",
                user_id=update.effective_user.id if update.effective_user else None,
                project_slug=project_slug,
                progress_callback=bubble.push_step,
            )
            summary = await self.orchestrator.collaboration.convene_meeting(
                topic=topic,
                participant_ids=participants,
                ctx=ctx,
                project_slug=project_slug,
            )
            self.orchestrator.tasks.update_status(
                task.task_id,
                TaskStatus.COMPLETED,
                results={"meeting_id": summary.meeting_id, "summary": summary.consensus[:1000]},
            )
            minority_txt = (
                "\n".join(f"- {m}" for m in summary.minority_opinions)
                if summary.minority_opinions
                else "(none)"
            )
            text = (
                f"**Meeting Summary (`{summary.meeting_id}` | project=`{project_slug}`)**\n"
                f"**Participants:** {', '.join(summary.participants)}\n"
                f"**Rounds:** {len(summary.rounds)} | **Tokens:** {summary.total_tokens}\n\n"
                f"**Consensus & Decision:**\n{summary.consensus}\n\n"
                f"**Minority / Open Risks:**\n{minority_txt}"
            )
            await bubble.finish(text)
        except Exception as exc:
            self.orchestrator.tasks.update_status(task.task_id, TaskStatus.FAILED, error=str(exc))
            await bubble.finish(f"Meeting failed: {exc}")

    async def handle_bots(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        sub = args[0].lower() if args else "list"
        bf = self.orchestrator.bot_factory

        if sub == "list":
            bots = bf.list_sub_bots()
            lines = [
                f"• @{b.username} (`{b.bot_id}`) role=`{b.role_or_department}` agent=`{b.assigned_agent_id}` status=`{b.status}` forward={'ON' if b.forwarding_enabled else 'OFF'}"
                for b in bots
            ] or ["(no sub-bots registered yet)"]
            await self._send_safe_text(
                update.effective_message,
                "**Connected Sub-Bots:**\n"
                + "\n".join(lines)
                + "\n\nCommands: `/bots create <role>`, `/bots register <role> <BOT_TOKEN> [agent_id]`, `/bots stop <bot_id>`, `/bots forward <bot_or_role> <on|off>`",
            )
        elif sub == "create" and len(args) >= 2:
            role = " ".join(args[1:]).strip()
            await self._send_safe_text(update.effective_message, bf.botfather_instructions(role))
        elif sub == "register" and len(args) >= 3:
            role = args[1]
            token = args[2]
            assigned_agent = args[3] if len(args) >= 4 else "manager"
            await self._delete_secret_message(update)
            try:
                rec = await bf.register_sub_bot(
                    role_or_department=role,
                    bot_token=token,
                    assigned_agent_id=assigned_agent,
                    start_polling=True,
                )
                await self._auto_cloud_backup()
                await self._send_safe_text(
                    update.effective_message,
                    f"Sub-bot @{rec.username} (`{rec.bot_id}`) registered for `{rec.role_or_department}` -> `{rec.assigned_agent_id}` and polling live! (Token message deleted & encrypted.)",
                )
            except Exception as exc:
                await self._send_safe_text(update.effective_message, f"Failed registering sub-bot: {exc}")
        elif sub == "stop" and len(args) >= 2:
            ok = await bf.stop_sub_bot(args[1])
            await self._send_safe_text(
                update.effective_message,
                f"Stopped sub-bot `{args[1]}`." if ok else f"Sub-bot `{args[1]}` not found.",
            )
        elif sub == "forward" and len(args) >= 3:
            enabled = args[2].lower() in {"on", "true", "yes", "1"}
            ok = bf.set_forwarding(args[1], enabled)
            await self._send_safe_text(
                update.effective_message,
                f"Forwarding {'ENABLED' if enabled else 'DISABLED'} for `{args[1]}`."
                if ok
                else f"Sub-bot matching `{args[1]}` not found.",
            )
        else:
            await self._send_safe_text(
                update.effective_message,
                "Usage: `/bots [list | create <role> | register <role> <token> [agent_id] | stop <bot_id> | forward <name> <on|off>]`",
            )

    async def handle_discover(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        disc = self.orchestrator.discovery
        if args and args[0].lower() == "status":
            rows = disc.list_discovered(limit=15)
            lines = [
                f"• `{r['candidate_id']}` `{r['provider_name']}/{r['model_id']}` [test={r['test_status']}, approval={r['approval_status']}]"
                for r in rows
            ] or ["(no discovered candidates recorded yet)"]
            await self._send_safe_text(
                update.effective_message, "**Discovered AI Providers:**\n" + "\n".join(lines)
            )
            return

        await self._send_safe_text(
            update.effective_message, "Running Free AI API Discovery & Testing cycle..."
        )
        summary = await disc.run_discovery_cycle()
        or_info = summary.get("openrouter_free", {}) or {}
        await self._send_safe_text(
            update.effective_message,
            f"Discovery Cycle Complete:\n"
            f"• OpenRouter free models verified: {len(or_info.get('verified', []))}\n"
            f"• Web free API findings staged: {summary.get('web_findings_count', 0)}\n"
            f"• Unavailable configured providers: {', '.join(summary.get('unavailable_providers', [])) or 'none'}",
        )

    async def handle_autonomy(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        sched = self.orchestrator.scheduler
        sub = args[0].lower() if args else "status"
        if sub == "status":
            jobs = sched.list_jobs()
            lines = [
                f"• `{j['job_name']}`: {'ENABLED' if j['enabled'] else 'DISABLED'} | every {j['interval_seconds']}s | last={j['last_status']} ({j['last_run_at'] or 'never'})"
                for j in jobs
            ] or ["(no jobs configured)"]
            await self._send_safe_text(
                update.effective_message,
                f"**Autonomous Background Scheduler** (daily budget={self.settings.daily_background_token_budget} tokens):\n"
                + "\n".join(lines)
                + "\n\nUse `/autonomy enable <job>`, `/autonomy disable <job>`, or `/autonomy run <job>`.",
            )
        elif sub in ("enable", "disable") and len(args) >= 2:
            enabled = sub == "enable"
            ok = sched.set_job_enabled(args[1], enabled)
            await self._send_safe_text(
                update.effective_message,
                f"Job `{args[1]}` {'enabled' if enabled else 'disabled'}."
                if ok
                else f"Unknown job `{args[1]}`.",
            )
        elif sub == "run" and len(args) >= 2:
            res = await sched.run_job_now(args[1])
            await self._send_safe_text(update.effective_message, f"Job `{args[1]}`: {res}")
        else:
            await self._send_safe_text(
                update.effective_message,
                "Usage: `/autonomy [status | enable <job> | disable <job> | run <job>]`",
            )

    async def handle_audit(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        sub = args[0].lower() if args else "watchdog"
        audit = self.orchestrator.audit

        if sub == "verify":
            ok, cnt, msg = audit.verify_chain()
            await self._send_safe_text(
                update.effective_message,
                f"{'OK:' if ok else 'TAMPERED:'} **Audit Hash-Chain Verification ({cnt} entries):**\n{msg}",
            )
        elif sub == "recent":
            lim = int(args[1]) if len(args) > 1 and args[1].isdigit() else 12
            rows = audit.list_recent(limit=min(lim, 30))
            lines = [
                f"• `#{r['id']}` [{r['severity'].upper()}] `{r['event_type']}` by `{r['actor']}` ({r['created_at'][:19]})"
                for r in rows
            ] or ["(no security audit entries yet)"]
            await self._send_safe_text(
                update.effective_message, "**Recent Security Audit Events:**\n" + "\n".join(lines)
            )
        else:
            wd = audit.run_watchdog_check(
                gateway=self.orchestrator.gateway,
                permissions=self.orchestrator.permissions,
            )
            alerts = "\n".join(f"- {a}" for a in wd["alerts"]) if wd["alerts"] else "None"
            await self._send_safe_text(
                update.effective_message,
                f"**Security & Production Watchdog**\n"
                f"• Status: {'HEALTHY' if wd['healthy'] else 'ALERTS ACTIVE'}\n"
                f"• Audit Chain: {'Intact' if wd['chain_ok'] else 'BROKEN'} ({wd['audit_entries']} entries)\n"
                f"• Daily Token Spend: `{wd['daily_tokens']} / {wd['daily_token_cap']}`\n"
                f"• Pending Approvals: {wd['pending_approvals']}\n"
                f"• Alerts:\n{alerts}",
            )

    async def handle_content(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        args = context.args or []
        sub = args[0].lower() if args else "list"
        cs = self.orchestrator.content

        if sub == "list":
            drafts = cs.list_drafts(limit=12)
            lines = [
                f"• `{d['draft_id']}` [`{d['platform']}`] [{d['status']}] — {d['title'][:60]}"
                for d in drafts
            ] or ["(no content drafts yet)"]
            await self._send_safe_text(
                update.effective_message,
                "**Content & Social Studio Queue:**\n"
                + "\n".join(lines)
                + "\n\nCommands: `/content list`, `/content draft <platform> <title> | <body>`, "
                "`/content chart <title> <k=v,k2=v2>`, `/content queue <draft_id> [connector]`",
            )
        elif sub == "draft" and len(args) >= 3:
            platform = args[1]
            rest = " ".join(args[2:])
            title, _, body = rest.partition("|")
            if not body:
                title, body = platform.upper() + " Post", rest
            rec = cs.create_draft(platform=platform, title=title.strip(), body=body.strip())
            await self._send_safe_text(
                update.effective_message,
                f"Saved draft `{rec['draft_id']}` for `{rec['platform']}`.\n"
                f"Submit for approval with `/content queue {rec['draft_id']}`.",
            )
        elif sub == "chart" and len(args) >= 3:
            title = args[1]
            pairs_raw = " ".join(args[2:])
            data: dict[str, float] = {}
            for part in pairs_raw.split(","):
                if "=" in part:
                    k, _, v = part.partition("=")
                    try:
                        data[k.strip()] = float(v.strip())
                    except ValueError:
                        pass
            if not data:
                await self._send_safe_text(
                    update.effective_message, "Provide key=value pairs, e.g. `/content chart Revenue Q1=10,Q2=22,Q3=35`."
                )
                return
            chart_path = cs.render_bar_chart(title=title, data=data)
            with chart_path.open("rb") as f:
                if hasattr(update.effective_message, "reply_photo"):
                    await update.effective_message.reply_photo(photo=f, caption=f"{title}")
                else:
                    await update.effective_message.reply_document(document=f, filename=chart_path.name)
        elif sub == "queue" and len(args) >= 2:
            draft_id = args[1]
            connector_name = args[2] if len(args) >= 3 else ""
            try:
                req = cs.queue_for_approval(draft_id=draft_id, connector_name=connector_name)
                await self._send_safe_text(
                    update.effective_message,
                    f"Queued `{draft_id}` for owner approval (`{req.approval_id}`).\n"
                    f"Use `/approve {req.approval_id}` to publish or export.",
                )
            except Exception as exc:
                await self._send_safe_text(update.effective_message, f"Failed: {exc}")
        else:
            await self._send_safe_text(
                update.effective_message,
                "Usage: `/content [list | draft <platform> <title> | <body> | chart <title> <k=v,...> | queue <draft_id> [connector]]`",
            )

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
                    f"\nBox: {'OK:' if box_status[0] else 'WARN:'} {box_status[1]}"
                    if box_status
                    else ""
                )
                await self._send_safe_text(
                    update.effective_message,
                    f"Over-the-air update applied!\n"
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
                    f"Uploaded and installed skill '{meta.name}'.",
                )
                return

            read_res = self.orchestrator.files.read_document(saved.name, bucket="uploads")
            await self._send_safe_text(
                update.effective_message,
                f"Uploaded `{saved.name}` ({read_res.size_bytes} bytes) to Drive.\n"
                f"Metadata: {read_res.metadata}\n"
                "Ask any agent to analyze or summarize it.",
            )
        except Exception as exc:
            await self._send_safe_text(
                update.effective_message, f"Document upload rejected: {exc}"
            )

    async def handle_text_message(
        self, update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        if not await self._guard_owner(update):
            return
        text = (update.effective_message.text or "").strip()
        if not text:
            return

        # Auto-import pasted Claude/Cursor {"mcpServers": ...} JSON snippets directly in chat
        if text.startswith("{") and '"mcpServers"' in text:
            try:
                cfgs = self.orchestrator.mcp_manager.import_mcp_json(text)
                results = []
                for cfg in cfgs:
                    ok, msg = await self.orchestrator.mcp_manager.connect_server(cfg.name)
                    results.append(f"• `{cfg.name}` (`{cfg.transport}`): {'OK' if ok else 'WARN'} {msg}")
                await self._send_safe_text(
                    update.effective_message,
                    "**Auto-imported MCP config:**\n" + "\n".join(results),
                )
                return
            except Exception as exc:
                await self._send_safe_text(
                    update.effective_message, f"Invalid `mcpServers` JSON: {exc}"
                )
                return

        # Support direct addressing: @manager ..., or @<dynamic_agent_id> ...
        target_agent = self.active_agent
        cleaned_text = text
        match = re.match(r"^@([a-zA-Z0-9_-]+)\b[:,\s]*(.+)$", text, re.IGNORECASE | re.DOTALL)
        if match:
            candidate = match.group(1).lower()
            if self.orchestrator.get_agent(candidate) is not None:
                target_agent = candidate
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
        apply_mode_prefix: bool = True,
    ) -> None:
        effective_inst = instruction
        if apply_mode_prefix:
            if self.response_mode == "concise":
                effective_inst = f"[Response style: concise & punchy]\n{instruction}"
            elif self.response_mode == "deep":
                effective_inst = f"[Response style: deep, thorough analysis]\n{instruction}"

        bubble = self._create_thought_bubble(
            reply_target, initial_label="Working on your request"
        )
        await bubble.start()

        task, result = await self.orchestrator.execute_task(
            instruction=effective_inst,
            agent_name=agent_name,
            user_id=user_id,
            progress_callback=bubble.push_step,
        )
        await self._send_task_result(
            reply_target, task, result, thought_bubble=bubble
        )

    def _register_handlers(self, app: Application) -> None:
        """Attach all command, callback, document, and text handlers."""
        app.add_handler(CommandHandler("start", self.handle_start))
        app.add_handler(CommandHandler("help", self.handle_help))
        app.add_handler(CommandHandler("agents", self.handle_agents))
        app.add_handler(CommandHandler("status", self.handle_status))
        app.add_handler(CommandHandler("budget", self.handle_budget))
        app.add_handler(CommandHandler("models", self.handle_models))
        app.add_handler(CommandHandler("switch", self.handle_switch))
        app.add_handler(CommandHandler("task", self.handle_task))
        app.add_handler(CommandHandler("team", self.handle_team))
        app.add_handler(CommandHandler("experts", self.handle_experts))
        app.add_handler(CommandHandler("meeting", self.handle_meeting))
        app.add_handler(CommandHandler("bots", self.handle_bots))
        app.add_handler(CommandHandler("discover", self.handle_discover))
        app.add_handler(CommandHandler("autonomy", self.handle_autonomy))
        app.add_handler(CommandHandler("audit", self.handle_audit))
        app.add_handler(CommandHandler("content", self.handle_content))
        app.add_handler(CommandHandler("mcp", self.handle_mcp))
        app.add_handler(CommandHandler("connectors", self.handle_connectors))
        app.add_handler(CommandHandler("memory", self.handle_memory))
        app.add_handler(CommandHandler("files", self.handle_files))
        app.add_handler(CommandHandler("skills", self.handle_skills))
        app.add_handler(CommandHandler("approve", self.handle_approve))
        app.add_handler(CommandHandler("reject", self.handle_reject))
        app.add_handler(CommandHandler("cancel", self.handle_cancel))
        app.add_handler(CommandHandler("box_auth", self.handle_box_auth))
        app.add_handler(CommandHandler("backup", self.handle_backup))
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

    async def _register_bot_menu(self, app: Application) -> None:
        """Populate Telegram's native '/' command menu cleanly."""
        commands = [
            BotCommand("start", "Interactive dashboard & quick actions"),
            BotCommand("agents", "View & switch Manager / specialists"),
            BotCommand("team", "Assemble dynamic team for an objective"),
            BotCommand("experts", "Browse and run Teams of Experts"),
            BotCommand("meeting", "Run multi-round meeting & critique"),
            BotCommand("status", "System, polyglot runtimes & tasks"),
            BotCommand("budget", "View or adjust per-task token budget"),
            BotCommand("models", "Models, smart router & CLI adapters"),
            BotCommand("memory", "Inspect SQLite & Cortex memory"),
            BotCommand("audit", "Security hash-chain & watchdog"),
            BotCommand("content", "Content drafts, charts & publishing"),
            BotCommand("bots", "Manage connected Telegram sub-bots"),
            BotCommand("discover", "Discover & test free AI APIs"),
            BotCommand("autonomy", "Background scheduler jobs"),
            BotCommand("approve", "Approve pending gated actions"),
            BotCommand("update", "Pull updates from Git & hot-reload"),
            BotCommand("help", "Full command reference"),
        ]
        try:
            await app.bot.set_my_commands(commands)
        except Exception as exc:
            logger.debug("Skipping Telegram command menu setup: %s", exc)

    async def start_async(self) -> None:
        """Start Telegram polling inside an existing asyncio loop (Google Colab compatible)."""
        app = self.build_application()
        await app.initialize()
        me = await app.bot.get_me()
        logger.info("Telegram bot authenticated as @%s (id=%s)", me.username, me.id)
        await self._register_bot_menu(app)
        await app.start()
        if app.updater is None:
            raise RuntimeError("Telegram Application updater is unavailable.")
        await app.updater.start_polling(drop_pending_updates=True)
        try:
            self.orchestrator.scheduler.start()
            started_subs = await self.orchestrator.bot_factory.start_all_active()
            if started_subs:
                logger.info("Started %d sub-bot(s): %s", len(started_subs), ", ".join(started_subs))
        except Exception as exc:
            logger.warning("Background scheduler/sub-bot startup warning: %s", exc)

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
