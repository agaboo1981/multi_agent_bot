"""Verification suite for WorkBuddy-style Team of Experts subsystem."""

from __future__ import annotations

import asyncio
import copy
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from multi_agent_system.agents.base_agent import AgentExecutionResult, ExecutionContext
from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.expert_teams import (
    DirectRouteRule,
    ExpertMemberSpec,
    ExpertTeamPackage,
    ExpertWorkflowSpec,
    WorkflowPhase,
    build_builtin_expert_teams,
    load_team_package_from_dir,
    save_team_package_to_dir,
    validate_expert_team_package,
)
from multi_agent_system.core.model_gateway import ModelGateway
from multi_agent_system.core.orchestrator import Orchestrator
from multi_agent_system.core.task_manager import TaskStatus
from multi_agent_system.integrations.telegram import TelegramControlCentre
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.providers.base import (
    BaseProvider,
    LLMMessage,
    LLMResponse,
    TokenUsage,
    ToolDefinition,
)


class ScriptedProvider(BaseProvider):
    """Deterministic scripted provider for testing parallel/serial Expert Team SOPs."""

    def __init__(self, script_fn: Any = None) -> None:
        self.name = "caffeine"
        self._script_fn = script_fn
        self.calls: list[dict[str, Any]] = []

    def is_configured(self) -> bool:
        return True

    async def validate_connection(self) -> tuple[bool, str]:
        return True, "ok"

    async def list_models(self) -> list[str]:
        return ["router"]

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
            {"model": model, "messages": messages, "system_prompt": system_prompt}
        )
        if self._script_fn:
            return await self._script_fn(messages, model, system_prompt)
        return LLMResponse(
            content="Default expert response",
            provider=self.name,
            model=model,
            usage=TokenUsage(prompt_tokens=10, completion_tokens=12, total_tokens=22),
        )


def _make_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[SystemSettings, SecretManager, DatabaseManager]:
    monkeypatch.setenv("TELEGRAM_OWNER_ID", "123456789")
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "999999999:AAFakeTelegramBotTokenForTestingOnly")
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-v1-testsecretvalue1234567890")
    monkeypatch.setenv("GEMINI_API_KEY", "AIzaSyTestSecretValue123456789012345")
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "sk-ant-testcaffeinevalue1234567890")
    secrets = SecretManager()
    settings = SystemSettings.load_or_create(base_data_dir=tmp_path, secrets=secrets)
    db = DatabaseManager(settings.db_path)
    return settings, secrets, db


def _make_fake_tg_update(user_id: int, text: str = "", args: list[str] | None = None):
    replies: list[str] = []

    class FakeMessage:
        def __init__(self) -> None:
            self.edits: list[str] = []

        async def reply_text(self, msg: str, **kwargs: Any) -> Any:
            replies.append(msg)
            edited = self

            class SentMsg:
                async def edit_text(self, new_msg: str, **kw: Any) -> None:
                    edited.edits.append(new_msg)

                async def delete(self) -> None:
                    return None

            return SentMsg()

    msg_obj = FakeMessage()

    class FakeChat:
        id = user_id

        async def send_action(self, action: Any) -> None:
            return None

    update = SimpleNamespace(
        effective_user=SimpleNamespace(id=user_id, username="owner"),
        effective_chat=FakeChat(),
        effective_message=msg_obj,
        callback_query=None,
    )
    context = SimpleNamespace(args=args or [])
    return update, context, replies


def test_builtin_expert_teams_pass_strict_validation() -> None:
    teams = build_builtin_expert_teams()
    assert len(teams) == 5
    for pkg in teams:
        report = validate_expert_team_package(pkg)
        assert report.valid, f"{pkg.team_id} failed validation: {report.errors}"
        assert len(pkg.tags) == 3
        assert len(pkg.quick_prompts) == 3
        assert pkg.default_init_prompt == pkg.quick_prompts[0]


def test_validator_catches_all_workbuddy_iron_law_and_schema_violations() -> None:
    base = build_builtin_expert_teams()[0]

    # 1. Generic "team-lead" forbidden
    bad_lead = copy.deepcopy(base)
    bad_lead.lead_agent_id = "team-lead"
    bad_lead.members[0].member_id = "team-lead"
    r1 = validate_expert_team_package(bad_lead)
    assert not r1.valid
    assert any("team-lead" in e for e in r1.errors)

    # 2. Missing lead member
    no_lead = copy.deepcopy(base)
    no_lead.members = [m for m in no_lead.members if m.role != "lead"]
    r2 = validate_expert_team_package(no_lead)
    assert not r2.valid
    assert any("exactly 1 lead" in e for e in r2.errors)

    # 3. Red Line #5: spawning lead inside workflow phase
    lead_spawn = copy.deepcopy(base)
    lead_spawn.workflows[0].phases[0].members.append(lead_spawn.lead_agent_id)
    r3 = validate_expert_team_package(lead_spawn)
    assert not r3.valid
    assert any("Red Line" in e for e in r3.errors)

    # 4. Bad categoryId, wrong tag/prompt count, [TODO] placeholder
    bad_meta = copy.deepcopy(base)
    bad_meta.category_id = "99-Invalid"
    bad_meta.tags = ["One", "Two"]
    bad_meta.quick_prompts = ["Only one"]
    bad_meta.default_init_prompt = "Mismatch"
    bad_meta.description = "[TODO: fill description]"
    r4 = validate_expert_team_package(bad_meta)
    assert not r4.valid
    assert any("category_id" in e for e in r4.errors)
    assert any("tags must contain exactly 3" in e for e in r4.errors)
    assert any("quick_prompts must contain exactly 3" in e for e in r4.errors)
    assert any("[TODO]" in e for e in r4.errors)

    # 5. Forward/invalid input_from_phases reference & invalid direct route
    bad_deps = copy.deepcopy(base)
    bad_deps.workflows[0].phases[0].input_from_phases = ["p2-architecture"]
    bad_deps.direct_routes.append(DirectRouteRule(member_id=bad_deps.lead_agent_id, keywords=["lead"]))
    r5 = validate_expert_team_package(bad_deps)
    assert not r5.valid
    assert any("not an earlier phase" in e for e in r5.errors)
    assert any("DirectRouteRule cannot route directly to lead" in e for e in r5.errors)


def test_disk_package_roundtrip_workbuddy_format(tmp_path: Path) -> None:
    pkg = build_builtin_expert_teams()[1]  # deep-research-team
    pkg_dir = tmp_path / pkg.team_id
    save_team_package_to_dir(pkg, pkg_dir)

    assert (pkg_dir / ".codebuddy-plugin" / "plugin.json").exists()
    assert (pkg_dir / "settings.json").exists()
    settings_data = json.loads((pkg_dir / "settings.json").read_text(encoding="utf-8"))
    assert settings_data["agent"] == pkg.lead_agent_id

    for m in pkg.members:
        assert (pkg_dir / "agents" / f"{m.member_id}.md").exists()

    loaded = load_team_package_from_dir(pkg_dir)
    report = validate_expert_team_package(loaded)
    assert report.valid, report.errors
    assert loaded.team_id == pkg.team_id
    assert loaded.lead_agent_id == pkg.lead_agent_id
    assert len(loaded.members) == len(pkg.members)
    assert len(loaded.workflows) == len(pkg.workflows)


def test_recommend_teams_scoring_and_active_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        orch = Orchestrator(settings, secrets, db)

        # Active team guard returns early without replacing/recommending
        guarded = orch.expert_teams.recommend_teams(
            intent="audit our security vulnerabilities",
            active_team_id="software-company",
        )
        assert guarded["already_active"] is True
        assert guarded["active_team_id"] == "software-company"
        assert guarded["recommendations"] == []

        # Security intent ranks security-audit-team in top 3 (first)
        sec_rec = orch.expert_teams.recommend_teams(
            intent="Perform an adversarial security audit and threat model on OAuth2 webhooks"
        )
        assert sec_rec["already_active"] is False
        assert 1 <= len(sec_rec["recommendations"]) <= 3
        assert sec_rec["recommendations"][0]["team_id"] == "security-audit-team"

        # Investment intent ranks investment-analysis-team first
        inv_rec = orch.expert_teams.recommend_teams(
            intent="Write an equity valuation memo and stock thesis for NVIDIA"
        )
        assert inv_rec["recommendations"][0]["team_id"] == "investment-analysis-team"
    finally:
        db.close()


def test_summon_team_materializes_least_privilege_hierarchy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        orch = Orchestrator(settings, secrets, db)
        summoned = orch.expert_teams.summon_team(
            team_id="deep-research-team",
            project_slug="agent-frameworks",
            objective="Compare orchestration frameworks",
        )
        lead_spec = summoned["deep-research-lead"]
        assert lead_spec.reports_to == "manager"
        assert "send_agent_message" in lead_spec.allowed_tools

        for mid in ("source-investigator", "fact-verifier", "synthesis-writer"):
            spec = summoned[mid]
            assert spec.reports_to == lead_spec.agent_id
            # Hub-and-spoke rule: members cannot send direct peer messages bypassing Lead
            assert "send_agent_message" not in spec.allowed_tools
            persisted = orch.registry.get_agent(spec.agent_id)
            assert persisted is not None
            assert persisted.reports_to == lead_spec.agent_id
    finally:
        db.close()


@pytest.mark.asyncio
async def test_parallel_and_serial_handoff_hub_and_spoke_execution(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        active_parallel = 0
        max_parallel_seen = 0
        recorded_prompts: dict[str, str] = {}

        async def _script(messages: list[LLMMessage], model: str, system_prompt: str) -> LLMResponse:
            nonlocal active_parallel, max_parallel_seen
            user_msg = messages[-1].content
            if system_prompt.startswith("You are Liam Mercer"):
                active_parallel += 1
                max_parallel_seen = max(max_parallel_seen, active_parallel)
                await asyncio.sleep(0.05)
                active_parallel -= 1
                recorded_prompts["investigator"] = user_msg
                return LLMResponse(
                    content="INVESTIGATOR_VERBATIM_EVIDENCE: SQLite WAL handles 10k reads/s.",
                    provider="caffeine",
                    model=model,
                    usage=TokenUsage(prompt_tokens=10, completion_tokens=20, total_tokens=30),
                )
            if system_prompt.startswith("You are Sora Takahashi"):
                active_parallel += 1
                max_parallel_seen = max(max_parallel_seen, active_parallel)
                await asyncio.sleep(0.05)
                active_parallel -= 1
                recorded_prompts["verifier"] = user_msg
                return LLMResponse(
                    content="VERIFIER_VERBATIM_AUDIT: Multi-writer FUSE mounts risk lock contention.",
                    provider="caffeine",
                    model=model,
                    usage=TokenUsage(prompt_tokens=10, completion_tokens=20, total_tokens=30),
                )
            if system_prompt.startswith("You are Aria Sterling"):
                recorded_prompts["writer"] = user_msg
                return LLMResponse(
                    content="SYNTHESIS_DRAFT: Balanced SQLite vs Postgres recommendation.",
                    provider="caffeine",
                    model=model,
                    usage=TokenUsage(prompt_tokens=15, completion_tokens=25, total_tokens=40),
                )
            if system_prompt.startswith("You are Dr. Naomi Vance"):
                recorded_prompts["lead"] = user_msg
                return LLMResponse(
                    content="FINAL_LEAD_REPORT: Cited synthesis approved by Research Editor.",
                    provider="caffeine",
                    model=model,
                    usage=TokenUsage(prompt_tokens=20, completion_tokens=30, total_tokens=50),
                )
            return LLMResponse(content="ok", provider="caffeine", model=model)

        gateway = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": ScriptedProvider(_script)},
        )
        orch = Orchestrator(settings, secrets, db, gateway=gateway)

        progress_steps: list[str] = []

        async def _on_progress(msg: str) -> None:
            progress_steps.append(msg)

        task, result = await orch.run_expert_team_task(
            team_id="deep-research-team",
            objective="Compare SQLite WAL vs Postgres for single-node AI agent memory systems",
            workflow_id="deep-report",
            progress_callback=_on_progress,
        )

        assert task.status == TaskStatus.COMPLETED
        assert result.success is True
        assert "FINAL_LEAD_REPORT" in result.summary
        # Phase 1 ran investigator & verifier truly concurrently
        assert max_parallel_seen == 2
        # Phase 2 serial writer received verbatim Phase 1 outputs from both members
        assert "INVESTIGATOR_VERBATIM_EVIDENCE" in recorded_prompts["writer"]
        assert "VERIFIER_VERBATIM_AUDIT" in recorded_prompts["writer"]
        # Lead received all phase deliverables
        assert "SYNTHESIS_DRAFT" in recorded_prompts["lead"]
        assert result.token_usage.total_tokens == 150

        # Hub-and-Spoke agent_messages logged
        msgs = orch.collaboration.get_messages(project_slug="deep-research-team", limit=20)
        assert len(msgs) >= 6  # 3 dispatches + 3 handbacks

        # SQLite expert_team_runs recorded
        runs = orch.expert_teams.list_runs(team_id="deep-research-team", limit=5)
        assert len(runs) == 1
        assert runs[0]["status"] == "completed"
        assert runs[0]["total_tokens"] == 150
        assert any("Phase 1/2" in p for p in progress_steps)
    finally:
        db.close()


@pytest.mark.asyncio
async def test_fast_path_single_agent_routing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        invoked_personas: list[str] = []

        async def _script(messages: list[LLMMessage], model: str, system_prompt: str) -> LLMResponse:
            invoked_personas.append(system_prompt[:80])
            return LLMResponse(
                content="FAST_PATH_COMPLIANCE_ANSWER: NDPC requires explicit consent & DPA.",
                provider="caffeine",
                model=model,
                usage=TokenUsage(prompt_tokens=8, completion_tokens=12, total_tokens=20),
            )

        gateway = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": ScriptedProvider(_script)},
        )
        orch = Orchestrator(settings, secrets, db, gateway=gateway)

        task, result = await orch.run_expert_team_task(
            team_id="product-strategy-team",
            objective="What NDPC and KYC rules apply here?",
            allow_fast_path=True,
        )
        assert task.status == TaskStatus.COMPLETED
        assert result.success is True
        assert result.data["workflow_id"] == "fast-path:regulatory-advisor"
        assert result.data["fast_path_member"] == "regulatory-advisor"
        assert len(invoked_personas) == 1  # Only regulatory-advisor called, no multi-phase overhead
        assert "Amaka Nwosu" in invoked_personas[0]
    finally:
        db.close()


@pytest.mark.asyncio
async def test_partial_parallel_failure_resilience(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        async def _script(messages: list[LLMMessage], model: str, system_prompt: str) -> LLMResponse:
            if system_prompt.startswith("You are Soren Kael"):
                raise RuntimeError("Simulated scanner timeout")
            if system_prompt.startswith("You are Raven Thorne"):
                return LLMResponse(
                    content="THREAT_MODEL_OK: Identified webhook replay boundary.",
                    provider="caffeine",
                    model=model,
                    usage=TokenUsage(prompt_tokens=10, completion_tokens=10, total_tokens=20),
                )
            if system_prompt.startswith("You are Priya Sharma"):
                return LLMResponse(
                    content="COMPLIANCE_OK: Secret redaction verified.",
                    provider="caffeine",
                    model=model,
                    usage=TokenUsage(prompt_tokens=10, completion_tokens=10, total_tokens=20),
                )
            if system_prompt.startswith("You are Alex Mercer"):
                return LLMResponse(
                    content="TRIAGE_COMPLETE: Threat + Compliance passed; code-auditor timed out.",
                    provider="caffeine",
                    model=model,
                    usage=TokenUsage(prompt_tokens=10, completion_tokens=15, total_tokens=25),
                )
            return LLMResponse(content="ok", provider="caffeine", model=model)

        gateway = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": ScriptedProvider(_script)},
        )
        orch = Orchestrator(settings, secrets, db, gateway=gateway)

        task, result = await orch.run_expert_team_task(
            team_id="security-audit-team",
            objective="Full security audit of webhook and secret vault",
            workflow_id="full-security-audit",
        )
        assert task.status == TaskStatus.COMPLETED
        assert result.success is True
        assert "TRIAGE_COMPLETE" in result.summary
        phase_rec = result.data["phases"][0]
        assert "THREAT_MODEL_OK" in phase_rec["outputs"]["threat-modeler"]
        assert "COMPLIANCE_OK" in phase_rec["outputs"]["compliance-reviewer"]
        assert "code-auditor" in phase_rec["errors"]
    finally:
        db.close()


@pytest.mark.asyncio
async def test_manager_tools_and_custom_team_persistence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        async def _script(messages: list[LLMMessage], model: str, system_prompt: str) -> LLMResponse:
            return LLMResponse(
                content="Tool-invoked expert response",
                provider="caffeine",
                model=model,
                usage=TokenUsage(prompt_tokens=5, completion_tokens=5, total_tokens=10),
            )

        gateway = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": ScriptedProvider(_script)},
        )
        orch = Orchestrator(settings, secrets, db, gateway=gateway)
        ctx = ExecutionContext(task_id="t_tools", session_id="s_tools", call_stack=["manager"])

        # Manager has all 5 tools permitted
        for tool_name in (
            "list_expert_teams",
            "inspect_expert_team",
            "recommend_expert_team",
            "run_expert_team",
            "create_expert_team",
        ):
            assert tool_name in orch.manager.permitted_tool_names
            assert tool_name in orch.tool_registry

        listed = json.loads(await orch.tool_registry["list_expert_teams"].handler({}, ctx))
        assert listed["count"] == 5

        inspected = json.loads(
            await orch.tool_registry["inspect_expert_team"].handler({"team_id": "software-company"}, ctx)
        )
        assert inspected["lead_agent_id"] == "software-company-lead"

        rec = json.loads(
            await orch.tool_registry["recommend_expert_team"].handler(
                {"intent": "build mvp app architecture"}, ctx
            )
        )
        assert rec["recommendations"][0]["team_id"] == "software-company"

        custom_pkg = {
            "team_id": "growth-desk",
            "version": "1.0.0",
            "display_name": "Growth Desk",
            "profession": "Growth Desk",
            "description": "Custom growth team for acquisition experiments.",
            "category_id": "05-MarketingGrowth",
            "tags": ["Growth", "Funnels", "Experiments"],
            "quick_prompts": [
                "Design an onboarding funnel experiment.",
                "Audit activation drop-off.",
                "Draft referral loop.",
            ],
            "default_init_prompt": "Design an onboarding funnel experiment.",
            "lead_agent_id": "growth-desk-lead",
            "members": [
                {
                    "member_id": "growth-desk-lead",
                    "name": "Dana Brooks",
                    "profession": "Growth Lead",
                    "role": "lead",
                    "department": "product_strategy",
                    "responsibility": "Synthesize growth experiments.",
                    "system_prompt": "You lead Growth Desk.",
                },
                {
                    "member_id": "funnel-analyst",
                    "name": "Leo Grant",
                    "profession": "Funnel Analyst",
                    "role": "member",
                    "department": "research",
                    "responsibility": "Analyze conversion funnels.",
                    "system_prompt": "You analyze user funnels.",
                },
            ],
            "workflows": [
                {
                    "workflow_id": "funnel-audit",
                    "name": "Funnel Audit",
                    "description": "Analyze and prioritize funnel experiments.",
                    "trigger_keywords": ["funnel", "onboarding"],
                    "phases": [
                        {
                            "phase_id": "p1",
                            "name": "Funnel Analysis",
                            "mode": "serial",
                            "members": ["funnel-analyst"],
                            "instruction_template": "Analyze funnel for: {objective}",
                        }
                    ],
                }
            ],
        }
        created = json.loads(
            await orch.tool_registry["create_expert_team"].handler(
                {"package": custom_pkg, "export_to_disk": True}, ctx
            )
        )
        assert created["success"] is True
        assert created["team_id"] == "growth-desk"
        assert (orch.expert_teams.packages_dir / "growth-desk" / ".codebuddy-plugin" / "plugin.json").exists()

        # Reload from SQLite/disk in a fresh manager instance and confirm persistence
        orch.expert_teams.reload()
        assert orch.expert_teams.get_team("growth-desk") is not None

        run_out = json.loads(
            await orch.tool_registry["run_expert_team"].handler(
                {"team_id": "growth-desk", "objective": "Fix signup funnel drop-off"}, ctx
            )
        )
        assert run_out["success"] is True
        assert "Tool-invoked expert response" in run_out["final_summary"]
    finally:
        db.close()


@pytest.mark.asyncio
async def test_telegram_experts_command_and_owner_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        async def _script(messages: list[LLMMessage], model: str, system_prompt: str) -> LLMResponse:
            return LLMResponse(
                content="TG_EXPERT_RESULT: Verified architectural review.",
                provider="caffeine",
                model=model,
                usage=TokenUsage(prompt_tokens=10, completion_tokens=10, total_tokens=20),
            )

        gateway = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": ScriptedProvider(_script)},
        )
        orch = Orchestrator(settings, secrets, db, gateway=gateway)
        tg = TelegramControlCentre(orch)

        # Unauthorized user blocked
        u_unauth, c_unauth, r_unauth = _make_fake_tg_update(999999, args=["list"])
        await tg.handle_experts(u_unauth, c_unauth)
        assert any("Access Denied" in m for m in r_unauth)

        # Owner /experts list
        u_list, c_list, r_list = _make_fake_tg_update(123456789, args=["list"])
        await tg.handle_experts(u_list, c_list)
        assert any("software-company" in m and "security-audit-team" in m for m in r_list)

        # Owner /experts info
        u_info, c_info, r_info = _make_fake_tg_update(123456789, args=["info", "software-company"])
        await tg.handle_experts(u_info, c_info)
        assert any("software-company-lead" in m and "systems-architect" in m for m in r_info)

        # Owner /experts recommend
        u_rec, c_rec, r_rec = _make_fake_tg_update(
            123456789, args=["recommend", "security", "audit", "of", "API"]
        )
        await tg.handle_experts(u_rec, c_rec)
        assert any("security-audit-team" in m for m in r_rec)

        # Owner /experts run
        u_run, c_run, r_run = _make_fake_tg_update(
            123456789, args=["run", "software-company", "--workflow", "rapid-review", "Audit", "API"]
        )
        await tg.handle_experts(u_run, c_run)
        assert any("TG_EXPERT_RESULT" in m for m in r_run)

        # Owner /experts runs
        u_runs, c_runs, r_runs = _make_fake_tg_update(123456789, args=["runs", "software-company"])
        await tg.handle_experts(u_runs, c_runs)
        assert any("software-company" in m and "completed" in m for m in r_runs)
    finally:
        db.close()
