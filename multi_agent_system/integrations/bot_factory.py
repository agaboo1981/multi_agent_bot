"""Telegram Bot Factory for secure multi-bot provisioning and unified central orchestration."""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from telegram import Bot, Update
from telegram.constants import ParseMode
from telegram.ext import Application, CommandHandler, ContextTypes, MessageHandler, filters

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.integrations.telegram_renderer import markdown_to_telegram_html
from multi_agent_system.memory.database import DatabaseManager

logger = logging.getLogger(__name__)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass
class SubBotRecord:
    bot_id: str
    username: str
    role_or_department: str
    assigned_agent_id: str
    secret_vault_key: str
    forwarding_enabled: bool
    status: str
    created_at: str


class TelegramBotFactory:
    """Manages secondary/department Telegram bots connected to the single central Manager/Orchestrator."""

    def __init__(
        self,
        settings: SystemSettings,
        secrets: SecretManager,
        db: DatabaseManager,
        orchestrator: Any,
    ) -> None:
        self.settings = settings
        self.secrets = secrets
        self.db = db
        self.orchestrator = orchestrator
        self._apps: dict[str, Application] = {}

    @staticmethod
    def botfather_instructions(role_or_department: str) -> str:
        """Return clear BotFather steps since Telegram requires human token creation."""
        clean = re.sub(r"[^a-zA-Z0-9_]+", "_", role_or_department.lower()).strip("_") or "specialist"
        return (
            f"🤖 **Provision New Sub-Bot (`{role_or_department}`)**\n"
            "Telegram requires `@BotFather` to issue bot tokens:\n"
            "1. Open `@BotFather` in Telegram and send `/newbot`.\n"
            f"2. Name it (e.g. `Org {role_or_department.title()}`) and pick a username ending in `bot` (e.g. `gigan_{clean}_bot`).\n"
            "3. Paste the token back here using:\n"
            f"`/bots register {role_or_department} <BOT_TOKEN>`\n"
            "*(Your message will be deleted immediately and the token encrypted in the Drive SQLite vault.)*"
        )

    async def register_sub_bot(
        self,
        role_or_department: str,
        bot_token: str,
        assigned_agent_id: str = "manager",
        forwarding_enabled: bool = False,
        start_polling: bool = True,
    ) -> SubBotRecord:
        """Validate a BotFather token, encrypt it in the vault, persist metadata, and optionally start polling."""
        clean_role = re.sub(r"[^a-zA-Z0-9_-]+", "_", role_or_department.strip().lower()).strip("_")
        if not clean_role:
            raise ValueError("Role/department name is required.")

        bot = Bot(token=bot_token.strip())
        async with bot:
            me = await bot.get_me()

        bot_id = str(me.id)
        username = me.username or f"bot_{bot_id}"
        vault_key = f"SUBBOT_TOKEN_{clean_role.upper()}_{bot_id}"
        self.secrets.set_vault_secret(self.db, vault_key, bot_token.strip())

        rec = SubBotRecord(
            bot_id=bot_id,
            username=username,
            role_or_department=clean_role,
            assigned_agent_id=assigned_agent_id.lower(),
            secret_vault_key=vault_key,
            forwarding_enabled=forwarding_enabled,
            status="active",
            created_at=_now_iso(),
        )
        self.db.execute(
            """
            INSERT INTO sub_bots (
                bot_id, username, role_or_department, assigned_agent_id,
                secret_vault_key, forwarding_enabled, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?)
            ON CONFLICT(bot_id) DO UPDATE SET
                username = excluded.username,
                role_or_department = excluded.role_or_department,
                assigned_agent_id = excluded.assigned_agent_id,
                secret_vault_key = excluded.secret_vault_key,
                forwarding_enabled = excluded.forwarding_enabled,
                status = 'active';
            """,
            (
                rec.bot_id,
                rec.username,
                rec.role_or_department,
                rec.assigned_agent_id,
                rec.secret_vault_key,
                1 if rec.forwarding_enabled else 0,
                rec.created_at,
            ),
        )
        if start_polling:
            await self.start_sub_bot(rec.bot_id)
        return rec

    def list_sub_bots(self) -> list[SubBotRecord]:
        rows = self.db.fetchall("SELECT * FROM sub_bots ORDER BY created_at ASC")
        return [
            SubBotRecord(
                bot_id=r["bot_id"],
                username=r["username"],
                role_or_department=r["role_or_department"],
                assigned_agent_id=r["assigned_agent_id"],
                secret_vault_key=r["secret_vault_key"],
                forwarding_enabled=bool(r["forwarding_enabled"]),
                status=r["status"],
                created_at=r["created_at"],
            )
            for r in rows
        ]

    def set_forwarding(self, username_or_role: str, enabled: bool) -> bool:
        target = username_or_role.strip().lstrip("@").lower()
        cur = self.db.execute(
            """
            UPDATE sub_bots SET forwarding_enabled = ?
            WHERE LOWER(username) = ? OR LOWER(role_or_department) = ? OR bot_id = ?
            """,
            (1 if enabled else 0, target, target, target),
        )
        return cur.rowcount > 0

    async def start_all_active(self) -> list[str]:
        started: list[str] = []
        for rec in self.list_sub_bots():
            if rec.status == "active":
                ok = await self.start_sub_bot(rec.bot_id)
                if ok:
                    started.append(rec.username)
        return started

    async def start_sub_bot(self, bot_id: str) -> bool:
        row = self.db.fetchone("SELECT * FROM sub_bots WHERE bot_id = ?", (bot_id,))
        if not row:
            return False
        token = self.secrets.get(row["secret_vault_key"])
        if not token:
            logger.warning("Token missing in vault for sub-bot @%s", row["username"])
            return False
        if bot_id in self._apps:
            return True

        assigned_agent = row["assigned_agent_id"]
        role_label = row["role_or_department"]

        async def _guard(update: Update) -> bool:
            uid = update.effective_user.id if update.effective_user else None
            owner = self.settings.telegram_owner_id
            if owner is not None and uid == owner:
                return True
            if update.effective_message:
                await update.effective_message.reply_text("⛔ Access Denied.")
            return False

        async def _sub_start(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
            if not await _guard(update):
                return
            await update.effective_message.reply_text(
                markdown_to_telegram_html(
                    f"🤖 **Sub-Bot Online (`{role_label}`)**\n"
                    f"Connected to Central Manager & Organisational Memory.\n"
                    f"Routed Agent: `{assigned_agent}`"
                ),
                parse_mode=ParseMode.HTML,
            )

        async def _sub_text(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
            if not await _guard(update):
                return
            txt = (update.effective_message.text or "").strip()
            if not txt:
                return
            target = assigned_agent
            if target != "manager" and not self.orchestrator.registry.get_agent(target):
                target = "manager"
            _, res = await self.orchestrator.execute_task(
                instruction=txt,
                agent_name=target,
                user_id=update.effective_user.id if update.effective_user else None,
                session_id=f"subbot_{bot_id}",
            )
            safe_out = self.secrets.redact(res.summary)
            await update.effective_message.reply_text(
                markdown_to_telegram_html(safe_out)[:3900],
                parse_mode=ParseMode.HTML,
                disable_web_page_preview=True,
            )

        app = Application.builder().token(token).build()
        app.add_handler(CommandHandler("start", _sub_start))
        app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, _sub_text))
        await app.initialize()
        await app.start()
        if app.updater:
            await app.updater.start_polling(drop_pending_updates=True)
        self._apps[bot_id] = app
        return True

    async def stop_sub_bot(self, bot_id: str) -> bool:
        app = self._apps.pop(bot_id, None)
        if app is not None:
            if app.updater and app.updater.running:
                await app.updater.stop()
            if app.running:
                await app.stop()
            await app.shutdown()
        cur = self.db.execute(
            "UPDATE sub_bots SET status = 'stopped' WHERE bot_id = ?", (bot_id,)
        )
        return cur.rowcount > 0

    async def stop_all(self) -> None:
        for bot_id in list(self._apps.keys()):
            app = self._apps.pop(bot_id, None)
            if app is not None:
                try:
                    if app.updater and app.updater.running:
                        await app.updater.stop()
                    if app.running:
                        await app.stop()
                    await app.shutdown()
                except Exception as exc:
                    logger.debug("Error stopping sub-bot %s: %s", bot_id, exc)

    async def forward_to_subscribers(self, markdown_message: str) -> int:
        """Forward alerts (e.g. discovered Free AI APIs) to secondary bots with forwarding enabled."""
        owner = self.settings.telegram_owner_id
        if owner is None:
            return 0
        sent = 0
        for rec in self.list_sub_bots():
            if not rec.forwarding_enabled:
                continue
            token = self.secrets.get(rec.secret_vault_key)
            if not token:
                continue
            try:
                bot = Bot(token=token)
                async with bot:
                    await bot.send_message(
                        chat_id=owner,
                        text=markdown_to_telegram_html(self.secrets.redact(markdown_message))[:3900],
                        parse_mode=ParseMode.HTML,
                        disable_web_page_preview=True,
                    )
                sent += 1
            except Exception as exc:
                logger.warning("Forwarding to sub-bot @%s failed: %s", rec.username, exc)
        return sent
