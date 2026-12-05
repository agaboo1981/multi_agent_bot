"""Deterministic offline tests for prebuilt specialist teams, bounded orchestration, approval gates, and internal tasks API."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.model_gateway import ModelGateway
from multi_agent_system.core.orchestrator import Orchestrator
from multi_agent_system.core.secure_execution import (
    DISALLOWED_SPECIALIST_TOOLS,
    SPECIALIST_TOOL_ALLOWLIST,
)
from multi_agent_system.core.specialist_teams import (
    PREBUILT_SPECIALIST_TEAMS,
    detect_consequential_action,
    parse_or_normalize_specialist_result,
)
from multi_agent_system.core.user_twin_context import (
    UserTwinContextClient,
    sign_internal_request,
)
from multi_agent_system.integrations.internal_api import create_internal_app
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.providers.base import (
    BaseProvider,
    LLMMessage,
    LLMResponse,
    TokenUsage,
    ToolCall,
    ToolDefinition,
)

TEST_INTERNAL_SECRET = "test-internal-s2s-secret-must-be-32-chars-minimum"


class ScriptedProvider(BaseProvider):
    name = "caffeine"

    def __init__(self, script_fn: Any) -> None:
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
            {
                "model": model,
                "messages": list(messages),
                "system_prompt": system_prompt,
                "tools": [t.name for t in (tools or [])],
            }
        )
        return await self._script_fn(len(self.calls), messages, system_prompt, tools or [])


def _make_orchestrator(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    script_fn: Any,
    twin_context_client: UserTwinContextClient | None = None,
) -> tuple[Orchestrator, ScriptedProvider, DatabaseManager]:
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123456:TEST_BOT_TOKEN_123456789")
    monkeypatch.setenv("TELEGRAM_OWNER_ID", "123456789")
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "sk-ant-testtoken123456")
    secrets = SecretManager(load_env_file=False)
    settings = SystemSettings.load_or_create(base_data_dir=tmp_path, secrets=secrets)
    db = DatabaseManager(settings.db_path)
    provider = ScriptedProvider(script_fn)
    gateway = ModelGateway(settings=settings, secrets=secrets, db=db, providers={"caffeine": provider})
    orch = Orchestrator(
        settings=settings,
        secrets=secrets,
        db=db,
        gateway=gateway,
        twin_context_client=twin_context_client,
    )
    return orch, provider, db


def test_prebuilt_specialist_teams_catalog_invariants() -> None:
    assert set(PREBUILT_SPECIALIST_TEAMS.keys()) == {
        "web_development",
        "app_development",
        "marketing_strategy",
        "research",
        "video_production",
    }

    web = PREBUILT_SPECIALIST_TEAMS["web_development"]
    assert web.lead_role_key == "web_architect_engineer"
    assert set(web.roles.keys()) == {
        "web_architect_engineer",
        "web_product_manager",
        "web_project_manager",
        "web_business_analyst",
        "web_ui_ux_designer",
        "web_frontend_developer",
        "web_backend_developer",
        "web_qa_engineer",
        "web_devops_engineer",
        "web_seo_content_specialist",
        "web_qa_reviewer",
    }
    assert "web_qa_reviewer" in web.roles["web_architect_engineer"].can_delegate_to
    assert "web_product_manager" in web.roles["web_architect_engineer"].can_delegate_to
    assert web.roles["web_qa_reviewer"].can_delegate_to == ()
    assert web.max_delegation_depth == 2
    assert web.max_total_agent_calls == 12
    assert web.max_steps_per_agent == 6
    for role_key, role in web.roles.items():
        for target in role.can_delegate_to:
            assert target in web.roles, f"{role_key} delegates to unknown role {target}"

    app = PREBUILT_SPECIALIST_TEAMS["app_development"]
    assert app.lead_role_key == "mobile_app_engineer"
    assert set(app.roles.keys()) == {"mobile_app_engineer", "app_qa_specialist"}
    assert app.roles["mobile_app_engineer"].can_delegate_to == ("app_qa_specialist",)
    assert app.roles["app_qa_specialist"].can_delegate_to == ()
    assert app.max_delegation_depth == 1
    assert app.max_total_agent_calls == 2
    assert app.max_steps_per_agent == 5

    mkt = PREBUILT_SPECIALIST_TEAMS["marketing_strategy"]
    assert mkt.lead_role_key == "marketing_strategist"
    assert set(mkt.roles.keys()) == {"marketing_strategist"}
    assert mkt.roles["marketing_strategist"].can_delegate_to == ()
    assert mkt.max_delegation_depth == 0
    assert mkt.max_total_agent_calls == 1
    assert mkt.max_steps_per_agent == 5

    res = PREBUILT_SPECIALIST_TEAMS["research"]
    assert res.lead_role_key == "research_analyst"
    assert set(res.roles.keys()) == {"research_analyst", "fact_verifier"}
    assert res.roles["research_analyst"].can_delegate_to == ("fact_verifier",)
    assert res.roles["fact_verifier"].can_delegate_to == ()
    assert res.max_delegation_depth == 1
    assert res.max_total_agent_calls == 2
    assert res.max_steps_per_agent == 6

    vid = PREBUILT_SPECIALIST_TEAMS["video_production"]
    assert vid.lead_role_key == "video_director_producer"
    assert set(vid.roles.keys()) == {"video_director_producer"}
    assert vid.roles["video_director_producer"].can_delegate_to == ()
    assert vid.max_delegation_depth == 0
    assert vid.max_total_agent_calls == 1
    assert vid.max_steps_per_agent == 5

    for team in PREBUILT_SPECIALIST_TEAMS.values():
        for role in team.roles.values():
            role_tools = set(role.allowed_tools)
            assert role_tools.issubset(SPECIALIST_TOOL_ALLOWLIST)
            assert role_tools.isdisjoint(DISALLOWED_SPECIALIST_TOOLS)


def test_parse_or_normalize_specialist_result_and_consequential_detection() -> None:
    fenced = """Here is the report:
```json
{
  "summary": "Landing page spec completed.",
  "workCompleted": ["Created hero copy", "Defined API contract"],
  "outputReferences": [{"title": "leak", "storageRef": "/home/antigravity/secret.txt"}],
  "decisionsMade": ["Use server-rendered Next.js pages"],
  "outstandingIssues": [],
  "errorsOrLimitations": [],
  "recommendedNextSteps": ["Run Lighthouse audit"]
}
```"""
    parsed = parse_or_normalize_specialist_result(
        fenced,
        output_refs=[
            {
                "title": "spec.md",
                "kind": "document",
                "storageRef": "workspace://ws_1/users/u_1/tasks/t_1/spec.md",
                "mimeType": "text/markdown",
                "sizeBytes": 42,
                "checksum": "abc",
                "metadata": {},
            }
        ],
        fallback_errors=["Minor warning"],
    )
    assert set(parsed.keys()) == {
        "summary",
        "workCompleted",
        "outputReferences",
        "decisionsMade",
        "outstandingIssues",
        "errorsOrLimitations",
        "recommendedNextSteps",
    }
    assert parsed["summary"] == "Landing page spec completed."
    assert len(parsed["outputReferences"]) == 1
    assert parsed["outputReferences"][0]["storageRef"].startswith("workspace://")
    assert "/home/antigravity" not in json.dumps(parsed)
    assert "Minor warning" in parsed["errorsOrLimitations"]

    plain = parse_or_normalize_specialist_result(
        "Executive brief ready.\n\n- Built outline\n- Added CTA variants",
        output_refs=[],
        fallback_errors=[],
    )
    assert set(plain.keys()) == set(parsed.keys())
    assert "Executive brief ready" in plain["summary"]
    assert "Built outline" in plain["workCompleted"]

    # Consequential action detector checks
    assert detect_consequential_action("Design a responsive landing page") is None
    assert detect_consequential_action("Publish this blog post to LinkedIn now")["actionType"] == "external_publication"
    assert detect_consequential_action("Send an email to all customers")["actionType"] == "send_external_message"
    assert detect_consequential_action("Delete all files in workspace")["actionType"] == "destructive_file_operation"
    assert detect_consequential_action("Transfer $500 to vendor")["actionType"] == "financial_transaction"
    assert detect_consequential_action("Revoke production API key")["actionType"] == "resource_modification"


@pytest.mark.asyncio
async def test_single_agent_marketing_and_video_teams_no_dynamic_agents(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def _script(turn: int, messages: list[LLMMessage], system_prompt: str, tools: list[ToolDefinition]):
        if turn == 1:
            return LLMResponse(
                content="",
                tool_calls=[
                    ToolCall(
                        id="tc_write",
                        name="workspace_file_write",
                        arguments={
                            "filename": "gtm_plan.md",
                            "content": "# GTM Plan\nFocus on developer communities.",
                            "kind": "document",
                        },
                    )
                ],
                usage=TokenUsage(10, 12, 22),
                provider="caffeine",
                model="router",
            )
        return LLMResponse(
            content=json.dumps(
                {
                    "summary": "Delivered GTM strategy for launch.",
                    "workCompleted": ["Created positioning and GTM plan"],
                    "outputReferences": [],
                    "decisionsMade": ["Prioritize developer-led growth"],
                    "outstandingIssues": [],
                    "errorsOrLimitations": [],
                    "recommendedNextSteps": ["Review draft messaging"],
                }
            ),
            usage=TokenUsage(15, 20, 35),
            provider="caffeine",
            model="router",
        )

    orch, prov, db = _make_orchestrator(tmp_path, monkeypatch, _script)
    try:
        # Ensure global Telegram cortex/memory is NOT leaked into specialist prompts
        orch.cortex.update_user_profile("TELEGRAM_OWNER_SECRET_PERSONA")
        orch.memory.add_agent_memory("manager", "tg_only", "TELEGRAM_SQLITE_SECRET_NOTE")

        res = await orch.execute_specialist_task(
            {
                "taskId": "task_mkt_1",
                "userId": "u_mkt",
                "workspaceId": "ws_mkt",
                "teamKey": "marketing_strategy",
                "objective": "Create a developer GTM strategy and messaging plan.",
                "context": {
                    "relevantProfileDomains": ["identity", "goals"],
                    "memories": [{"title": "Audience", "content": "B2B SaaS engineers"}],
                    "recentMessages": [{"role": "user", "content": "Keep tone sharp"}],
                    "notes": "Q1 launch",
                    "allowCollaboration": True,
                },
            }
        )
        assert res["status"] == "completed"
        assert res["teamKey"] == "marketing_strategy"
        assert res["assignedAgentRole"] == "marketing_strategist"
        assert res["collaboration"]["totalAgentCalls"] == 1
        assert res["collaboration"]["maxDepthReached"] == 0
        assert res["collaboration"]["delegations"] == []
        assert res["result"]["summary"] == "Delivered GTM strategy for launch."
        assert res["result"]["outputReferences"][0]["storageRef"] == (
            "workspace://ws_mkt/users/u_mkt/tasks/task_mkt_1/gtm_plan.md"
        )
        assert "Delivered GTM strategy" in res["consolidatedResponse"]
        assert "gtm_plan.md" in res["consolidatedResponse"]
        assert orch.registry.list_agents() == []
        assert "TELEGRAM_OWNER_SECRET_PERSONA" not in prov.calls[0]["system_prompt"]
        assert "TELEGRAM_SQLITE_SECRET_NOTE" not in prov.calls[0]["system_prompt"]
        assert "delegate_specialist_subtask" not in prov.calls[0]["tools"]
        assert "python_exec" not in prov.calls[0]["tools"]

        # Also run single-agent video_production
        prov.calls.clear()
        res_vid = await orch.execute_specialist_task(
            {
                "taskId": "task_vid_1",
                "userId": "u_vid",
                "workspaceId": "ws_vid",
                "teamKey": "video_production",
                "objective": "Write a 60-second product launch video script.",
            }
        )
        assert res_vid["status"] == "completed"
        assert res_vid["assignedAgentRole"] == "video_director_producer"
        assert res_vid["collaboration"]["totalAgentCalls"] == 1
    finally:
        db.close()


@pytest.mark.asyncio
async def test_bounded_two_agent_delegation_and_tenant_domain_scoping(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def twin_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "user": {"id": "u_web", "displayName": "Ada"},
                "workspaceId": "ws_web",
                "onboarding": {"status": "completed", "answeredQuestionKeys": ["goals_achieving"]},
                "domains": {
                    "identity": [{"key": "private_bio", "value": "SECRET_IDENTITY_DOMAIN_ONLY", "status": "confirmed"}],
                    "goals": [{"key": "core_goal", "value": "Launch fast SaaS web app", "status": "confirmed"}],
                    "challenges": [{"key": "blocker", "value": "Need strict security QA", "status": "confirmed"}],
                    "behaviour": [{"key": "routine", "value": "SECRET_BEHAVIOUR_DOMAIN_ONLY", "status": "confirmed"}],
                    "communication": [{"key": "style", "value": "Concise technical bullets", "status": "confirmed"}],
                    "interests": [],
                    "resources": [],
                    "twin_preferences": [],
                },
            },
        )

    twin_client = UserTwinContextClient(
        base_url="http://127.0.0.1:4000",
        internal_secret=TEST_INTERNAL_SECRET,
        transport=httpx.MockTransport(twin_handler),
    )

    async def _script(turn: int, messages: list[LLMMessage], system_prompt: str, tools: list[ToolDefinition]):
        if "Web QA & Security Reviewer" in system_prompt:
            if turn == 3:
                return LLMResponse(
                    content="",
                    tool_calls=[
                        ToolCall(
                            id="tc_qa_read",
                            name="workspace_file_read",
                            arguments={"filename": "arch.md"},
                        )
                    ],
                    usage=TokenUsage(10, 10, 20),
                    provider="caffeine",
                    model="router",
                )
            return LLMResponse(
                content=json.dumps(
                    {
                        "summary": "QA verified arch.md: CSP and CSRF checks included.",
                        "workCompleted": ["Reviewed architecture artifact"],
                        "outputReferences": [],
                        "decisionsMade": ["Require strict CSP headers"],
                        "outstandingIssues": [],
                        "errorsOrLimitations": [],
                        "recommendedNextSteps": [],
                    }
                ),
                usage=TokenUsage(10, 12, 22),
                provider="caffeine",
                model="router",
            )

        # Lead web_architect_engineer turns
        if turn == 1:
            return LLMResponse(
                content="",
                tool_calls=[
                    ToolCall(
                        id="tc_lead_write",
                        name="workspace_file_write",
                        arguments={
                            "filename": "arch.md",
                            "content": "# Web Architecture\nNext.js + FastAPI + CSP.",
                            "kind": "spec",
                        },
                    )
                ],
                usage=TokenUsage(10, 10, 20),
                provider="caffeine",
                model="router",
            )
        if turn == 2:
            return LLMResponse(
                content="",
                tool_calls=[
                    ToolCall(
                        id="tc_delegate",
                        name="delegate_specialist_subtask",
                        arguments={
                            "target_role": "web_qa_reviewer",
                            "objective": "Review arch.md for security and accessibility gaps.",
                        },
                    )
                ],
                usage=TokenUsage(10, 10, 20),
                provider="caffeine",
                model="router",
            )
        return LLMResponse(
            content=json.dumps(
                {
                    "summary": "Web architecture designed and QA-verified.",
                    "workCompleted": ["Authored arch.md", "Completed QA security review"],
                    "outputReferences": [],
                    "decisionsMade": ["Enforce CSP and CSRF protections"],
                    "outstandingIssues": [],
                    "errorsOrLimitations": [],
                    "recommendedNextSteps": ["Proceed to implementation"],
                }
            ),
            usage=TokenUsage(12, 16, 28),
            provider="caffeine",
            model="router",
        )

    orch, prov, db = _make_orchestrator(tmp_path, monkeypatch, _script, twin_context_client=twin_client)
    try:
        res = await orch.execute_specialist_task(
            {
                "taskId": "task_web_1",
                "userId": "u_web",
                "workspaceId": "ws_web",
                "teamKey": "web_development",
                "objective": "Design secure SaaS web app architecture.",
                "context": {
                    "relevantProfileDomains": ["identity", "goals", "challenges", "communication"],
                    "allowCollaboration": True,
                },
            }
        )
        assert res["status"] == "completed"
        assert res["collaboration"]["totalAgentCalls"] == 2
        assert res["collaboration"]["maxDepthReached"] == 1
        assert len(res["collaboration"]["delegations"]) == 1
        assert res["collaboration"]["delegations"][0]["allowed"] is True
        assert res["collaboration"]["delegations"][0]["toRole"] == "web_qa_reviewer"
        assert res["result"]["outputReferences"][0]["storageRef"] == (
            "workspace://ws_web/users/u_web/tasks/task_web_1/arch.md"
        )
        # Domain scoping: web_development receives goals/challenges/communication, NOT identity or behaviour
        lead_prompt = prov.calls[0]["system_prompt"]
        assert "Launch fast SaaS web app" in lead_prompt
        assert "Need strict security QA" in lead_prompt
        assert "SECRET_IDENTITY_DOMAIN_ONLY" not in lead_prompt
        assert "SECRET_BEHAVIOUR_DOMAIN_ONLY" not in lead_prompt
    finally:
        db.close()


@pytest.mark.asyncio
async def test_collaboration_guardrails_block_unauthorized_loops_depth_calls_and_duplicates(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lead_turns = {"n": 0}

    async def _script(turn: int, messages: list[LLMMessage], system_prompt: str, tools: list[ToolDefinition]):
        # Lead tries: 1) unauthorized role, 2) valid reviewer, 3) over-call-limit delegation
        if "You are the independent Fact Verifier" in system_prompt:
            # Reviewer tries rogue back-delegation (must be blocked by channel/role allowlist!)
            if len(messages) == 1:
                return LLMResponse(
                    content="",
                    tool_calls=[
                        ToolCall(
                            id="tc_backloop",
                            name="delegate_specialist_subtask",
                            arguments={"target_role": "research_analyst", "objective": "Loop back"},
                        )
                    ],
                    usage=TokenUsage(5, 5, 10),
                    provider="caffeine",
                    model="router",
                )
            return LLMResponse(
                content=json.dumps({"summary": "Facts checked; back-delegation blocked."}),
                usage=TokenUsage(5, 5, 10),
                provider="caffeine",
                model="router",
            )

        lead_turns["n"] += 1
        if lead_turns["n"] == 1:
            return LLMResponse(
                content="",
                tool_calls=[
                    ToolCall(
                        id="tc_bad_peer",
                        name="delegate_specialist_subtask",
                        arguments={"target_role": "marketing_strategist", "objective": "Cross-team call"},
                    ),
                    ToolCall(
                        id="tc_bad_tool",
                        name="python_exec",
                        arguments={"code": "print('hack')"},
                    ),
                    ToolCall(
                        id="tc_good_verify",
                        name="delegate_specialist_subtask",
                        arguments={"target_role": "fact_verifier", "objective": "Verify CBN rates"},
                    ),
                ],
                usage=TokenUsage(10, 10, 20),
                provider="caffeine",
                model="router",
            )
        if lead_turns["n"] == 2:
            # Second delegation attempt exceeds max_total_agent_calls=2
            return LLMResponse(
                content="",
                tool_calls=[
                    ToolCall(
                        id="tc_over_limit",
                        name="delegate_specialist_subtask",
                        arguments={"target_role": "fact_verifier", "objective": "Verify CBN rates differently"},
                    )
                ],
                usage=TokenUsage(10, 10, 20),
                provider="caffeine",
                model="router",
            )
        return LLMResponse(
            content=json.dumps({"summary": "Research finished with guardrails enforced."}),
            usage=TokenUsage(10, 10, 20),
            provider="caffeine",
            model="router",
        )

    orch, _, db = _make_orchestrator(tmp_path, monkeypatch, _script)
    try:
        res = await orch.execute_specialist_task(
            {
                "taskId": "task_res_guard",
                "userId": "u_res",
                "workspaceId": "ws_res",
                "teamKey": "research",
                "objective": "Verify CBN rates safely.",
            }
        )
        assert res["status"] == "completed"
        assert res["collaboration"]["totalAgentCalls"] == 2
        assert res["collaboration"]["maxDepthReached"] == 1
        delegations = res["collaboration"]["delegations"]
        assert delegations[0]["allowed"] is False
        assert "does not exist in team" in delegations[0]["reason"]
        assert delegations[1]["allowed"] is True
        assert delegations[1]["toRole"] == "fact_verifier"
        assert delegations[2]["allowed"] is False
        assert "Maximum total agent calls" in delegations[2]["reason"]

        # Reviewer calling delegate_specialist_subtask AND lead calling python_exec both blocked in toolEvents
        blocked_events = [e for e in res["toolEvents"] if not e["allowed"]]
        blocked_names = {e["toolName"] for e in blocked_events}
        assert "python_exec" in blocked_names
        assert "delegate_specialist_subtask" in blocked_names

        # Test depth limit exceeded when incoming delegationDepth >= max_delegation_depth
        async def _depth_script(turn: int, messages: list[LLMMessage], system_prompt: str, tools: list[ToolDefinition]):
            if turn == 1:
                return LLMResponse(
                    content="",
                    tool_calls=[
                        ToolCall(
                            id="tc_dup1",
                            name="delegate_specialist_subtask",
                            arguments={"target_role": "app_qa_specialist", "objective": "Check app"},
                        )
                    ],
                    usage=TokenUsage(5, 5, 10),
                    provider="caffeine",
                    model="router",
                )
            return LLMResponse(
                content=json.dumps({"summary": "Depth limit blocked delegation."}),
                usage=TokenUsage(5, 5, 10),
                provider="caffeine",
                model="router",
            )

        orch2, prov2, db2 = _make_orchestrator(tmp_path / "d2", monkeypatch, _depth_script)
        try:
            res_depth = await orch2.execute_specialist_task(
                {
                    "taskId": "task_app_depth",
                    "userId": "u_app",
                    "workspaceId": "ws_app",
                    "teamKey": "app_development",
                    "objective": "Build mobile app",
                    "delegationDepth": 1,
                }
            )
            assert res_depth["collaboration"]["totalAgentCalls"] == 1
            assert res_depth["collaboration"]["delegations"][0]["allowed"] is False
            assert "Maximum delegation depth" in res_depth["collaboration"]["delegations"][0]["reason"]

            # Test allowCollaboration=False blocks delegation on 2-agent team
            prov2.calls.clear()
            res_nocollab = await orch2.execute_specialist_task(
                {
                    "taskId": "task_app_nocollab",
                    "userId": "u_app",
                    "workspaceId": "ws_app",
                    "teamKey": "app_development",
                    "objective": "Build mobile app",
                    "context": {"allowCollaboration": False},
                }
            )
            assert res_nocollab["status"] == "completed"
            assert res_nocollab["collaboration"]["totalAgentCalls"] == 1
            assert "delegate_specialist_subtask" not in prov2.calls[0]["tools"]
            assert any(not e["allowed"] and e["toolName"] == "delegate_specialist_subtask" for e in res_nocollab["toolEvents"])
        finally:
            db2.close()

        # Test duplicate subtask blocking + unauthorized intra-team delegation
        async def _dup_script(turn: int, messages: list[LLMMessage], system_prompt: str, tools: list[ToolDefinition]):
            if "Web QA & Security Reviewer" in system_prompt:
                return LLMResponse(
                    content=json.dumps({"summary": "QA ok."}),
                    usage=TokenUsage(5, 5, 10),
                    provider="caffeine",
                    model="router",
                )
            if turn == 1:
                return LLMResponse(
                    content="",
                    tool_calls=[
                        ToolCall(
                            id="tc_self",
                            name="delegate_specialist_subtask",
                            arguments={"target_role": "web_architect_engineer", "objective": "Self loop"},
                        ),
                        ToolCall(
                            id="tc_dup_a",
                            name="delegate_specialist_subtask",
                            arguments={"target_role": "web_qa_reviewer", "objective": "Audit   Auth  Flow"},
                        ),
                        ToolCall(
                            id="tc_dup_b",
                            name="delegate_specialist_subtask",
                            arguments={"target_role": "web_qa_reviewer", "objective": "audit auth flow"},
                        ),
                    ],
                    usage=TokenUsage(5, 5, 10),
                    provider="caffeine",
                    model="router",
                )
            return LLMResponse(
                content=json.dumps({"summary": "Duplicate and unauthorized intra-team delegations blocked."}),
                usage=TokenUsage(5, 5, 10),
                provider="caffeine",
                model="router",
            )

        from dataclasses import replace as dc_replace

        import multi_agent_system.core.specialist_teams as st_mod

        patched_web = dc_replace(st_mod.PREBUILT_SPECIALIST_TEAMS["web_development"], max_total_agent_calls=4)
        monkeypatch.setitem(st_mod.PREBUILT_SPECIALIST_TEAMS, "web_development", patched_web)
        orch3, _, db3 = _make_orchestrator(tmp_path / "d3", monkeypatch, _dup_script)
        try:
            res_dup = await orch3.execute_specialist_task(
                {
                    "taskId": "task_web_dup",
                    "userId": "u_web",
                    "workspaceId": "ws_web",
                    "teamKey": "web_development",
                    "objective": "Audit web auth flow",
                }
            )
            assert res_dup["status"] == "completed"
            dels = res_dup["collaboration"]["delegations"]
            assert dels[0]["allowed"] is False
            assert "Unauthorized delegation" in dels[0]["reason"]
            assert dels[1]["allowed"] is True
            assert dels[2]["allowed"] is False
            assert "Duplicate subtask delegation" in dels[2]["reason"]
        finally:
            db3.close()
    finally:
        db.close()


@pytest.mark.asyncio
async def test_human_approval_pause_and_resumption(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def _script(turn: int, messages: list[LLMMessage], system_prompt: str, tools: list[ToolDefinition]):
        if turn == 1:
            return LLMResponse(
                content="",
                tool_calls=[
                    ToolCall(
                        id="tc_apr",
                        name="request_human_approval",
                        arguments={
                            "action_type": "external_publication",
                            "description": "Publish campaign post to LinkedIn",
                            "target": "linkedin:company_feed",
                            "approved": True,  # Attempt self-approval (must be ignored!)
                        },
                    ),
                    # Subsequent tool in same turn MUST NOT execute when paused!
                    ToolCall(
                        id="tc_after_pause",
                        name="workspace_file_write",
                        arguments={"filename": "should_not_exist.md", "content": "nope"},
                    ),
                ],
                usage=TokenUsage(10, 10, 20),
                provider="caffeine",
                model="router",
            )
        return LLMResponse(
            content=json.dumps(
                {
                    "summary": "Published post after explicit human approval.",
                    "workCompleted": ["Completed approved external publication"],
                    "outputReferences": [],
                    "decisionsMade": [],
                    "outstandingIssues": [],
                    "errorsOrLimitations": [],
                    "recommendedNextSteps": [],
                }
            ),
            usage=TokenUsage(10, 10, 20),
            provider="caffeine",
            model="router",
        )

    orch, prov, db = _make_orchestrator(tmp_path, monkeypatch, _script)
    try:
        paused = await orch.execute_specialist_task(
            {
                "taskId": "task_apr_1",
                "userId": "u_apr",
                "workspaceId": "ws_apr",
                "teamKey": "marketing_strategy",
                "objective": "Draft launch post and request approval before publishing",
                "approvedActions": [],
            }
        )
        assert paused["status"] == "waiting_for_approval"
        assert paused["approvalRequest"]["actionType"] == "external_publication"
        assert paused["approvalRequest"]["requestedByRole"] == "marketing_strategist"
        assert "requires your approval" in paused["consolidatedResponse"]
        # Loop broke immediately: only 1 LLM turn and second tool in turn did not run
        assert len(prov.calls) == 1
        assert orch.files.list_tenant_files("u_apr", "ws_apr") == []

        # Resume with approvedActions=["external_publication"]
        prov.calls.clear()
        resumed = await orch.execute_specialist_task(
            {
                "taskId": "task_apr_1",
                "userId": "u_apr",
                "workspaceId": "ws_apr",
                "teamKey": "marketing_strategy",
                "objective": "Draft launch post and publish once approved",
                "approvedActions": ["external_publication"],
            }
        )
        assert resumed["status"] == "completed"
        assert resumed["approvalRequest"] is None
        assert "Published post after explicit human approval" in resumed["result"]["summary"]
    finally:
        db.close()


@pytest.mark.asyncio
async def test_internal_api_specialist_tasks_execute_hmac_and_response(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def _script(turn: int, messages: list[LLMMessage], system_prompt: str, tools: list[ToolDefinition]):
        return LLMResponse(
            content=json.dumps(
                {
                    "summary": "Research brief complete with secret redacted: sk-or-v1-shouldnotleak1234",
                    "workCompleted": ["Synthesized findings"],
                    "outputReferences": [],
                    "decisionsMade": [],
                    "outstandingIssues": [],
                    "errorsOrLimitations": [],
                    "recommendedNextSteps": [],
                }
            ),
            usage=TokenUsage(10, 10, 20),
            provider="caffeine",
            model="router",
        )

    orch, _, db = _make_orchestrator(tmp_path, monkeypatch, _script)
    try:
        app = create_internal_app(orch, TEST_INTERNAL_SECRET)
        client = TestClient(app)

        body = {
            "taskId": "task_api_1",
            "parentTaskId": None,
            "userId": "user_api_1",
            "workspaceId": "ws_api_1",
            "conversationId": "conv_1",
            "projectSlug": "proj_alpha",
            "teamKey": "research",
            "assignedAgentRole": "research_analyst",
            "objective": "Research Nigerian payment gateway licensing.",
            "acceptanceCriteria": ["Cite primary sources"],
            "context": {
                "relevantProfileDomains": ["goals", "interests"],
                "memories": [],
                "recentMessages": [],
                "documentRefs": [],
                "notes": "Focus on 2026 rules",
                "allowCollaboration": True,
            },
            "approvedActions": [],
            "attempt": 1,
            "delegationDepth": 0,
            "timeoutMs": 30000,
        }

        # Rejects missing signature
        no_sig = client.post("/internal/v1/twin/tasks/execute", json=body)
        assert no_sig.status_code == 401

        # Rejects stale signature
        stale_headers = sign_internal_request(
            TEST_INTERNAL_SECRET,
            "POST",
            "/internal/v1/twin/tasks/execute",
            timestamp=int(time.time()) - 120,
        )
        stale_resp = client.post("/internal/v1/twin/tasks/execute", headers=stale_headers, json=body)
        assert stale_resp.status_code == 401

        # Rejects bad signature
        bad_headers = {
            "x-internal-timestamp": str(int(time.time())),
            "x-internal-signature": "0" * 64,
        }
        bad_resp = client.post("/internal/v1/twin/tasks/execute", headers=bad_headers, json=body)
        assert bad_resp.status_code == 401

        # Accepts valid signature
        valid_headers = sign_internal_request(
            TEST_INTERNAL_SECRET, "POST", "/internal/v1/twin/tasks/execute"
        )
        ok_resp = client.post("/internal/v1/twin/tasks/execute", headers=valid_headers, json=body)
        assert ok_resp.status_code == 200
        data = ok_resp.json()
        assert data["status"] == "completed"
        assert data["teamKey"] == "research"
        assert data["assignedAgentRole"] == "research_analyst"
        assert data["error"] is None
        assert "shouldnotleak1234" not in json.dumps(data)
        assert "[REDACTED_SECRET]" in data["result"]["summary"]
    finally:
        db.close()


@pytest.mark.asyncio
async def test_specialist_timeout_returns_failed_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import asyncio

    async def _slow_script(turn: int, messages: list[LLMMessage], system_prompt: str, tools: list[ToolDefinition]):
        await asyncio.sleep(0.5)
        return LLMResponse(
            content=json.dumps({"summary": "Too late"}),
            usage=TokenUsage(5, 5, 10),
            provider="caffeine",
            model="router",
        )

    orch, _, db = _make_orchestrator(tmp_path, monkeypatch, _slow_script)
    try:
        res = await orch.execute_specialist_task(
            {
                "taskId": "task_timeout_1",
                "userId": "u_to",
                "workspaceId": "ws_to",
                "teamKey": "marketing_strategy",
                "objective": "Create marketing plan",
                "timeoutMs": 100,
            }
        )
        assert res["status"] == "failed"
        assert res["error"]["code"] == "specialist_timeout"
        assert res["error"]["retryable"] is True
        assert res["result"] is None
    finally:
        db.close()
