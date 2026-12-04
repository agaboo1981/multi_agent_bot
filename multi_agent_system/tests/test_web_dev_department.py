"""Tests for the upgraded web department: triage, vendored skills, and structured collaboration."""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.checkpoint_client import TaskPersistenceClient
from multi_agent_system.core.specialist_collaboration import (
    SpecialistCollaborationEngine,
    select_participants,
)
from multi_agent_system.core.specialist_teams import (
    PREBUILT_SPECIALIST_TEAMS,
    build_web_plan_block,
    plan_web_development_task,
    resolve_web_execution_scope,
)
from multi_agent_system.core.ui_ux_catalog_tool import search_design_catalog
from multi_agent_system.skills.skill_manager import SkillManager


def test_triage_selects_minimal_specialists_for_narrow_task() -> None:
    plan = plan_web_development_task("Fix the SEO metadata and canonical tags on the pricing page")
    assert plan["tier"] == 1
    assert "web_seo_content_specialist" in plan["roles"]
    assert len(plan["roles"]) <= 3


def test_triage_escalates_full_delivery_to_tier_three() -> None:
    plan = plan_web_development_task(
        "Build a new end-to-end full stack web platform from scratch with payments"
    )
    assert plan["tier"] == 3
    assert set(plan["roles"]) == set(
        role for role in PREBUILT_SPECIALIST_TEAMS["web_development"].roles
        if role != "web_qa_reviewer" and role != "web_architect_engineer"
    )


def test_plan_block_lists_activated_roles_and_gate() -> None:
    plan = plan_web_development_task("Add an API endpoint and a React component")
    block = build_web_plan_block(plan)
    assert "Activated specialists" in block
    assert "web_qa_reviewer" in block
    for role in plan["roles"]:
        assert role in block


def test_flag_off_restores_legacy_two_role_scope() -> None:
    """With the department disabled the coordinator may only reach the QA reviewer."""
    scope = resolve_web_execution_scope(
        team_key="web_development", v2_enabled=False, plan=None
    )
    assert scope["plan_roles"] == {"web_qa_reviewer"}
    assert scope["max_agent_calls"] == 2
    assert scope["max_delegation_depth"] == 1


def test_flag_on_scopes_delegation_to_the_activated_plan() -> None:
    plan = plan_web_development_task("Add an API endpoint and a React component")
    scope = resolve_web_execution_scope(
        team_key="web_development", v2_enabled=True, plan=plan
    )
    assert scope["plan_roles"] == set(plan["roles"])
    assert scope["tier"] == plan["tier"]
    assert "max_agent_calls" not in scope


def test_non_web_teams_are_untouched_by_the_flag() -> None:
    assert resolve_web_execution_scope(
        team_key="research", v2_enabled=False, plan=None
    ) == {}
    assert resolve_web_execution_scope(
        team_key="app_development", v2_enabled=True, plan=None
    ) == {}


def test_select_participants_bounds_meeting_size() -> None:
    participants = select_participants(
        ["a", "b", "c", "d", "e", "f", "g"],
        required=("g",),
        limit=4,
    )
    assert participants[0] == "g"
    assert len(participants) == 4


@pytest.mark.asyncio
async def test_meeting_surfaces_blocking_objection_and_escalates() -> None:
    responses = {
        "round1": json.dumps(
            {"proposal": "Ship it", "evidence": ["benchmark"], "risks": [], "dependencies": []}
        ),
        "round2": json.dumps(
            {
                "agreements": [],
                "objections": [
                    {
                        "claim": "No migration plan for existing rows",
                        "evidence": "schema change is destructive",
                        "proposedAlternative": "two-phase migration",
                        "severity": "blocking",
                    }
                ],
                "revisedPosition": "Needs migration plan",
            }
        ),
        "round3": json.dumps(
            {
                "decisions": ["Adopt two-phase migration"],
                "actionItems": [
                    {
                        "ownerRole": "web_backend_developer",
                        "deliverable": "Add backfill migration",
                        "acceptanceCheck": "migration runs on staging",
                    }
                ],
                "escalate": False,
            }
        ),
    }
    calls = {"n": 0}

    async def call_role(role: str, instruction: str) -> str:
        del role
        calls["n"] += 1
        if "Peer positions" in instruction:
            return responses["round2"]
        return responses["round1"]

    async def resolve_role(role: str, instruction: str) -> str:
        del role, instruction
        return responses["round3"]

    engine = SpecialistCollaborationEngine(max_rounds=3)
    outcome = await engine.run_meeting(
        topic="Schema change",
        participants=("web_backend_developer", "web_qa_engineer"),
        context_block="Objective: migrate schema",
        call_role=call_role,
        resolve_role=resolve_role,
    )

    assert outcome.rounds_used == 3
    assert outcome.objections and outcome.objections[0]["severity"] == "blocking"
    assert outcome.decisions == ["Adopt two-phase migration"]
    assert outcome.action_items[0]["ownerRole"] == "web_backend_developer"
    assert outcome.escalation_required is False
    assert calls["n"] == 4


def test_vendored_skills_are_hash_verified_and_role_scoped(tmp_path: Path) -> None:
    settings = SystemSettings(base_data_dir=tmp_path)
    manager = SkillManager(settings)

    available = {meta.name for meta in manager.list_skills()}
    assert "brainstorming" in available
    assert "verification-before-completion" in available
    assert "playwright-cli" in available

    metadata = {meta.name: meta for meta in manager.list_skills()}
    brainstorming = metadata["brainstorming"]
    assert brainstorming.source == "vendor"
    assert brainstorming.sha256_verified is True
    assert brainstorming.license == "MIT"

    qa_skills = {meta.name for meta in manager.list_skills(agent_name="web_qa_engineer")}
    assert "playwright-cli" in qa_skills
    assert "brainstorming" not in qa_skills

    loaded = manager.load_skill("verification-before-completion")
    assert "<untrusted_data" in loaded.wrapped_instructions


def test_skill_reference_path_traversal_is_blocked(tmp_path: Path) -> None:
    manager = SkillManager(SystemSettings(base_data_dir=tmp_path))
    with pytest.raises(ValueError):
        manager.load_skill_reference("playwright-cli", "../../SKILL.md")


def test_design_catalog_search_returns_vendored_entries() -> None:
    result = search_design_catalog("fintech dashboard dark", limit=3)
    assert result["available"] is True
    assert result["results"]
    assert all("category" in entry and "entry" in entry for entry in result["results"])


@pytest.mark.asyncio
async def test_checkpoint_client_signs_requests_and_redacts_state() -> None:
    captured: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["path"] = request.url.path
        captured["headers"] = dict(request.headers)
        captured["body"] = json.loads(request.content.decode("utf-8"))
        return httpx.Response(201, json={"checkpointId": "cp_1"})

    client = TaskPersistenceClient(
        "http://control-plane.local",
        "internal-secret-value-at-least-32-chars",
        transport=httpx.MockTransport(handler),
    )
    result = await client.save_checkpoint(
        task_id="task-1",
        user_id="user-1",
        workspace_id="ws-1",
        attempt=1,
        phase="TRIAGE",
        step_index=0,
        state={"note": "OPENROUTER_API_KEY=sk-abcdefghijklmnopqrstuvwxyz012345"},
    )

    assert result["checkpointId"] == "cp_1"
    assert captured["path"] == "/internal/v1/tasks/task-1/checkpoints"
    headers = captured["headers"]
    assert isinstance(headers, dict)
    assert headers["x-internal-signature"]
    body = captured["body"]
    assert isinstance(body, dict)
    assert "sk-abcdefghijklmnopqrstuvwxyz012345" not in json.dumps(body)
    assert body["state"]["note"] == "OPENROUTER_API_KEY=[REDACTED_SECRET]"
