"""9 Mandatory Acceptance Tests for the Autonomous Multi-Agent AI Organisation."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pytest

from multi_agent_system.agents.base_agent import ExecutionContext
from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.ai_discovery import AIDiscoveryService, AITestingAgent, ProviderTestReport
from multi_agent_system.core.model_gateway import ModelGateway
from multi_agent_system.core.model_router import ModelProfile, ModelRouter
from multi_agent_system.core.orchestrator import Orchestrator
from multi_agent_system.core.scheduler import BackgroundScheduler
from multi_agent_system.core.task_manager import TaskStatus
from multi_agent_system.integrations.telegram import TelegramControlCentre
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.providers.base import BaseProvider, LLMMessage, LLMResponse, TokenUsage


class ScriptedMockProvider(BaseProvider):
    """Deterministic async mock provider matching BaseProvider.generate signature."""

    def __init__(self, name: str, script_fn: Any) -> None:
        self.name = name
        self._script_fn = script_fn
        self.calls: list[dict[str, Any]] = []

    def is_configured(self) -> bool:
        return True

    async def validate_connection(self) -> tuple[bool, str]:
        return True, "Scripted provider ready"

    async def list_models(self) -> list[str]:
        return [f"{self.name}/default", f"{self.name}/fallback-free:free"]

    async def generate(
        self,
        messages: list[LLMMessage],
        model: str,
        system_prompt: str = "",
        tools: list[Any] | None = None,
        max_output_tokens: int = 2048,
        temperature: float = 0.2,
        timeout: float | None = None,
    ) -> LLMResponse:
        self.calls.append({"model": model, "messages": messages, "system_prompt": system_prompt})
        return await self._script_fn(self.name, model, messages, system_prompt, tools)


def _make_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[SystemSettings, SecretManager, DatabaseManager]:
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123456:TEST_BOT_TOKEN")
    monkeypatch.setenv("TELEGRAM_OWNER_ID", "123456789")
    monkeypatch.setenv("GEMINI_API_KEY", "AIzaTestKey1234567890")
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-v1-test1234567890")
    secrets = SecretManager()
    settings = SystemSettings.load_or_create(base_data_dir=tmp_path, secrets=secrets)
    db = DatabaseManager(settings.db_path)
    return settings, secrets, db


# 1. Dynamic team creation (proportional, role-matched skills, least-privilege tools)
@pytest.mark.asyncio
async def test_1_dynamic_team_creation_fintech_vs_simple(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        async def _script(pname, model, messages, system_prompt, tools):
            return LLMResponse(content="Simple direct answer: 4", provider=pname, model=model, usage=TokenUsage(5, 5, 10))

        prov = ScriptedMockProvider("openrouter", _script)
        gw = ModelGateway(settings, secrets, db, providers={"caffeine": prov, "openrouter": prov, "gemini": prov})
        orch = Orchestrator(settings, secrets, db, gateway=gw)

        # Simple task via manager should NOT spawn unnecessary specialists
        simple_task, simple_res = await orch.execute_task("What is 2 + 2?", agent_name="manager")
        assert simple_res.success is True
        assert len(orch.registry.list_agents(status="active")) == 0

        # Complex objective triggers proportional multi-department team assembly
        specs = orch.factory.assemble_team_for_objective(
            objective="Build a Nigerian fintech application with CBN KYC compliance, Paystack backend APIs, and automated QA",
            project_slug="naija_fintech",
        )
        assert len(specs) >= 4
        departments = {s.department for s in specs}
        assert {"research", "product_strategy", "engineering", "qa_security"}.intersection(departments) == {
            "research",
            "product_strategy",
            "engineering",
            "qa_security",
        }

        # Verify role-matched skills and least-privilege tools
        qa_agents = [s for s in specs if s.department == "qa_security"]
        assert qa_agents and "test_driven_qa" in qa_agents[0].assigned_skills
        assert "python_exec" in qa_agents[0].allowed_tools
        assert "assemble_project_team" not in qa_agents[0].allowed_tools

        res_agents = [s for s in specs if s.department == "research"]
        assert res_agents and "web_search" in res_agents[0].allowed_tools
        assert "shell_exec" not in res_agents[0].allowed_tools
    finally:
        db.close()


# 2. Cortex Memory persistence, bounded snapshot, selective retrieval, consolidation
@pytest.mark.asyncio
async def test_2_cortex_memory_persistence_and_selective_retrieval(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    orch = Orchestrator(settings, secrets, db)
    cortex = orch.cortex

    cortex.update_user_profile("Software developer building Nigerian fintech systems.")
    cortex.update_core_memory("Primary deployment targets: Google Colab & Heroku.")
    cortex.set_preference("currency", "NGN")
    cortex.update_project_memory(
        project_slug="fintech_ng",
        section="Integrations & Compliance",
        entry="Integrating Paystack & Flutterwave webhooks with CBN Tier-1 KYC limits.",
        title="Nigerian Fintech Platform",
    )
    cortex.update_project_memory(
        project_slug="unrelated_recipe_app",
        section="Cooking Notes",
        entry="Italian pasta sauce timing and tomato basil temperatures.",
        title="Pasta App",
    )
    cortex.record_decision(
        title="Payment Gateway",
        decision="Use Paystack primary with Flutterwave failover for Nigerian transfers",
        rationale="Higher bank transfer settlement reliability",
        author="manager",
        project_slug="fintech_ng",
        minority_opinions=["Minority note: evaluate latency overhead of dual webhook verification."],
    )
    # Deliberately add duplicate line to test deduplication/consolidation
    cortex.update_core_memory("Primary deployment targets: Google Colab & Heroku.")
    stats = cortex.maintain_and_consolidate()
    assert stats["indexed_files"] >= 4
    db.close()

    # Simulated full restart
    settings2 = SystemSettings.load_or_create(base_data_dir=tmp_path, secrets=secrets)
    db2 = DatabaseManager(settings2.db_path)
    try:
        orch2 = Orchestrator(settings2, secrets, db2)
        snapshot = orch2.cortex.get_frozen_snapshot()
        assert "fintech" in snapshot.lower()
        assert len(orch2.cortex.user_path.read_text(encoding="utf-8")) <= 1375
        assert len(orch2.cortex.memory_path.read_text(encoding="utf-8")) <= 2200

        retrieved = orch2.cortex.retrieve_relevant_context(
            "Paystack KYC compliance",
            project_slug="fintech_ng",
        )
        combined_text = "\n".join(m.content for m in retrieved)
        assert "Paystack" in combined_text
        assert "tomato basil" not in combined_text
    finally:
        db2.close()


# 3. Multi-round virtual meeting & constructive peer critique
@pytest.mark.asyncio
async def test_3_virtual_meeting_and_constructive_critique(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        async def _script(pname, model, messages, system_prompt, tools):
            prompt_txt = (messages[-1].content or "").lower()
            if "you are the central manager agent" in system_prompt.lower():
                return LLMResponse(
                    content=(
                        "CONSENSUS: Adopt Paystack primary + Flutterwave fallback with strict idempotency keys.\n"
                        "MINORITY: Security Auditor noted extra webhook signature latency under surge load."
                    ),
                    provider=pname,
                    model=model,
                    usage=TokenUsage(15, 20, 35),
                )
            if "critique" in prompt_txt or "challenges" in prompt_txt or "weakness" in prompt_txt:
                return LLMResponse(
                    content="Critique: Paystack single-gateway reliance risks downtime; add idempotency keys & Flutterwave fallback.",
                    provider=pname,
                    model=model,
                    usage=TokenUsage(12, 16, 28),
                )
            return LLMResponse(
                content="Proposal: Event-driven ledger with PostgreSQL ACID transactions and CBN KYC checks.",
                provider=pname,
                model=model,
                usage=TokenUsage(10, 14, 24),
            )

        prov = ScriptedMockProvider("openrouter", _script)
        gw = ModelGateway(settings, secrets, db, providers={"caffeine": prov, "openrouter": prov, "gemini": prov})
        orch = Orchestrator(settings, secrets, db, gateway=gw)

        specs = orch.factory.assemble_team_for_objective(
            "Nigerian fintech payment architecture review",
            project_slug="fintech_ng",
        )[:3]
        ctx = ExecutionContext(task_id="task_mtg_1", session_id="mtg_test", project_slug="fintech_ng")
        summary = await orch.collaboration.convene_meeting(
            topic="Select ledger & payment gateway resilience strategy",
            participant_ids=[s.agent_id for s in specs],
            ctx=ctx,
            project_slug="fintech_ng",
            max_rounds=3,
        )
        assert len(summary.rounds) == 3
        assert "Paystack" in summary.consensus
        row = db.fetchone("SELECT * FROM meeting_sessions WHERE meeting_id = ?", (summary.meeting_id,))
        assert row is not None
        decisions_md = orch.cortex.decisions_path.read_text(encoding="utf-8")
        assert "Select ledger & payment gateway resilience strategy" in decisions_md
    finally:
        db.close()


# 4. Central Manager progress reporting & user-facing orchestration
@pytest.mark.asyncio
async def test_4_central_manager_progress_and_orchestration(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        async def _script(pname, model, messages, system_prompt, tools):
            return LLMResponse(
                content="Synthesized executive plan delivered.",
                provider=pname,
                model=model,
                usage=TokenUsage(10, 12, 22),
            )

        prov = ScriptedMockProvider("caffeine", _script)
        gw = ModelGateway(settings, secrets, db, providers={"caffeine": prov, "openrouter": prov, "gemini": prov})
        orch = Orchestrator(settings, secrets, db, gateway=gw)
        steps_seen: list[str] = []

        async def _progress(label: str) -> None:
            steps_seen.append(label)

        task, res = await orch.run_team_task(
            objective=(
                "Build a Nigerian fintech mobile wallet platform with CBN KYC compliance research, "
                "software architecture design, backend Paystack API engineering, database ledger, and automated QA testing"
            ),
            progress_callback=_progress,
        )
        assert res.success is True
        assert task.status == TaskStatus.COMPLETED
        assert len(steps_seen) >= 2
        assert any("team" in s.lower() or "meeting" in s.lower() or "specialist" in s.lower() for s in steps_seen)
    finally:
        db.close()


# 5. Dynamic QA skill assignment & real sandbox code verification
@pytest.mark.asyncio
async def test_5_qa_skill_and_sandbox_execution(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        orch = Orchestrator(settings, secrets, db)
        qa_spec = orch.factory.create_specialist(
            role="Automated QA Engineer",
            department="qa",
            responsibility="Verify calculation logic with automated tests",
            objective="Run deterministic tests in sandbox",
            project_slug="qa_verify",
        )
        assert qa_spec.department == "qa_security"
        assert "test_driven_qa" in qa_spec.assigned_skills
        assert "python_exec" in qa_spec.allowed_tools

        py_out = await orch.python_runner.execute(
            "assert round(1000 * 0.015, 2) == 15.0\nprint('QA_PASS')",
            agent_name=qa_spec.agent_id,
        )
        assert py_out.success is False
        assert py_out.blocked_reason == "host_execution_disabled"
    finally:
        db.close()


# 6. Intelligent context-aware ModelRouter & cross-model fallback
@pytest.mark.asyncio
async def test_6_intelligent_model_router_and_fallback(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        router = ModelRouter(db)
        router.upsert_model(
            ModelProfile(
                registry_id="openrouter:qwen/qwen3-coder:free",
                provider="openrouter",
                model_id="qwen/qwen3-coder:free",
                capabilities=["coding", "reasoning", "tools"],
                context_window=65536,
                is_free=True,
                cost_tier=0,
            )
        )
        cls_code = ModelRouter.classify_request(
            [LLMMessage(role="user", content="Implement FastAPI OAuth2 endpoint and fix pytest assertion")],
            system_prompt="Backend Engineer",
        )
        assert cls_code.task_type == "coding"
        candidates = router.select_candidates(cls_code, configured_providers={"openrouter", "caffeine"})
        assert len(candidates) >= 1
        assert candidates[0].is_free is True

        # Verify context trimming prevents overflow
        long_msgs = [LLMMessage(role="user", content="x " * 1000) for _ in range(12)]
        trimmed = ModelRouter.trim_messages_to_context(
            long_msgs,
            system_prompt="You are a coder.",
            context_window=2048,
            max_output_tokens=512,
        )
        assert len(trimmed) < len(long_msgs)

        # Verify automatic fallback + cooldown on rate-limit failure
        class RateLimitProvider(ScriptedMockProvider):
            async def generate(
                self,
                messages,
                model,
                system_prompt="",
                tools=None,
                max_output_tokens=2048,
                temperature=0.2,
                timeout=None,
            ):
                raise RuntimeError("429 Too Many Requests: rate limit exceeded")

        bad_caffeine = RateLimitProvider("caffeine", None)

        async def _ok_script(pname, model, messages, system_prompt, tools):
            return LLMResponse(content="Recovered on fallback provider", provider=pname, model=model, usage=TokenUsage(5, 8, 13))

        good_openrouter = ScriptedMockProvider("openrouter", _ok_script)
        gw = ModelGateway(
            settings,
            secrets,
            db,
            providers={"caffeine": bad_caffeine, "openrouter": good_openrouter},
        )
        resp = await gw.generate_for_agent(
            agent_name="manager",
            messages=[LLMMessage(role="user", content="Write a Python parser")],
        )
        assert resp.provider == "openrouter"
        assert resp.fallback_used is True
    finally:
        db.close()


# 7. Autonomous AI Discovery, AITestingAgent, Tier-2 Approval Gate & Sub-bot Forwarding
@pytest.mark.asyncio
async def test_7_ai_discovery_testing_approval_and_forwarding(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        orch = Orchestrator(settings, secrets, db)
        db.execute(
            """
            INSERT INTO sub_bots (bot_id, username, role_or_department, assigned_agent_id, secret_vault_key, forwarding_enabled, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            ("sub_99", "ai_radar_bot", "ai_discovery", "manager", "KEY_SUB_99", 1, "active", "2026-01-01T00:00:00Z"),
        )
        forwarded_msgs: list[str] = []

        async def _fake_forward(msg: str) -> int:
            forwarded_msgs.append(msg)
            return 1

        monkeypatch.setattr(orch.bot_factory, "forward_to_subscribers", _fake_forward)

        class _PassTester(AITestingAgent):
            async def test_provider_model(
                self,
                candidate_id: str,
                provider_name: str,
                provider: BaseProvider,
                model_id: str,
                claimed_context_window: int = 8192,
                probe_tools: bool = True,
            ) -> ProviderTestReport:
                return ProviderTestReport(
                    candidate_id=candidate_id,
                    provider_name=provider_name,
                    model_id=model_id,
                    passed=True,
                    connectivity_ok=True,
                    generation_ok=True,
                    supports_tools=True,
                    verified_context_window=claimed_context_window,
                    latency_ms=145.0,
                )

        disc = AIDiscoveryService(
            db=db,
            secrets=secrets,
            gateway=orch.gateway,
            web_research=orch.web_research,
            permissions=orch.permissions,
            notify_callback=None,
            forward_callback=orch.bot_factory.forward_to_subscribers,
        )
        disc.tester = _PassTester()

        async def _dummy_script(pname, model, messages, system_prompt, tools):
            return LLMResponse(content="OK", provider=pname, model=model, usage=TokenUsage(2, 2, 4))

        dummy_prov = ScriptedMockProvider("groq_free", _dummy_script)
        report = await disc.submit_and_verify_external_provider(
            provider_name="groq_free",
            base_url="https://api.groq.com/openai/v1",
            model_id="llama-3.3-70b-versatile",
            provider=dummy_prov,
            docs_url="https://github.com/cheahjs/free-llm-api-resources",
            auto_approve=False,
        )
        assert report.passed is True
        # Must NOT register into live gateway until owner approves
        assert "groq_free" not in orch.gateway.providers
        assert len(forwarded_msgs) == 1
        assert "groq_free" in forwarded_msgs[0]

        pending = orch.permissions.list_pending_approvals()
        assert len(pending) == 1
        req = orch.permissions.resolve_approval(pending[0].approval_id, approved=True)
        assert req is not None and req.status == "APPROVED"

        # Simulate Telegram handle_approve side-effect applying the approved Tier-2 provider
        tg = TelegramControlCentre(orch)
        note = await tg._apply_approval_side_effects(req, approved=True)
        assert "groq_free" in note
        assert "groq_free" in orch.gateway.providers
    finally:
        db.close()


# 8. Crash & restart recovery with active dynamic agents
@pytest.mark.asyncio
async def test_8_crash_and_restart_with_dynamic_agents(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    orch = Orchestrator(settings, secrets, db)
    spec = orch.factory.create_specialist(
        role="Database Specialist",
        department="engineering",
        responsibility="Design ledger schema",
        objective="ACID wallet schema",
        project_slug="wallet_v1",
    )
    crashed = orch.tasks.create_task("Run schema migration", assigned_agent=spec.agent_id)
    orch.tasks.update_status(crashed.task_id, TaskStatus.RUNNING)
    db.close()

    # Restart on same data directory
    settings2 = SystemSettings.load_or_create(base_data_dir=tmp_path, secrets=secrets)
    db2 = DatabaseManager(settings2.db_path)
    try:
        orch2 = Orchestrator(settings2, secrets, db2)
        restored_agent = orch2.get_agent(spec.agent_id)
        assert restored_agent is not None
        assert "Database Specialist" in restored_agent.role

        recovered = orch2.tasks.recover_interrupted_tasks()
        assert len(recovered) == 1
        assert recovered[0].task_id == crashed.task_id
        assert recovered[0].status == TaskStatus.PAUSED
    finally:
        db2.close()


# 9. Controlled autonomy: depth, cycle, agent call budget, daily background token budget, approval gate
@pytest.mark.asyncio
async def test_9_controlled_autonomy_guardrails(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        orch = Orchestrator(settings, secrets, db)
        s1 = orch.factory.create_specialist("Security Engineer", "engineering", "Audit", "Audit", "sec")

        # Exceed max_agent_calls_per_task
        over_calls_ctx = ExecutionContext(
            task_id="t_budget",
            session_id="s_budget",
            delegation_depth=1,
            call_stack=["manager"],
            agent_call_count=settings.max_agent_calls_per_task,
        )
        blocked = await orch.delegate("manager", s1.agent_id, "Do work", over_calls_ctx)
        assert blocked.success is False
        assert "maximum agent calls" in (blocked.error or "").lower()

        # Daily background token budget exhaustion blocks further scheduler runs
        db.execute(
            """
            INSERT INTO provider_usage_log (
                task_id, agent_name, provider, model, prompt_tokens, completion_tokens, total_tokens, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "bg_usage_1",
                "scheduler",
                "openrouter",
                "free",
                10000,
                6000,
                settings.daily_background_token_budget + 500,
                datetime.now(timezone.utc).isoformat(),
            ),
        )
        scheduler = BackgroundScheduler(
            settings=settings,
            db=db,
            cortex=orch.cortex,
            discovery=orch.discovery,
        )
        out = await scheduler.run_job_now("memory_maintenance")
        assert "budget" in out.lower()
    finally:
        db.close()
