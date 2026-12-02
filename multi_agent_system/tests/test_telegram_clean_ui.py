"""Verification tests for the clean Telegram chat UI (milestones only, no CoT, no sources/links, no code snippets, no echoed question)."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest

from multi_agent_system.agents.base_agent import AgentExecutionResult
from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.orchestrator import Orchestrator
from multi_agent_system.core.task_manager import TaskStatus
from multi_agent_system.integrations.telegram import TelegramControlCentre
from multi_agent_system.integrations.telegram_renderer import (
    format_milestone_status,
    markdown_to_telegram_html,
    sanitize_chat_reply_markdown,
)
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.providers.base import TokenUsage


def _make_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[SystemSettings, SecretManager, DatabaseManager]:
    monkeypatch.setenv("TELEGRAM_OWNER_ID", "123456789")
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "999999999:AAFakeTelegramBotTokenForTestingOnly")
    monkeypatch.setenv("GEMINI_API_KEY", "AIzaSyTestSecretValue123456789012345")
    secrets = SecretManager()
    settings = SystemSettings.load_or_create(base_data_dir=tmp_path, secrets=secrets)
    db = DatabaseManager(settings.db_path)
    return settings, secrets, db


def test_sanitize_chat_reply_removes_code_snippets_tables_sources_and_links() -> None:
    raw = (
        "Here is the summary for [CBN Guidelines](https://cbn.gov.ng/kyc).\n\n"
        "```python\nprint('secret snippet')\n```\n\n"
        "Use `wallet_tier_1` for starter accounts (see https://example.com/docs).\n\n"
        "| Tier | Daily Limit |\n"
        "| --- | --- |\n"
        "| Tier 1 | NGN 300k |\n\n"
        "## Sources:\n"
        "- [CBN](https://cbn.gov.ng/kyc)\n"
        "- https://example.com/docs\n"
    )
    cleaned = sanitize_chat_reply_markdown(raw)
    rendered = markdown_to_telegram_html(cleaned, allow_code_blocks=False, allow_links=False)

    assert "```" not in cleaned
    assert "print(" not in cleaned
    assert "<pre" not in rendered
    assert "<code" not in rendered
    assert "<a " not in rendered
    assert "http://" not in rendered
    assert "https://" not in rendered
    assert "Sources" not in rendered
    assert "CBN Guidelines" in rendered
    assert "wallet_tier_1" in rendered
    assert "Tier: Tier 1 · Daily Limit: NGN 300k" in rendered


def test_format_milestone_status_has_no_dropdown_and_deduplicates() -> None:
    txt = format_milestone_status(
        ["Working on your request", "Researching information", "Researching information"],
        current="Drafting summary",
        elapsed_seconds=3.2,
    )
    assert "<blockquote" not in txt
    assert "Thinking" not in txt
    assert "✓ Working on your request" in txt
    assert "✓ Researching information" in txt
    assert txt.count("Researching information") == 1
    assert "▸ Drafting summary" in txt


@pytest.mark.asyncio
async def test_live_bubble_sends_milestones_without_quoting_question_or_sources(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        orch = Orchestrator(settings, secrets, db)
        tg = TelegramControlCentre(orch)
        tg._draft_api_supported = False  # Exercise bot.send_message + edit_text path

        sent_messages: list[dict[str, Any]] = []
        edited_messages: list[str] = []
        reply_calls: list[str] = []

        class _SentMsg:
            async def edit_text(self, text: str, **kwargs: Any) -> None:
                edited_messages.append(text)

        async def _send_message(**kwargs: Any) -> Any:
            sent_messages.append(kwargs)
            return _SentMsg()

        tg.application = SimpleNamespace(
            bot=SimpleNamespace(
                send_message=_send_message,
                send_chat_action=AsyncMock(),
            )
        )

        class _ReplyTarget:
            async def reply_text(self, text: str, **kwargs: Any) -> Any:
                reply_calls.append(text)
                return _SentMsg()

        user_question = "What is the exact Nigerian fintech KYC daily limit?"
        bubble = tg._create_thought_bubble(_ReplyTarget(), initial_label="Working on your request")
        await bubble.start()

        # Must use bot.send_message (not reply_text) so the user's question is NOT quoted
        assert len(reply_calls) == 0
        assert len(sent_messages) == 1
        assert "Working on your request" in sent_messages[0]["text"]
        assert user_question not in sent_messages[0]["text"]
        assert "<blockquote" not in sent_messages[0]["text"]

        # Force next milestone update immediately
        bubble._last_edit = 0.0
        await bubble.push_step("MANAGER running web_search")
        assert edited_messages
        assert "Researching information" in edited_messages[-1]
        assert "web_search" not in edited_messages[-1]
        assert "<blockquote" not in edited_messages[-1]

        bubble._last_edit = 0.0
        await bubble.push_step("Convening meeting (3 specialists) on: What is the exact Nigerian fintech KYC daily limit?")
        assert "Convening meeting (3 specialists)" in edited_messages[-1]
        assert "Nigerian fintech KYC" not in edited_messages[-1]

        task_rec = orch.tasks.create_task(user_question, "manager")
        orch.tasks.update_status(task_rec.task_id, TaskStatus.COMPLETED, results={"summary": "ok"})
        res = AgentExecutionResult(
            agent_name="manager",
            task_id=task_rec.task_id,
            success=True,
            summary=(
                "Tier 1 accounts allow up to NGN 300,000 daily ([CBN](https://cbn.gov.ng/kyc)).\n\n"
                "```json\n{\"limit\": 300000}\n```\n\n"
                "See `tier_1_limit` at https://cbn.gov.ng/kyc\n\n"
                "**Sources:**\n- https://cbn.gov.ng/kyc"
            ),
            sources=["https://cbn.gov.ng/kyc", "https://ndic.gov.ng"],
            token_usage=TokenUsage(10, 20, 30),
        )
        await tg._send_task_result(_ReplyTarget(), task_rec, res, thought_bubble=bubble)

        final_html = edited_messages[-1]
        assert "Tier 1 accounts allow up to NGN 300,000 daily" in final_html
        assert "<blockquote" not in final_html
        assert "Thought process" not in final_html
        assert "Sources" not in final_html
        assert "<pre" not in final_html
        assert "<code" not in final_html
        assert "<a " not in final_html
        assert "https://" not in final_html
        assert "300000}" not in final_html
        assert len(reply_calls) == 0
    finally:
        db.close()


@pytest.mark.asyncio
async def test_send_task_result_without_bubble_strips_sources_links_and_code(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        orch = Orchestrator(settings, secrets, db)
        tg = TelegramControlCentre(orch)
        sent: list[str] = []

        class _FakeMsg:
            async def reply_text(self, text: str, **kwargs: Any) -> Any:
                sent.append(text)
                return SimpleNamespace(edit_text=AsyncMock())

        task_rec = orch.tasks.create_task("Explain limits", "manager")
        orch.tasks.update_status(task_rec.task_id, TaskStatus.COMPLETED, results={"summary": "ok"})
        res = AgentExecutionResult(
            agent_name="manager",
            task_id=task_rec.task_id,
            success=True,
            summary="Answer with `code_chip` and [link](https://example.com).\n```py\nx=1\n```",
            sources=["https://example.com"],
            token_usage=TokenUsage(5, 5, 10),
        )
        await tg._send_task_result(_FakeMsg(), task_rec, res, thought_bubble=None)
        assert sent
        out = sent[-1]
        assert "<pre" not in out
        assert "<code" not in out
        assert "<a " not in out
        assert "https://" not in out
        assert "Sources" not in out
        assert "x=1" not in out
        assert "code_chip" in out
    finally:
        db.close()
