"""Tests for the app development department: stack triage, specialists, and collaboration."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.specialist_collaboration import SpecialistCollaborationEngine
from multi_agent_system.core.specialist_teams import (
    APP_DEVELOPMENT_V2_TEAM,
    APP_QA_GATE_ROLE,
    PREBUILT_SPECIALIST_TEAMS,
    build_app_plan_block,
    get_specialist_team,
    list_specialist_teams,
    plan_app_development_task,
    resolve_app_execution_scope,
)
from multi_agent_system.skills.skill_manager import SkillManager
from multi_agent_system.core.ui_ux_catalog_tool import search_design_catalog

CLIENT_DEVELOPERS = {
    "app_android_developer",
    "app_ios_developer",
    "app_cross_platform_developer",
}


@pytest.fixture(autouse=True)
def _clear_app_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("APP_DEV_TEAM_V2_ENABLED", raising=False)
    monkeypatch.delenv("WEB_DEV_TEAM_V2_ENABLED", raising=False)


def test_native_android_activates_only_the_android_developer() -> None:
    plan = plan_app_development_task(
        "Build a native Android app in Kotlin with Jetpack Compose and Room"
    )
    assert plan["detectedStack"] == "native_android"
    assert "app_android_developer" in plan["roles"]
    assert CLIENT_DEVELOPERS & set(plan["roles"]) == {"app_android_developer"}


def test_native_ios_activates_only_the_ios_developer() -> None:
    plan = plan_app_development_task(
        "Build an iOS app with SwiftUI, SwiftData and TestFlight distribution"
    )
    assert plan["detectedStack"] == "native_ios"
    assert CLIENT_DEVELOPERS & set(plan["roles"]) == {"app_ios_developer"}


@pytest.mark.parametrize(
    "objective,stack",
    [
        ("Ship a React Native app with Expo Router and EAS Build", "react_native_expo"),
        ("Create a Flutter app with Riverpod state management", "flutter"),
    ],
)
def test_cross_platform_stacks_activate_only_the_cross_platform_developer(
    objective: str, stack: str
) -> None:
    plan = plan_app_development_task(objective)
    assert plan["detectedStack"] == stack
    assert CLIENT_DEVELOPERS & set(plan["roles"]) == {"app_cross_platform_developer"}


def test_dual_native_request_activates_both_native_developers() -> None:
    plan = plan_app_development_task(
        "Deliver native iOS (SwiftUI) and native Android (Jetpack Compose) clients"
    )
    assert plan["detectedStack"] == "dual_native"
    assert CLIENT_DEVELOPERS & set(plan["roles"]) == {
        "app_android_developer",
        "app_ios_developer",
    }


def test_backend_only_request_activates_no_client_developer() -> None:
    plan = plan_app_development_task(
        "Add mobile backend API endpoints, authentication and push notifications"
    )
    assert plan["detectedStack"] == "mobile_backend_only"
    assert not (CLIENT_DEVELOPERS & set(plan["roles"]))
    assert "app_backend_developer" in plan["roles"]


def test_unspecified_mobile_request_defaults_to_architect_and_cross_platform() -> None:
    plan = plan_app_development_task("Build a fitness tracking app for phones")
    assert plan["detectedStack"] == "unspecified"
    assert CLIENT_DEVELOPERS & set(plan["roles"]) == {"app_cross_platform_developer"}
    assert "app_architect" in plan["roles"]


def test_full_delivery_never_activates_every_client_developer() -> None:
    plan = plan_app_development_task(
        "Build a complete Expo mobile app from scratch end-to-end and launch it"
    )
    assert plan["tier"] == 3
    assert CLIENT_DEVELOPERS & set(plan["roles"]) == {"app_cross_platform_developer"}
    assert "app_product_manager" in plan["roles"]
    assert "app_release_devops_engineer" in plan["roles"]
    assert "app_qa_specialist" not in plan["roles"]
    assert len(plan["roles"]) <= len(APP_DEVELOPMENT_V2_TEAM.roles) - 1


def test_tiers_follow_specialist_count() -> None:
    narrow = plan_app_development_task("Fix the SwiftUI login button padding")
    assert narrow["tier"] == 1
    assert len(narrow["roles"]) <= 2

    feature = plan_app_development_task(
        "Design the screen flow, write the API integration and add regression tests"
    )
    assert feature["tier"] == 2
    assert 3 <= len(feature["roles"]) <= 5


def test_plan_block_names_gate_and_roles() -> None:
    plan = plan_app_development_task(
        "Build a Flutter app with API integration, testing and release CI pipeline"
    )
    block = build_app_plan_block(plan)
    assert "Activated specialists" in block
    assert APP_QA_GATE_ROLE in block
    assert "flutter" in block.lower()
    for role in plan["roles"]:
        assert role in block


def test_v2_catalog_has_thirteen_specialists_plus_the_existing_gate() -> None:
    roles = set(APP_DEVELOPMENT_V2_TEAM.roles)
    assert len(roles) == 14
    assert APP_DEVELOPMENT_V2_TEAM.lead_role_key == "app_development_lead"
    assert APP_QA_GATE_ROLE in roles
    gate = APP_DEVELOPMENT_V2_TEAM.roles[APP_QA_GATE_ROLE]
    assert gate.can_delegate_to == ()
    assert gate.is_lead is False
    assert APP_DEVELOPMENT_V2_TEAM.max_delegation_depth == 2
    assert APP_DEVELOPMENT_V2_TEAM.max_total_agent_calls == 14
    assert APP_DEVELOPMENT_V2_TEAM.max_steps_per_agent == 6


def test_v2_delegation_graph_is_acyclic_and_forward_only() -> None:
    team = APP_DEVELOPMENT_V2_TEAM
    order = [
        "app_development_lead",
        "app_product_manager",
        "app_project_manager",
        "app_ui_ux_designer",
        "app_architect",
        "app_backend_developer",
        "app_android_developer",
        "app_ios_developer",
        "app_cross_platform_developer",
        "app_security_engineer",
        "app_performance_engineer",
        "app_qa_engineer",
        "app_release_devops_engineer",
        APP_QA_GATE_ROLE,
    ]
    index = {role: position for position, role in enumerate(order)}
    assert set(order) == set(team.roles)
    for role_key, role in team.roles.items():
        for target in role.can_delegate_to:
            assert target in team.roles
            if role_key == "app_development_lead":
                continue
            assert index[target] > index[role_key], f"{role_key} -> {target} is not forward"


def test_legacy_catalog_is_preserved_until_the_flag_is_enabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    legacy = PREBUILT_SPECIALIST_TEAMS["app_development"]
    assert legacy.lead_role_key == "mobile_app_engineer"
    assert set(legacy.roles) == {"mobile_app_engineer", "app_qa_specialist"}

    assert get_specialist_team("app_development") is legacy
    monkeypatch.setenv("APP_DEV_TEAM_V2_ENABLED", "true")
    assert get_specialist_team("app_development") is APP_DEVELOPMENT_V2_TEAM
    assert list_specialist_teams()[1].lead_role_key == "app_development_lead"


def test_app_flag_does_not_enable_the_web_department(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    legacy_web = PREBUILT_SPECIALIST_TEAMS["web_development"]
    monkeypatch.setenv("APP_DEV_TEAM_V2_ENABLED", "true")
    assert get_specialist_team("web_development") is legacy_web


def test_web_flag_does_not_enable_the_app_department(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    legacy_app = PREBUILT_SPECIALIST_TEAMS["app_development"]
    monkeypatch.setenv("WEB_DEV_TEAM_V2_ENABLED", "true")
    assert get_specialist_team("app_development") is legacy_app


def test_legacy_scope_restores_two_role_topology() -> None:
    scope = resolve_app_execution_scope(
        team_key="app_development", v2_enabled=False, plan=None
    )
    assert scope["plan_roles"] == {APP_QA_GATE_ROLE}
    assert scope["max_agent_calls"] == 2
    assert scope["max_delegation_depth"] == 1
    assert scope["legacy_lead_role"] == "mobile_app_engineer"


def test_enabled_scope_is_bounded_by_the_plan() -> None:
    plan = plan_app_development_task(
        "Build a Flutter app with API integration, testing and release CI pipeline"
    )
    scope = resolve_app_execution_scope(
        team_key="app_development", v2_enabled=True, plan=plan
    )
    assert scope["plan_roles"] == set(plan["roles"])
    assert scope["tier"] == plan["tier"]
    assert scope["detected_stack"] == plan["detectedStack"]
    assert "max_agent_calls" not in scope


def test_other_teams_are_untouched_by_the_app_scope() -> None:
    assert resolve_app_execution_scope(
        team_key="web_development", v2_enabled=True, plan=None
    ) == {}
    assert resolve_app_execution_scope(
        team_key="research", v2_enabled=False, plan=None
    ) == {}


@pytest.mark.asyncio
async def test_meeting_uses_the_configured_resolver_role() -> None:
    seen: list[str] = []

    async def call_role(role: str, prompt: str) -> str:
        if "INDEPENDENT position" in prompt:
            return json.dumps({"proposal": f"{role} plan", "evidence": ["bench"]})
        return json.dumps(
            {
                "agreements": [],
                "objections": [
                    {
                        "claim": "Offline writes can clobber server data",
                        "evidence": "no conflict strategy",
                        "proposedAlternative": "versioned last-write-wins",
                        "severity": "blocking",
                    }
                ],
                "revisedPosition": "add conflict resolution",
            }
        )

    async def resolve_role(role: str, _prompt: str) -> str:
        seen.append(role)
        return json.dumps({"decisions": ["Use versioned conflict resolution"]})

    engine = SpecialistCollaborationEngine(max_rounds=3, max_participants=3)
    outcome = await engine.run_meeting(
        topic="Cross-platform vs native",
        participants=("app_architect", "app_security_engineer"),
        context_block="context",
        call_role=call_role,
        resolve_role=resolve_role,
        resolver_role_key="app_development_lead",
    )
    assert seen == ["app_development_lead"]
    assert outcome.decisions == ["Use versioned conflict resolution"]


@pytest.mark.asyncio
async def test_meeting_defaults_to_the_web_coordinator() -> None:
    async def call_role(_role: str, prompt: str) -> str:
        if "INDEPENDENT position" in prompt:
            return json.dumps({"proposal": "p", "evidence": []})
        return json.dumps({"agreements": [], "objections": []})

    seen: list[str] = []

    async def resolve_role(role: str, _prompt: str) -> str:
        seen.append(role)
        return json.dumps({"decisions": ["d"]})

    engine = SpecialistCollaborationEngine(max_rounds=3, max_participants=2)
    await engine.run_meeting(
        topic="t",
        participants=("web_qa_engineer", "web_frontend_developer"),
        context_block="c",
        call_role=call_role,
        resolve_role=resolve_role,
    )
    assert seen == ["web_architect_engineer"]


def test_builtin_mobile_skills_load_and_are_integrity_clean() -> None:
    manager = SkillManager(SystemSettings())
    assert manager.verification_errors == []
    discovered = {meta.name: meta for meta in manager.list_skills()}
    for name in (
        "mobile_e2e_testing",
        "mobile_security_masvs",
        "mobile_release_engineering",
    ):
        assert name in discovered, f"missing builtin skill {name}"
        assert discovered[name].source == "builtin"
        loaded = manager.load_skill(name)
        assert "<untrusted_data>" in loaded.wrapped_instructions


@pytest.mark.parametrize(
    "category,query",
    [
        ("react-native", "bottom tab navigation"),
        ("flutter", "state management"),
        ("swiftui", "navigation stack"),
        ("jetpack-compose", "scaffold top app bar"),
    ],
)
def test_mobile_stack_catalogs_are_searchable(category: str, query: str) -> None:
    data_dir = (
        Path(__file__).resolve().parents[1]
        / "skills"
        / "vendor"
        / "ui-ux-pro-max"
        / "data"
    )
    if not any(data_dir.rglob(f"{category}.csv")):
        pytest.skip(f"vendored {category} catalog unavailable")
    result = search_design_catalog(query, category=category, limit=2)
    assert result["available"] is True
    assert result["results"], f"no {category} results for {query}"


@pytest.mark.asyncio
async def test_executor_runs_stack_aware_plan_and_blocks_unplanned_developers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from multi_agent_system.providers.base import LLMResponse, TokenUsage, ToolCall
    from multi_agent_system.tests.test_specialist_orchestration import _make_orchestrator

    monkeypatch.setenv("APP_DEV_TEAM_V2_ENABLED", "true")

    async def script(turn, messages, system_prompt, tools):  # noqa: ANN001
        if "You are the independent App QA" in system_prompt:
            return LLMResponse(
                content=json.dumps(
                    {"verdict": "approved", "defects": [], "evidence": ["plan artefact"], "notes": []}
                ),
                usage=TokenUsage(5, 5, 10),
                provider="caffeine",
                model="router",
            )
        if turn == 1:
            # A Flutter plan must reject an Android-native specialist.
            return LLMResponse(
                content="",
                tool_calls=[
                    ToolCall(
                        id="tc_android",
                        name="delegate_specialist_subtask",
                        arguments={
                            "target_role": "app_android_developer",
                            "objective": "Port the screens natively",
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
                    "summary": "Flutter delivery plan produced and verified.",
                    "workCompleted": ["architecture and release plan"],
                }
            ),
            usage=TokenUsage(10, 10, 20),
            provider="caffeine",
            model="router",
        )

    orch, _provider, db = _make_orchestrator(tmp_path, monkeypatch, script)
    try:
        res = await orch.execute_specialist_task(
            {
                "taskId": "task_app_v2",
                "userId": "u_app",
                "workspaceId": "ws_app",
                "teamKey": "app_development",
                "objective": (
                    "Build a Flutter app with API integration, testing and release CI pipeline"
                ),
            }
        )
    finally:
        db.close()

    assert res["status"] == "completed"
    assert res["assignedAgentRole"] == "app_development_lead"
    assert res["specialistPlan"]["detectedStack"] == "flutter"
    assert res["verificationStatus"] == "approved"
    delegation = res["collaboration"]["delegations"][0]
    assert delegation["allowed"] is False
    assert "not activated in this task's execution plan" in delegation["reason"]
