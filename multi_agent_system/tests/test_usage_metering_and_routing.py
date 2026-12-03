"""Deterministic offline tests for entitlement-aware model routing and actual AI usage metering."""

from __future__ import annotations

import asyncio
import json
import math
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient

from multi_agent_system.agents.base_agent import (
    BaseAgent,
    ExecutionContext,
    _extract_reported_cost_usd,
)
from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.model_gateway import ModelGateway
from multi_agent_system.core.model_router import ModelProfile, ModelRouter
from multi_agent_system.core.orchestrator import Orchestrator
from multi_agent_system.core.permissions import PermissionManager
from multi_agent_system.core.specialist_teams import _aggregate_usage_telemetry
from multi_agent_system.core.task_manager import TaskManager
from multi_agent_system.core.user_twin_context import sign_internal_request
from multi_agent_system.integrations.internal_api import create_internal_app
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.memory.memory_manager import SQLiteMemoryManager
from multi_agent_system.providers.base import (
    BaseProvider,
    LLMMessage,
    LLMResponse,
    ProviderError,
    TokenUsage,
    ToolCall,
    ToolDefinition,
)
from multi_agent_system.skills.skill_manager import SkillManager

TEST_INTERNAL_SECRET = "test-internal-s2s-secret-must-be-32-chars-minimum"


class _ScriptedProvider(BaseProvider):
    def __init__(
        self,
        name: str,
        script_fn: Any = None,
        *,
        models: list[str] | None = None,
        fail_with: Exception | None = None,
    ) -> None:
        self.name = name
        self._script_fn = script_fn
        self._models = models or ["default"]
        self._fail_with = fail_with
        self.calls: list[dict[str, Any]] = []

    def is_configured(self) -> bool:
        return True

    async def validate_connection(self) -> tuple[bool, str]:
        if self._fail_with is not None:
            return False, str(self._fail_with)
        return True, "ok"

    async def list_models(self) -> list[str]:
        return list(self._models)

    async def generate(
        self,
        messages: list[LLMMessage],
        model: str,
        system_prompt: str = "",
        tools: list[ToolDefinition] | None = None,
        max_output_tokens: int = 2048,
        temperature: float = 0.2,
        timeout: float = 60.0,
    ) -> LLMResponse:
        self.calls.append(
            {
                "provider": self.name,
                "model": model,
                "messages": list(messages),
                "system_prompt": system_prompt,
                "tools": [t.name for t in (tools or [])],
            }
        )
        if self._fail_with is not None:
            raise self._fail_with
        if self._script_fn is not None:
            return await self._script_fn(
                len(self.calls), self.name, model, messages, system_prompt, tools or []
            )
        return LLMResponse(
            content="OK",
            provider=self.name,
            model=model,
            usage=TokenUsage(prompt_tokens=10, completion_tokens=5, total_tokens=15),
        )


def _setup_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[SystemSettings, SecretManager, DatabaseManager]:
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123456:TEST_BOT_TOKEN_123456789")
    monkeypatch.setenv("TELEGRAM_OWNER_ID", "123456789")
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "sk-ant-testtoken123456")
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-v1-testtoken123456")
    monkeypatch.setenv("GEMINI_API_KEY", "AIzaSyTestToken123456789")
    secrets = SecretManager(load_env_file=False)
    settings = SystemSettings.load_or_create(base_data_dir=tmp_path, secrets=secrets)
    db = DatabaseManager(settings.db_path)
    return settings, secrets, db


def test_model_router_enforces_cost_tier_allowed_providers_and_quality_ranking(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, _, db = _setup_env(tmp_path, monkeypatch)
    try:
        router = ModelRouter(db)
        configured = {"caffeine", "openrouter", "gemini"}

        # 1. allowed_providers is case-insensitive and filters out disallowed providers
        cls_chat = ModelRouter.classify_request(
            [LLMMessage(role="user", content="Hi there, good morning!")]
        )
        assert cls_chat.task_type == "simple_chat"
        chat_candidates = router.select_candidates(
            cls_chat,
            configured_providers=configured,
            allowed_providers={"OpenRouter", "GEMINI"},
        )
        assert chat_candidates
        assert all(c.provider in {"openrouter", "gemini"} for c in chat_candidates)
        # Simple chat still picks free/cheap openrouter/free over tier-2 gemini-2.5-pro
        assert chat_candidates[0].model_id == "openrouter/free"
        assert chat_candidates[0].cost_tier == 0

        # 2. max_cost_tier=0 keeps only tier-0 models
        tier0_only = router.select_candidates(
            cls_chat,
            configured_providers=configured,
            max_cost_tier=0,
        )
        assert tier0_only
        assert all(c.cost_tier <= 0 for c in tier0_only)
        assert all(c.model_id != "gemini-2.5-flash" for c in tier0_only)
        assert all(c.model_id != "gemini-2.5-pro" for c in tier0_only)

        # 3. Complex architecture_reasoning picks highest-capable allowed model (no quality-degrading downgrade)
        cls_arch = ModelRouter.classify_request(
            [
                LLMMessage(
                    role="user",
                    content="Architect a multi-region distributed ledger system design with security audit and trade-offs.",
                )
            ]
        )
        assert cls_arch.task_type == "architecture_reasoning"
        arch_gemini_t2 = router.select_candidates(
            cls_arch,
            configured_providers=configured,
            allowed_providers={"gemini", "openrouter"},
            max_cost_tier=2,
            preferred_provider="gemini",
            preferred_model="gemini-2.5-flash",
        )
        assert arch_gemini_t2[0].model_id == "gemini-2.5-pro"
        assert arch_gemini_t2[0].cost_tier == 2

        # When capped to max_cost_tier=1, tier-2 gemini-2.5-pro is excluded cleanly
        arch_gemini_t1 = router.select_candidates(
            cls_arch,
            configured_providers=configured,
            allowed_providers={"gemini"},
            max_cost_tier=1,
        )
        assert [c.model_id for c in arch_gemini_t1] == ["gemini-2.5-flash"]

        # Complex coding picks coding-capable model over generalist free model when tier allows
        cls_coding = ModelRouter.classify_request(
            [
                LLMMessage(
                    role="user",
                    content="Implement a Python FastAPI OAuth2 endpoint and debug SQL queries.",
                )
            ]
        )
        assert cls_coding.task_type == "coding"
        coding_candidates = router.select_candidates(
            cls_coding,
            configured_providers=configured,
            allowed_providers={"gemini", "openrouter"},
            max_cost_tier=2,
        )
        assert coding_candidates[0].provider == "gemini"
        assert "coding" in coding_candidates[0].capabilities

        # Custom tier-3 premium architecture model beats tier-0 generalist when tier 3 is allowed
        router.upsert_model(
            ModelProfile(
                registry_id="openrouter:premium/architect-max",
                provider="openrouter",
                model_id="premium/architect-max",
                is_free=False,
                supports_tools=True,
                context_window=200000,
                cost_tier=3,
                capabilities=["coding", "architecture_reasoning"],
            )
        )
        arch_tier3 = router.select_candidates(
            cls_arch,
            configured_providers={"openrouter"},
            max_cost_tier=3,
        )
        assert arch_tier3[0].model_id == "premium/architect-max"
        arch_tier0 = router.select_candidates(
            cls_arch,
            configured_providers={"openrouter"},
            max_cost_tier=0,
        )
        assert [c.model_id for c in arch_tier0] == ["openrouter/free"]
    finally:
        db.close()


@pytest.mark.asyncio
async def test_model_gateway_blocks_disallowed_fallbacks_and_overrides(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _setup_env(tmp_path, monkeypatch)
    try:
        failing_caffeine = _ScriptedProvider(
            "caffeine",
            fail_with=ProviderError("Caffeine 429", "caffeine", retryable=False, status_code=429),
        )
        failing_openrouter = _ScriptedProvider(
            "openrouter",
            fail_with=ProviderError("OpenRouter 503", "openrouter", retryable=False, status_code=503),
        )
        working_gemini = _ScriptedProvider("gemini", models=["gemini-2.5-flash"])

        gw = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={
                "caffeine": failing_caffeine,
                "openrouter": failing_openrouter,
                "gemini": working_gemini,
            },
        )

        # 1. allowed_providers={'caffeine'} blocks openrouter & gemini fallback attempts
        with pytest.raises(ProviderError):
            await gw.generate_for_agent(
                agent_name="manager",
                messages=[LLMMessage(role="user", content="Hello")],
                allowed_providers={"caffeine"},
            )
        assert len(failing_openrouter.calls) == 0
        assert len(working_gemini.calls) == 0

        # 2. max_cost_tier=0 blocks fallback to gemini-2.5-flash (tier 1)
        gw.router.upsert_model(
            ModelProfile(
                registry_id="caffeine:router",
                provider="caffeine",
                model_id="router",
                cost_tier=0,
                cooldown_until=0.0,
            )
        )
        with pytest.raises(ProviderError):
            await gw.generate_for_agent(
                agent_name="manager",
                messages=[LLMMessage(role="user", content="Hello")],
                max_cost_tier=0,
            )
        assert len(working_gemini.calls) == 0

        # 3. Unconstrained call still falls back to gemini normally (exact existing behavior)
        db.execute("UPDATE provider_registry SET cooldown_until = 0.0")
        resp = await gw.generate_for_agent(
            agent_name="manager",
            messages=[LLMMessage(role="user", content="Hello")],
        )
        assert resp.provider == "gemini"
        assert resp.fallback_used is True

        # 4. Explicit override (auto_routing_enabled=False) enforces max_cost_tier on explicit model
        settings.auto_routing_enabled = False
        gw.set_agent_model("manager", "gemini", "gemini-2.5-pro")  # cost_tier=2
        working_gemini.calls.clear()
        with pytest.raises(ProviderError):
            await gw.generate_for_agent(
                agent_name="manager",
                messages=[LLMMessage(role="user", content="Architect system")],
                max_cost_tier=1,
                allowed_providers={"gemini"},
            )
        assert len(working_gemini.calls) == 0

        # 5. BaseAgent gracefully supports fixed-signature custom generate_for_agent mocks
        class _FixedSigGateway:
            def __init__(self) -> None:
                self.secrets = secrets
                self.settings = settings

            def get_agent_config(self, _name: str) -> Any:
                return SimpleNamespace(max_steps=2)

            async def generate_for_agent(
                self,
                agent_name: str,
                messages: list[LLMMessage],
                system_prompt: str = "",
                tools: list[ToolDefinition] | None = None,
                task_id: str | None = None,
                bypass_budget: bool = False,
            ) -> LLMResponse:
                del agent_name, messages, system_prompt, tools, task_id, bypass_budget
                return LLMResponse(
                    content="Fixed sig ok",
                    provider="stub",
                    model="stub-fixed",
                    usage=TokenUsage(3, 4, 7),
                )

        agent = BaseAgent(
            gateway=_FixedSigGateway(),  # type: ignore[arg-type]
            memory=SQLiteMemoryManager(db=db, secrets=secrets),
            skills=SkillManager(settings=settings),
            tasks=TaskManager(db=db, secrets=secrets),
            permissions=PermissionManager(db=db),
            tool_registry={},
        )
        agent.name = "manager"
        task = agent.tasks.create_task("Fixed sig check", "manager")
        res = await agent.run(
            "Ping",
            ExecutionContext(
                task_id=task.task_id,
                session_id="sess_fixed",
                max_cost_tier=1,
                allowed_providers=frozenset({"stub"}),
                max_token_budget=100,
            ),
        )
        assert res.success is True
        assert res.summary == "Fixed sig ok"
        assert len(res.model_usage_events) == 1
        assert res.model_usage_events[0]["reportedCostUsd"] is None
    finally:
        db.close()


def test_extract_reported_cost_usd_and_aggregation_never_fabricates() -> None:
    assert _extract_reported_cost_usd(None) is None
    assert _extract_reported_cost_usd({}) is None
    assert _extract_reported_cost_usd({"cost_usd": 0.0025}) == pytest.approx(0.0025)
    assert _extract_reported_cost_usd({"total_cost_usd": 0.015}) == pytest.approx(0.015)
    assert _extract_reported_cost_usd({"cost": 0}) == 0.0
    assert _extract_reported_cost_usd({"usage": {"cost": 0.003}}) == pytest.approx(0.003)
    assert _extract_reported_cost_usd({"usage": {"total_cost": 0.004}}) == pytest.approx(0.004)
    assert _extract_reported_cost_usd({"cost_usd": -0.01}) is None
    assert _extract_reported_cost_usd({"cost_usd": math.nan}) is None
    assert _extract_reported_cost_usd({"cost_usd": math.inf}) is None
    assert _extract_reported_cost_usd({"cost_usd": True}) is None
    assert _extract_reported_cost_usd({"cost_usd": "0.05"}) is None

    # All calls carry explicit reportedCostUsd -> exact sum
    agg_with_cost = _aggregate_usage_telemetry(
        model_calls=[
            {
                "agent": "lead",
                "provider": "openrouter",
                "model": "qwen/coder",
                "promptTokens": 100,
                "completionTokens": 50,
                "totalTokens": 150,
                "fallbackUsed": False,
                "reportedCostUsd": 0.001,
            },
            {
                "agent": "reviewer",
                "provider": "openrouter",
                "model": "qwen/coder",
                "promptTokens": 40,
                "completionTokens": 20,
                "totalTokens": 60,
                "fallbackUsed": False,
                "reportedCostUsd": 0.002,
            },
        ],
        specialist_executions=2,
        tool_events=[
            {"toolName": "web_search", "allowed": True, "status": "ok"},
            {"toolName": "fetch_page", "allowed": True, "status": "ok"},
            {"toolName": "fetch_webpage", "allowed": True, "status": "ok"},
            {"toolName": "web_search", "allowed": False, "status": "blocked"},
            {"toolName": "workspace_file_write", "allowed": True, "status": "ok"},
        ],
        duration_ms=123.6,
    )
    assert agg_with_cost["promptTokens"] == 140
    assert agg_with_cost["completionTokens"] == 70
    assert agg_with_cost["totalTokens"] == 210
    assert agg_with_cost["provider"] == "openrouter"
    assert agg_with_cost["model"] == "qwen/coder"
    assert agg_with_cost["aiRequests"] == 2
    assert agg_with_cost["specialistExecutions"] == 2
    assert agg_with_cost["billableToolCalls"] == 3
    assert agg_with_cost["durationMs"] == 124
    assert agg_with_cost["reportedCostUsd"] == pytest.approx(0.003)

    # One call omits cost -> reportedCostUsd MUST remain None (never fabricated)
    agg_partial = _aggregate_usage_telemetry(
        model_calls=[
            {
                "agent": "lead",
                "provider": "openrouter",
                "model": "qwen/coder",
                "promptTokens": 100,
                "completionTokens": 50,
                "totalTokens": 150,
                "fallbackUsed": False,
                "reportedCostUsd": 0.001,
            },
            {
                "agent": "reviewer",
                "provider": "caffeine",
                "model": "router",
                "promptTokens": 40,
                "completionTokens": 20,
                "totalTokens": 60,
                "fallbackUsed": False,
                "reportedCostUsd": None,
            },
        ],
        specialist_executions=2,
        tool_events=[],
        duration_ms=50.0,
    )
    assert agg_partial["reportedCostUsd"] is None

    # Empty calls -> provider/model/reportedCostUsd are None
    agg_empty = _aggregate_usage_telemetry([], 0, [], -5.0)
    assert agg_empty == {
        "promptTokens": 0,
        "completionTokens": 0,
        "totalTokens": 0,
        "provider": None,
        "model": None,
        "aiRequests": 0,
        "specialistExecutions": 0,
        "billableToolCalls": 0,
        "durationMs": 0,
        "reportedCostUsd": None,
        "modelCalls": [],
    }


@pytest.mark.asyncio
async def test_single_and_two_agent_specialist_usage_metering_and_budget_clamp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _setup_env(tmp_path, monkeypatch)
    try:
        async def _single_script(turn: int, pname: str, model: str, messages, system_prompt, tools):
            if turn == 1:
                return LLMResponse(
                    content="",
                    tool_calls=[
                        ToolCall(id="tc_ws", name="web_search", arguments={"query": "fintech trends"}),
                        ToolCall(
                            id="tc_wr",
                            name="workspace_file_write",
                            arguments={"filename": "brief.md", "content": "# Brief"},
                        ),
                    ],
                    usage=TokenUsage(20, 10, 30),
                    provider=pname,
                    model=model,
                    raw_metadata={"cost_usd": 0.0012},
                )
            return LLMResponse(
                content=json.dumps({"summary": "Marketing brief delivered."}),
                usage=TokenUsage(35, 15, 50),
                provider=pname,
                model=model,
                raw_metadata={"usage": {"cost": 0.0008}},
            )

        caffeine_prov = _ScriptedProvider("caffeine", _single_script, models=["router"])
        gemini_prov = _ScriptedProvider("gemini", _single_script, models=["gemini-2.5-flash"])
        gw = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": caffeine_prov, "gemini": gemini_prov},
        )
        orch = Orchestrator(settings=settings, secrets=secrets, db=db, gateway=gw)

        async def _fake_search(query: str, max_results: int = 5) -> dict[str, Any]:
            return {
                "query": query,
                "count": 1,
                "results": [{"title": "Hit", "url": "https://example.test/hit", "snippet": "ok"}],
                "wrapped_summary": "ok",
                "limitations": None,
            }

        monkeypatch.setattr(orch.web_research, "search", _fake_search)

        single_res = await orch.execute_specialist_task(
            {
                "taskId": "task_single_usage",
                "userId": "u_1",
                "workspaceId": "ws_1",
                "teamKey": "marketing_strategy",
                "objective": "Create B2B positioning strategy.",
                "modelPolicy": {
                    "maxCostTier": 0,
                    "allowedProviders": ["caffeine"],
                    "maxTokenBudget": 5000,
                },
            }
        )
        assert single_res["status"] == "completed"
        usage1 = single_res["usage"]
        assert usage1["promptTokens"] == 55
        assert usage1["completionTokens"] == 25
        assert usage1["totalTokens"] == 80
        assert usage1["aiRequests"] == 2
        assert usage1["specialistExecutions"] == 1
        assert usage1["billableToolCalls"] == 1
        assert usage1["durationMs"] >= 0
        assert usage1["provider"] == "caffeine"
        assert usage1["model"] == "router"
        assert usage1["reportedCostUsd"] == pytest.approx(0.002)
        assert len(usage1["modelCalls"]) == 2
        assert len(gemini_prov.calls) == 0

        # 2-agent delegated execution (lead + web_qa_reviewer) aggregates across both agents
        async def _two_agent_script(turn: int, pname: str, model: str, messages, system_prompt, tools):
            if "Web QA & Security Reviewer" in system_prompt:
                return LLMResponse(
                    content=json.dumps({"summary": "QA verified security."}),
                    usage=TokenUsage(25, 15, 40),
                    provider=pname,
                    model=model,
                    raw_metadata={},  # absent cost -> aggregate reportedCostUsd must be None
                )
            if len(messages) == 1:
                return LLMResponse(
                    content="",
                    tool_calls=[
                        ToolCall(id="tc_ws_2", name="web_search", arguments={"query": "CSP best practices"}),
                        ToolCall(
                            id="tc_del",
                            name="delegate_specialist_subtask",
                            arguments={"target_role": "web_qa_reviewer", "objective": "Audit CSP"},
                        ),
                    ],
                    usage=TokenUsage(30, 20, 50),
                    provider=pname,
                    model=model,
                    raw_metadata={"cost_usd": 0.0015},
                )
            return LLMResponse(
                content=json.dumps({"summary": "Web architecture verified."}),
                usage=TokenUsage(45, 25, 70),
                provider=pname,
                model=model,
                raw_metadata={"cost_usd": 0.0025},
            )

        caffeine_two = _ScriptedProvider("caffeine", _two_agent_script, models=["router"])
        gw2 = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": caffeine_two, "gemini": gemini_prov},
        )
        orch2 = Orchestrator(settings=settings, secrets=secrets, db=db, gateway=gw2)
        monkeypatch.setattr(orch2.web_research, "search", _fake_search)

        two_res = await orch2.execute_specialist_task(
            {
                "taskId": "task_two_usage",
                "userId": "u_2",
                "workspaceId": "ws_2",
                "teamKey": "web_development",
                "objective": "Design CSP-hardened web dashboard.",
                "modelPolicy": {
                    "maxCostTier": 0,
                    "allowedProviders": ["caffeine"],
                    "maxTokenBudget": 5000,
                },
            }
        )
        assert two_res["status"] == "completed"
        usage2 = two_res["usage"]
        assert usage2["promptTokens"] == 100
        assert usage2["completionTokens"] == 60
        assert usage2["totalTokens"] == 160
        assert usage2["aiRequests"] == 3
        assert usage2["specialistExecutions"] == 2
        assert usage2["billableToolCalls"] == 1
        assert usage2["reportedCostUsd"] is None
        assert [c["agent"] for c in usage2["modelCalls"]] == [
            "web_architect_engineer",
            "web_qa_reviewer",
            "web_architect_engineer",
        ]
        assert len(gemini_prov.calls) == 0

        # Budget clamping triggers graceful synthesis when policy.maxTokenBudget < team_budget
        async def _budget_script(turn: int, pname: str, model: str, messages, system_prompt, tools):
            if turn == 1:
                return LLMResponse(
                    content="",
                    tool_calls=[
                        ToolCall(
                            id="tc_wr_b",
                            name="workspace_file_write",
                            arguments={"filename": "draft.md", "content": "# Draft"},
                        )
                    ],
                    usage=TokenUsage(30, 20, 50),  # Exceeds 40 cap before turn 2
                    provider=pname,
                    model=model,
                )
            return LLMResponse(
                content=json.dumps({"summary": "Synthesized under token cap."}),
                usage=TokenUsage(15, 10, 25),
                provider=pname,
                model=model,
            )

        settings.default_task_token_budget = 200
        caffeine_b = _ScriptedProvider("caffeine", _budget_script, models=["router"])
        gw_b = ModelGateway(settings=settings, secrets=secrets, db=db, providers={"caffeine": caffeine_b})
        orch_b = Orchestrator(settings=settings, secrets=secrets, db=db, gateway=gw_b)
        b_res = await orch_b.execute_specialist_task(
            {
                "taskId": "task_budget_clamp",
                "userId": "u_b",
                "workspaceId": "ws_b",
                "teamKey": "marketing_strategy",
                "objective": "Draft launch brief within tiny budget.",
                "modelPolicy": {"maxTokenBudget": 40},
            }
        )
        assert b_res["status"] == "completed"
        assert b_res["usage"]["aiRequests"] == 2
        assert b_res["usage"]["totalTokens"] == 75
    finally:
        db.close()


@pytest.mark.asyncio
async def test_paused_failed_and_timed_out_executions_report_partial_usage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _setup_env(tmp_path, monkeypatch)
    try:
        # 1. Paused (waiting_for_approval)
        async def _pause_script(turn: int, pname: str, model: str, messages, system_prompt, tools):
            return LLMResponse(
                content="",
                tool_calls=[
                    ToolCall(
                        id="tc_apr",
                        name="request_human_approval",
                        arguments={
                            "action_type": "external_publication",
                            "description": "Publish post externally",
                        },
                    )
                ],
                usage=TokenUsage(25, 15, 40),
                provider=pname,
                model=model,
                raw_metadata={"cost_usd": 0.001},
            )

        gw_pause = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": _ScriptedProvider("caffeine", _pause_script)},
        )
        orch_pause = Orchestrator(settings=settings, secrets=secrets, db=db, gateway=gw_pause)
        paused = await orch_pause.execute_specialist_task(
            {
                "taskId": "task_paused_usage",
                "userId": "u_p",
                "workspaceId": "ws_p",
                "teamKey": "marketing_strategy",
                "objective": "Publish post externally",
            }
        )
        assert paused["status"] == "waiting_for_approval"
        assert paused["usage"]["aiRequests"] == 1
        assert paused["usage"]["promptTokens"] == 25
        assert paused["usage"]["completionTokens"] == 15
        assert paused["usage"]["totalTokens"] == 40
        assert paused["usage"]["specialistExecutions"] == 1
        assert paused["usage"]["reportedCostUsd"] == pytest.approx(0.001)

        # 2. Failed after 1 successful tool turn
        async def _fail_on_turn2(turn: int, pname: str, model: str, messages, system_prompt, tools):
            if turn == 1:
                return LLMResponse(
                    content="",
                    tool_calls=[ToolCall(id="tc_ws_f", name="web_search", arguments={"query": "cbn"})],
                    usage=TokenUsage(12, 8, 20),
                    provider=pname,
                    model=model,
                )
            raise ProviderError("Upstream down", pname, retryable=False, status_code=500)

        gw_fail = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": _ScriptedProvider("caffeine", _fail_on_turn2)},
        )
        orch_fail = Orchestrator(settings=settings, secrets=secrets, db=db, gateway=gw_fail)

        async def _fake_search(query: str, max_results: int = 5) -> dict[str, Any]:
            return {"query": query, "count": 0, "results": [], "wrapped_summary": "", "limitations": None}

        monkeypatch.setattr(orch_fail.web_research, "search", _fake_search)
        failed = await orch_fail.execute_specialist_task(
            {
                "taskId": "task_failed_usage",
                "userId": "u_f",
                "workspaceId": "ws_f",
                "teamKey": "marketing_strategy",
                "objective": "Research market and draft copy.",
            }
        )
        assert failed["status"] == "failed"
        assert failed["usage"]["aiRequests"] == 1
        assert failed["usage"]["totalTokens"] == 20
        assert failed["usage"]["billableToolCalls"] == 1
        assert failed["usage"]["reportedCostUsd"] is None

        # 3. Timed out after 1 successful turn
        async def _timeout_on_turn2(turn: int, pname: str, model: str, messages, system_prompt, tools):
            if turn == 1:
                return LLMResponse(
                    content="",
                    tool_calls=[
                        ToolCall(
                            id="tc_wr_t",
                            name="workspace_file_write",
                            arguments={"filename": "partial.md", "content": "Partial"},
                        )
                    ],
                    usage=TokenUsage(18, 12, 30),
                    provider=pname,
                    model=model,
                )
            await asyncio.sleep(0.5)
            return LLMResponse(content="Too late", provider=pname, model=model, usage=TokenUsage(1, 1, 2))

        gw_to = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": _ScriptedProvider("caffeine", _timeout_on_turn2)},
        )
        orch_to = Orchestrator(settings=settings, secrets=secrets, db=db, gateway=gw_to)
        timed_out = await orch_to.execute_specialist_task(
            {
                "taskId": "task_timeout_usage",
                "userId": "u_t",
                "workspaceId": "ws_t",
                "teamKey": "marketing_strategy",
                "objective": "Write partial brief then stall.",
                "timeoutMs": 120,
            }
        )
        assert timed_out["status"] == "failed"
        assert timed_out["error"]["code"] == "specialist_timeout"
        assert timed_out["usage"]["aiRequests"] == 1
        assert timed_out["usage"]["totalTokens"] == 30
        assert timed_out["usage"]["durationMs"] >= 100
    finally:
        db.close()


@pytest.mark.asyncio
async def test_internal_api_respond_and_tasks_execute_enforce_policy_and_return_usage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _setup_env(tmp_path, monkeypatch)
    try:
        async def _respond_script(turn: int, pname: str, model: str, messages, system_prompt, tools):
            tool_names = [t.name for t in tools]
            if turn == 1 and "web_search" in tool_names:
                return LLMResponse(
                    content="",
                    tool_calls=[ToolCall(id="tc_ws_api", name="web_search", arguments={"query": "cbn kyc"})],
                    usage=TokenUsage(20, 10, 30),
                    provider=pname,
                    model=model,
                    raw_metadata={"cost_usd": 0.0005},
                )
            if turn == 1 and "memory_search" in tool_names:
                return LLMResponse(
                    content="",
                    tool_calls=[ToolCall(id="tc_ms_api", name="memory_search", arguments={"query": "cbn kyc"})],
                    usage=TokenUsage(20, 10, 30),
                    provider=pname,
                    model=model,
                    raw_metadata={"cost_usd": 0.0005},
                )
            return LLMResponse(
                content=json.dumps({"summary": "Internal API response ready."}),
                usage=TokenUsage(40, 20, 60),
                provider=pname,
                model=model,
                raw_metadata={"cost_usd": 0.0010},
            )

        caffeine_prov = _ScriptedProvider("caffeine", _respond_script, models=["router"])
        gemini_prov = _ScriptedProvider("gemini", _respond_script, models=["gemini-2.5-flash"])
        gw = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": caffeine_prov, "gemini": gemini_prov},
        )
        orch = Orchestrator(settings=settings, secrets=secrets, db=db, gateway=gw)

        async def _fake_search(query: str, max_results: int = 5) -> dict[str, Any]:
            return {"query": query, "count": 0, "results": [], "wrapped_summary": "", "limitations": None}

        monkeypatch.setattr(orch.web_research, "search", _fake_search)

        app = create_internal_app(orch, TEST_INTERNAL_SECRET)
        client = TestClient(app)

        # 1. POST /internal/v1/twin/respond with modelPolicy forcing gemini
        resp_headers = sign_internal_request(TEST_INTERNAL_SECRET, "POST", "/internal/v1/twin/respond")
        respond_res = client.post(
            "/internal/v1/twin/respond",
            headers=resp_headers,
            json={
                "userId": "user_1",
                "workspaceId": "ws_1",
                "conversationId": "conv_1",
                "messageId": "msg_1",
                "message": "Look up CBN KYC rules for me.",
                "history": [],
                "modelPolicy": {
                    "maxCostTier": 1,
                    "allowedProviders": ["gemini"],
                    "maxTokenBudget": 5000,
                },
            },
        )
        assert respond_res.status_code == 200
        respond_data = respond_res.json()
        assert "usage" in respond_data
        assert respond_data["usage"]["provider"] == "gemini"
        assert respond_data["usage"]["model"] == "gemini-2.5-flash"
        assert respond_data["usage"]["promptTokens"] == 60
        assert respond_data["usage"]["completionTokens"] == 30
        assert respond_data["usage"]["totalTokens"] == 90
        assert respond_data["usage"]["aiRequests"] == 2
        assert respond_data["usage"]["billableToolCalls"] == 0
        assert respond_data["usage"]["reportedCostUsd"] == pytest.approx(0.0015)
        assert len(caffeine_prov.calls) == 0

        # 2. POST /internal/v1/twin/tasks/execute with modelPolicy forcing caffeine (tier 0)
        gemini_prov.calls.clear()
        exec_headers = sign_internal_request(
            TEST_INTERNAL_SECRET, "POST", "/internal/v1/twin/tasks/execute"
        )
        exec_res = client.post(
            "/internal/v1/twin/tasks/execute",
            headers=exec_headers,
            json={
                "taskId": "task_api_usage",
                "userId": "user_1",
                "workspaceId": "ws_1",
                "teamKey": "marketing_strategy",
                "objective": "Draft launch positioning statement.",
                "modelPolicy": {
                    "maxCostTier": 0,
                    "allowedProviders": ["caffeine"],
                    "maxTokenBudget": 4000,
                },
            },
        )
        assert exec_res.status_code == 200
        exec_data = exec_res.json()
        assert exec_data["status"] == "completed"
        assert exec_data["usage"]["provider"] == "caffeine"
        assert exec_data["usage"]["model"] == "router"
        assert exec_data["usage"]["aiRequests"] == 2
        assert exec_data["usage"]["specialistExecutions"] == 1
        assert exec_data["usage"]["billableToolCalls"] == 1
        assert exec_data["usage"]["totalTokens"] == 90
        assert exec_data["usage"]["reportedCostUsd"] == pytest.approx(0.0015)
        assert len(gemini_prov.calls) == 0
    finally:
        db.close()
