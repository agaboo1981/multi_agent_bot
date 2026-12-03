"""Milestone 2 tests: Python User Twin authenticated internal context client, formatter, and agent injection."""

from __future__ import annotations

import hashlib
import hmac
import json
from pathlib import Path

import httpx
import pytest

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.model_gateway import ModelGateway
from multi_agent_system.core.orchestrator import Orchestrator
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.providers.base import BaseProvider, LLMMessage, LLMResponse, TokenUsage


class _CaptureProvider(BaseProvider):
    name = "caffeine"

    def __init__(self) -> None:
        self.captured_system_prompts: list[str] = []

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
        tools=None,
        max_output_tokens: int = 2048,
        temperature: float = 0.2,
        timeout: float = 60.0,
    ) -> LLMResponse:
        self.captured_system_prompts.append(system_prompt)
        return LLMResponse(
            content="Understood. Proceeding with your preferences.",
            provider=self.name,
            model=model,
            usage=TokenUsage(prompt_tokens=50, completion_tokens=12, total_tokens=62),
        )


def _sample_payload(user_id: str, workspace_id: str, name: str, goal: str, status: str = "completed") -> dict:
    return {
        "user": {
            "id": user_id,
            "clerkUserId": f"clerk_{user_id}",
            "email": f"{name.lower()}@example.com",
            "displayName": name,
        },
        "workspaceId": workspace_id,
        "onboarding": {
            "version": "v1",
            "status": status,
            "completedAt": "2026-12-03T12:00:00Z" if status == "completed" else None,
            "answeredCount": 9 if status == "completed" else 2,
            "skippedCount": 1 if status == "completed" else 0,
            "totalQuestions": 10,
            "answeredQuestionKeys": ["identity_intro", "goals_achieving"] if status != "completed" else [
                "identity_intro",
                "current_time_focus",
                "priorities_now",
                "goals_achieving",
                "challenges_facing",
                "twin_help_areas",
                "explanation_preference",
                "twin_role",
                "communication_style",
            ],
            "missingRequiredKeys": [] if status == "completed" else ["challenges_facing", "twin_role"],
        },
        "domains": {
            "identity": [{"key": "background_summary", "value": f"{name} is a fintech builder", "status": "confirmed", "source": "onboarding"}],
            "goals": [{"key": "core_objectives", "value": goal, "status": "confirmed", "source": "onboarding"}],
            "challenges": [] if status != "completed" else [{"key": "active_challenges", "value": "Time management", "status": "confirmed", "source": "onboarding"}],
            "behaviour": [],
            "communication": [{"key": "communication_style", "value": "Direct and concise", "status": "confirmed", "source": "onboarding"}],
            "interests": [],
            "resources": [],
            "twin_preferences": [{"key": "twin_role", "value": "Technical co-pilot", "status": "confirmed", "source": "onboarding"}],
        },
        "memorySettings": {
            "automaticMemoryEnabled": True,
            "askBeforeSensitive": True,
            "checkInsEnabled": True,
            "checkInFrequencyDays": 7,
        },
    }


def test_hmac_signing_matches_typescript_verifier() -> None:
    from multi_agent_system.core.user_twin_context import sign_internal_request

    secret = "super-secret-internal-key-123456"
    path = "/internal/v1/users/u1/twin-context?workspaceId=w1"
    headers = sign_internal_request(secret=secret, method="GET", path_and_query=path, timestamp=1700000000)

    expected = hmac.new(
        secret.encode("utf-8"),
        f"1700000000.GET.{path}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    assert headers["x-internal-timestamp"] == "1700000000"
    assert headers["x-internal-signature"] == expected


@pytest.mark.asyncio
async def test_user_twin_client_fetches_and_handles_auth_errors() -> None:
    from multi_agent_system.core.user_twin_context import TwinContextError, UserTwinContextClient

    seen_headers: list[dict[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_headers.append(dict(request.headers))
        if "unauthorized" in str(request.url):
            return httpx.Response(401, json={"error": "unauthorized"})
        return httpx.Response(
            200,
            json=_sample_payload("u-1", "w-1", "Tunde", "Ship commercial AI OS"),
        )

    transport = httpx.MockTransport(handler)
    client = UserTwinContextClient(
        base_url="http://127.0.0.1:4000",
        internal_secret="super-secret-internal-key-123456",
        transport=transport,
    )

    ctx = await client.fetch_context(user_id="u-1", workspace_id="w-1")
    assert ctx.user_id == "u-1"
    assert ctx.workspace_id == "w-1"
    assert ctx.display_name == "Tunde"
    assert ctx.onboarding_status == "completed"
    assert ctx.domains["goals"][0]["value"] == "Ship commercial AI OS"
    assert "x-internal-signature" in seen_headers[0]
    assert "x-internal-timestamp" in seen_headers[0]

    with pytest.raises(TwinContextError):
        await client.fetch_context(user_id="unauthorized", workspace_id="w-1")


def test_format_user_twin_context_for_complete_and_incomplete_profiles() -> None:
    from multi_agent_system.core.user_twin_context import UserTwinContext, format_user_twin_context

    complete = UserTwinContext.from_api_payload(
        _sample_payload("u-1", "w-1", "Tunde", "Launch multi-tenant platform", status="completed")
    )
    rendered = format_user_twin_context(complete)
    assert "Tunde" in rendered
    assert "Launch multi-tenant platform" in rendered
    assert "Direct and concise" in rendered
    assert "Do NOT re-ask" in rendered

    incomplete = UserTwinContext.from_api_payload(
        _sample_payload("u-2", "w-2", "Amaka", "Explore AI workflows", status="in_progress")
    )
    rendered_inc = format_user_twin_context(incomplete)
    assert "Amaka" in rendered_inc
    assert "in_progress" in rendered_inc
    assert "challenges_facing" in rendered_inc


@pytest.mark.asyncio
async def test_orchestrator_injects_isolated_user_twin_context_per_user(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123456:TEST_TOKEN")
    monkeypatch.setenv("TELEGRAM_OWNER_ID", "123456789")
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "test_auth_token")

    from multi_agent_system.core.user_twin_context import UserTwinContextClient

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "/u-alpha/" in url and "workspaceId=w-alpha" in url:
            return httpx.Response(200, json=_sample_payload("u-alpha", "w-alpha", "AlphaUser", "Build Alpha Fintech"))
        if "/u-beta/" in url and "workspaceId=w-beta" in url:
            return httpx.Response(200, json=_sample_payload("u-beta", "w-beta", "BetaUser", "Grow Beta Studio"))
        return httpx.Response(403, json={"error": "forbidden"})

    secrets = SecretManager()
    settings = SystemSettings.load_or_create(base_data_dir=tmp_path, secrets=secrets)
    db = DatabaseManager(settings.db_path)
    try:
        provider = _CaptureProvider()
        gateway = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": provider},
        )
        twin_client = UserTwinContextClient(
            base_url="http://127.0.0.1:4000",
            internal_secret="super-secret-internal-key-123456",
            transport=httpx.MockTransport(handler),
        )
        orch = Orchestrator(
            settings=settings,
            secrets=secrets,
            db=db,
            gateway=gateway,
            twin_context_client=twin_client,
        )

        _, res_a = await orch.execute_task(
            instruction="Help me plan my week.",
            session_id="sess_alpha",
            twin_user_id="u-alpha",
            workspace_id="w-alpha",
        )
        _, res_b = await orch.execute_task(
            instruction="Help me plan my week.",
            session_id="sess_beta",
            twin_user_id="u-beta",
            workspace_id="w-beta",
        )

        assert res_a.success is True
        assert res_b.success is True
        assert len(provider.captured_system_prompts) == 2

        prompt_a, prompt_b = provider.captured_system_prompts
        assert "AlphaUser" in prompt_a
        assert "Build Alpha Fintech" in prompt_a
        assert "BetaUser" not in prompt_a

        assert "BetaUser" in prompt_b
        assert "Grow Beta Studio" in prompt_b
        assert "AlphaUser" not in prompt_b
        assert "Build Alpha Fintech" not in prompt_b
    finally:
        db.close()
