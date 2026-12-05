"""Tests for the first-class xAI (Grok) provider and its wiring."""

from __future__ import annotations

import inspect
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from multi_agent_system.config.secrets import SECRET_ENV_KEYS, SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.model_gateway import ModelGateway
from multi_agent_system.core.model_router import ModelRouter
from multi_agent_system.core.permissions import PermissionManager, SensitivityLevel
from multi_agent_system.core.secure_execution import redact_sensitive_text
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.providers.base import (
    BaseProvider,
    LLMMessage,
    LLMResponse,
    ProviderError,
    TokenUsage,
    ToolCall,
    ToolDefinition,
)
from multi_agent_system.providers.xai import XAIProvider

FAKE_XAI_KEY = "xai-testsecretvalue1234567890"


class _APIError(Exception):
    def __init__(self, message: str, status_code: int) -> None:
        super().__init__(message)
        self.status_code = status_code


class _FakeClient:
    def __init__(
        self,
        *,
        response: Any = None,
        error: Exception | None = None,
        model_ids: list[str] | None = None,
        chunks: list[Any] | None = None,
    ) -> None:
        self._response = response
        self._error = error
        self._model_ids = model_ids or []
        self._chunks = chunks
        self.create_calls: list[dict[str, Any]] = []
        self.closed = False
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))
        self.models = SimpleNamespace(list=self._list)

    async def _create(self, **kwargs: Any) -> Any:
        self.create_calls.append(kwargs)
        if self._error is not None:
            raise self._error
        if self._chunks is not None:
            async def _iter() -> Any:
                for chunk in self._chunks:
                    yield chunk

            return _iter()
        return self._response

    async def _list(self) -> Any:
        return SimpleNamespace(data=[SimpleNamespace(id=i) for i in self._model_ids])

    async def close(self) -> None:
        self.closed = True


class ScriptedProvider(BaseProvider):
    def __init__(
        self,
        name: str,
        configured: bool = True,
        fail_with: Exception | None = None,
    ) -> None:
        self.name = name
        self._configured = configured
        self._fail_with = fail_with
        self.calls: list[dict[str, Any]] = []

    def is_configured(self) -> bool:
        return self._configured

    async def validate_connection(self) -> tuple[bool, str]:
        return True, "ok"

    async def list_models(self) -> list[str]:
        return [f"{self.name}-test"]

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
        self.calls.append({"model": model, "messages": messages, "timeout": timeout})
        if self._fail_with is not None:
            raise self._fail_with
        return LLMResponse(
            content=f"[{self.name}:{model}]",
            provider=self.name,
            model=model,
            usage=TokenUsage(prompt_tokens=1, completion_tokens=2, total_tokens=3),
        )


def _bind_client(monkeypatch: pytest.MonkeyPatch, provider: XAIProvider, client: _FakeClient) -> _FakeClient:
    monkeypatch.setattr(provider, "_build_client", lambda timeout=60.0: client)
    return client


def _tool_response() -> Any:
    message = SimpleNamespace(
        content="hello",
        tool_calls=[
            SimpleNamespace(
                id="call_1",
                function=SimpleNamespace(name="lookup", arguments='{"q": "x"}'),
            ),
            SimpleNamespace(
                id="call_2",
                function=SimpleNamespace(name="broken", arguments="not-json"),
            ),
        ],
    )
    choice = SimpleNamespace(message=message, finish_reason="tool_calls")
    usage = SimpleNamespace(prompt_tokens=11, completion_tokens=7, total_tokens=18)
    return SimpleNamespace(choices=[choice], usage=usage, model="grok-4.7")


def _make_settings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[SystemSettings, SecretManager, DatabaseManager]:
    for key in ("XAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_AUTH_TOKEN"):
        monkeypatch.delenv(key, raising=False)
    secrets = SecretManager(load_env_file=False)
    settings = SystemSettings.load_or_create(base_data_dir=tmp_path, secrets=secrets)
    db = DatabaseManager(settings.db_path)
    return settings, secrets, db


def test_xai_is_configured_only_with_key() -> None:
    assert XAIProvider(api_key=None).is_configured() is False
    assert XAIProvider(api_key="").is_configured() is False
    assert XAIProvider(api_key=FAKE_XAI_KEY).is_configured() is True


def test_xai_defaults_and_trailing_slash() -> None:
    provider = XAIProvider(api_key=FAKE_XAI_KEY)
    assert provider._base_url == "https://api.x.ai/v1"
    assert provider._default_model == "grok-4.7"
    assert XAIProvider(api_key=FAKE_XAI_KEY, base_url="https://api.x.ai/v1/")._base_url == "https://api.x.ai/v1"


def test_xai_build_client_requires_key() -> None:
    provider = XAIProvider(api_key=None)
    with pytest.raises(ProviderError) as excinfo:
        provider._build_client()
    assert excinfo.value.provider == "xai"
    assert "XAI_API_KEY" in str(excinfo.value)


@pytest.mark.asyncio
async def test_xai_validate_connection_when_unconfigured() -> None:
    provider = XAIProvider(api_key=None)
    assert await provider.validate_connection() == (False, "XAI_API_KEY not configured.")


@pytest.mark.asyncio
async def test_xai_validate_connection_when_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    provider = XAIProvider(api_key=FAKE_XAI_KEY)
    _bind_client(monkeypatch, provider, _FakeClient(model_ids=["grok-4.7"]))
    ok, message = await provider.validate_connection()
    assert ok is True
    assert "Connected" in message


@pytest.mark.asyncio
async def test_xai_list_models_returns_sorted_ids_and_closes(monkeypatch: pytest.MonkeyPatch) -> None:
    provider = XAIProvider(api_key=FAKE_XAI_KEY)
    client = _bind_client(monkeypatch, provider, _FakeClient(model_ids=["grok-4.7", "grok-4.7-mini"]))
    assert await provider.list_models() == ["grok-4.7", "grok-4.7-mini"]
    assert client.closed is True


@pytest.mark.asyncio
async def test_xai_generate_builds_kwargs_and_parses_response(monkeypatch: pytest.MonkeyPatch) -> None:
    provider = XAIProvider(api_key=FAKE_XAI_KEY)
    client = _bind_client(monkeypatch, provider, _FakeClient(response=_tool_response()))
    messages = [
        LLMMessage(role="user", content="hi"),
        LLMMessage(
            role="assistant",
            content="calling",
            tool_calls=[ToolCall(id="call_1", name="lookup", arguments={"q": "x"})],
        ),
        LLMMessage(role="tool", content="result", tool_call_id="call_1"),
    ]
    tools = [ToolDefinition(name="lookup", description="Lookup", parameters_schema={"type": "object"})]

    result = await provider.generate(
        messages=messages,
        model="grok-4.7",
        system_prompt="sys",
        tools=tools,
        max_output_tokens=512,
        temperature=0.3,
    )

    call = client.create_calls[0]
    assert call["model"] == "grok-4.7"
    assert call["max_tokens"] == 512
    assert call["temperature"] == 0.3
    assert call["tool_choice"] == "auto"
    assert call["tools"][0]["function"]["name"] == "lookup"
    assert call["messages"][0] == {"role": "system", "content": "sys"}
    assert call["messages"][1] == {"role": "user", "content": "hi"}
    assert call["messages"][2]["role"] == "assistant"
    assert call["messages"][2]["content"] == "calling"
    assert call["messages"][2]["tool_calls"][0]["function"]["name"] == "lookup"
    assert json.loads(call["messages"][2]["tool_calls"][0]["function"]["arguments"]) == {"q": "x"}
    assert call["messages"][3] == {"role": "tool", "tool_call_id": "call_1", "content": "result"}

    assert result.content == "hello"
    assert result.provider == "xai"
    assert result.model == "grok-4.7"
    assert result.finish_reason == "tool_calls"
    assert result.tool_calls[0].arguments == {"q": "x"}
    assert result.tool_calls[1].arguments == {"_raw": "not-json"}
    assert result.usage == TokenUsage(prompt_tokens=11, completion_tokens=7, total_tokens=18)
    assert client.closed is True


@pytest.mark.asyncio
async def test_xai_generate_maps_429_to_retryable(monkeypatch: pytest.MonkeyPatch) -> None:
    provider = XAIProvider(api_key=FAKE_XAI_KEY)
    _bind_client(monkeypatch, provider, _FakeClient(error=_APIError("rate limited", 429)))
    with pytest.raises(ProviderError) as excinfo:
        await provider.generate(messages=[LLMMessage(role="user", content="hi")], model="grok-4.7")
    assert excinfo.value.retryable is True
    assert excinfo.value.status_code == 429
    assert "xAI" in str(excinfo.value)


@pytest.mark.asyncio
async def test_xai_generate_maps_400_to_not_retryable(monkeypatch: pytest.MonkeyPatch) -> None:
    provider = XAIProvider(api_key=FAKE_XAI_KEY)
    _bind_client(monkeypatch, provider, _FakeClient(error=_APIError("bad request", 400)))
    with pytest.raises(ProviderError) as excinfo:
        await provider.generate(messages=[LLMMessage(role="user", content="hi")], model="grok-4.7")
    assert excinfo.value.retryable is False
    assert excinfo.value.status_code == 400
    assert "xAI" in str(excinfo.value)


@pytest.mark.asyncio
async def test_xai_stream_generate_yields_content_deltas(monkeypatch: pytest.MonkeyPatch) -> None:
    provider = XAIProvider(api_key=FAKE_XAI_KEY)
    chunks = [
        SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="hel"))]),
        SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="lo"))]),
        SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content=None))]),
    ]
    client = _bind_client(monkeypatch, provider, _FakeClient(chunks=chunks))
    output = [
        text
        async for text in provider.stream_generate(
            messages=[LLMMessage(role="user", content="hi")], model="grok-4.7"
        )
    ]
    assert output == ["hel", "lo"]
    assert client.closed is True


def test_xai_gateway_registers_unconfigured_provider(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_settings(tmp_path, monkeypatch)
    try:
        gateway = ModelGateway(settings=settings, secrets=secrets, db=db)
        assert "xai" in gateway.providers
        assert gateway.providers["xai"].is_configured() is False
        assert settings.provider_fallback_order[0] == "xai"
        for name in ("caffeine", "openrouter", "gemini"):
            assert name in gateway.providers
    finally:
        db.close()


def test_xai_gateway_registers_configured_provider(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_settings(tmp_path, monkeypatch)
    monkeypatch.setenv("XAI_API_KEY", FAKE_XAI_KEY)
    configured_secrets = SecretManager(load_env_file=False)
    try:
        gateway = ModelGateway(settings=settings, secrets=configured_secrets, db=db)
        assert gateway.providers["xai"].is_configured() is True
    finally:
        db.close()


def test_xai_router_seed_and_configured_filter(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _, _, db = _make_settings(tmp_path, monkeypatch)
    try:
        router = ModelRouter(db)
        classification = ModelRouter.classify_request(
            [LLMMessage(role="user", content="Implement a Python API and debug pytest failures.")]
        )
        without_xai = router.select_candidates(
            classification, configured_providers={"caffeine", "openrouter", "gemini"}
        )
        assert all(profile.provider != "xai" for profile in without_xai)

        with_xai = router.select_candidates(classification, configured_providers={"xai"})
        assert [profile.registry_id for profile in with_xai] == ["xai:grok-4.7"]
        assert with_xai[0].cost_tier == 2
        assert with_xai[0].is_free is False
        assert with_xai[0].supports_tools is True
        assert with_xai[0].context_window == 500000
    finally:
        db.close()


@pytest.mark.asyncio
async def test_xai_unconfigured_is_never_invoked_by_gateway(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    settings, secrets, db = _make_settings(tmp_path, monkeypatch)
    caplog.set_level("WARNING")
    try:
        caffeine = ScriptedProvider("caffeine")
        openrouter = ScriptedProvider("openrouter")
        gemini = ScriptedProvider("gemini")
        xai = ScriptedProvider("xai", configured=False)
        gateway = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={
                "caffeine": caffeine,
                "openrouter": openrouter,
                "gemini": gemini,
                "xai": xai,
            },
        )
        response = await gateway.generate_for_agent(
            agent_name="manager",
            messages=[LLMMessage(role="user", content="Hi there.")],
        )
        assert response.provider != "xai"
        assert xai.calls == []
        assert response.fallback_used is False
        assert response.fallback_notice is None
        messages = [record.getMessage().lower() for record in caplog.records]
        assert not any("fallback activated" in message for message in messages)
        assert not any("xai is not configured" in message for message in messages)
    finally:
        db.close()


@pytest.mark.asyncio
async def test_xai_unconfigured_explicit_override_falls_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_settings(tmp_path, monkeypatch)
    settings.auto_routing_enabled = False
    try:
        caffeine = ScriptedProvider("caffeine")
        xai = ScriptedProvider("xai", configured=False)
        gateway = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": caffeine, "xai": xai},
        )
        gateway.set_agent_model("manager", "xai", "grok-4.7")
        response = await gateway.generate_for_agent(
            agent_name="manager",
            messages=[LLMMessage(role="user", content="Hi there.")],
        )
        assert response.provider == "caffeine"
        assert xai.calls == []
        assert len(caffeine.calls) == 1
    finally:
        db.close()


def test_xai_settings_defaults_and_round_trip(tmp_path: Path) -> None:
    settings = SystemSettings(base_data_dir=tmp_path)
    assert settings.xai_base_url == "https://api.x.ai/v1"
    assert settings.xai_default_model == "grok-4.7"

    settings.xai_base_url = "https://api.x.ai/v1/"
    settings.save_runtime_config()
    persisted = settings.runtime_config_path.read_text(encoding="utf-8")
    assert "xai_base_url" in persisted
    assert "xai_default_model" in persisted

    loaded = SystemSettings.load_or_create(base_data_dir=tmp_path)
    assert loaded.xai_base_url == "https://api.x.ai/v1/"
    assert loaded.xai_default_model == "grok-4.7"


def test_xai_secret_key_and_redaction(monkeypatch: pytest.MonkeyPatch) -> None:
    assert "XAI_API_KEY" in SECRET_ENV_KEYS
    monkeypatch.setenv("XAI_API_KEY", FAKE_XAI_KEY)
    secrets = SecretManager(load_env_file=False)
    assert secrets.get("XAI_API_KEY") == FAKE_XAI_KEY
    assert secrets.contains_secret(f"key {FAKE_XAI_KEY}") is True
    redacted = secrets.redact(f"key {FAKE_XAI_KEY}")
    assert FAKE_XAI_KEY not in redacted
    assert "[REDACTED_SECRET]" in redacted


def test_xai_secure_execution_redacts_token() -> None:
    redacted = redact_sensitive_text(f"token={FAKE_XAI_KEY}")
    assert FAKE_XAI_KEY not in redacted
    assert "[REDACTED_SECRET]" in redacted


def test_xai_permissions_block_key_reference() -> None:
    level, reason = PermissionManager.check_command_safety("grep XAI_API_KEY settings.txt")
    assert level == SensitivityLevel.BLOCKED
    assert "XAI_API_KEY" in reason


@pytest.mark.asyncio
async def test_xai_configured_explicit_override_is_invoked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_settings(tmp_path, monkeypatch)
    settings.auto_routing_enabled = False
    try:
        caffeine = ScriptedProvider("caffeine")
        xai = ScriptedProvider("xai", configured=True)
        gateway = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"caffeine": caffeine, "xai": xai},
        )
        gateway.set_agent_model("manager", "xai", "grok-4.7")
        response = await gateway.generate_for_agent(
            agent_name="manager",
            messages=[LLMMessage(role="user", content="Hi there.")],
        )
        assert response.provider == "xai"
        assert response.model == "grok-4.7"
        assert response.fallback_used is False
        assert caffeine.calls == []
        assert len(xai.calls) == 1
    finally:
        db.close()


@pytest.mark.asyncio
async def test_xai_generate_falls_back_to_default_model(monkeypatch: pytest.MonkeyPatch) -> None:
    provider = XAIProvider(api_key=FAKE_XAI_KEY, default_model="grok-4.7")
    client = _bind_client(monkeypatch, provider, _FakeClient(response=_tool_response()))
    await provider.generate(messages=[LLMMessage(role="user", content="hi")], model="")
    assert client.create_calls[0]["model"] == "grok-4.7"

    stream_client = _bind_client(
        monkeypatch,
        provider,
        _FakeClient(chunks=[SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="ok"))])]),
    )
    _ = [t async for t in provider.stream_generate(messages=[LLMMessage(role="user", content="hi")], model="")]
    assert stream_client.create_calls[0]["model"] == "grok-4.7"


def test_defaults_prefer_xai_grok(tmp_path: Path) -> None:
    settings = SystemSettings(base_data_dir=tmp_path)
    assert settings.provider_fallback_order == ["xai", "caffeine", "openrouter", "gemini"]
    assert settings.agent_configs["manager"].provider == "xai"
    assert settings.agent_configs["manager"].model == "grok-4.7"
    assert settings.xai_request_timeout_seconds == 300.0


def test_xai_request_timeout_round_trips(tmp_path: Path) -> None:
    settings = SystemSettings(base_data_dir=tmp_path)
    settings.save_runtime_config()
    persisted = settings.runtime_config_path.read_text(encoding="utf-8")
    assert "xai_request_timeout_seconds" in persisted

    loaded = SystemSettings.load_or_create(base_data_dir=tmp_path)
    assert loaded.xai_request_timeout_seconds == 300.0


@pytest.mark.asyncio
async def test_xai_key_present_selects_grok_by_default(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_settings(tmp_path, monkeypatch)
    try:
        xai = ScriptedProvider("xai")
        caffeine = ScriptedProvider("caffeine")
        openrouter = ScriptedProvider("openrouter")
        gemini = ScriptedProvider("gemini")
        gateway = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={
                "xai": xai,
                "caffeine": caffeine,
                "openrouter": openrouter,
                "gemini": gemini,
            },
        )
        response = await gateway.generate_for_agent(
            agent_name="manager",
            messages=[LLMMessage(role="user", content="Hi there.")],
        )
        assert response.provider == "xai"
        assert response.model == "grok-4.7"
        assert response.fallback_used is False
        assert len(xai.calls) == 1
        assert caffeine.calls == []
        assert openrouter.calls == []
        assert gemini.calls == []
    finally:
        db.close()


def test_xai_preferred_ranks_first_for_coding_and_simple(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, _, db = _make_settings(tmp_path, monkeypatch)
    try:
        router = ModelRouter(db)
        configured = {"caffeine", "openrouter", "gemini", "xai"}
        prompts = [
            "Implement a Python API and debug pytest failures.",
            "Hi",
        ]
        for prompt in prompts:
            classification = ModelRouter.classify_request(
                [LLMMessage(role="user", content=prompt)]
            )
            preferred = router.select_candidates(
                classification,
                configured_providers=configured,
                preferred_provider="xai",
                preferred_model="grok-4.7",
            )
            assert preferred[0].registry_id == "xai:grok-4.7"

        simple = ModelRouter.classify_request([LLMMessage(role="user", content="Hi")])
        unpreferred = router.select_candidates(
            simple, configured_providers=configured
        )
        assert unpreferred[0].provider != "xai"
    finally:
        db.close()


@pytest.mark.asyncio
async def test_xai_gateway_uses_long_timeout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_settings(tmp_path, monkeypatch)
    try:
        xai = ScriptedProvider("xai")
        gateway = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"xai": xai},
        )
        await gateway.generate_for_agent(
            agent_name="manager",
            messages=[LLMMessage(role="user", content="Hi there.")],
        )
        assert xai.calls[0]["timeout"] >= 300.0
    finally:
        db.close()


def test_xai_provider_default_timeout_is_300() -> None:
    assert inspect.signature(XAIProvider._build_client).parameters["timeout"].default == 300.0
    assert inspect.signature(XAIProvider.generate).parameters["timeout"].default == 300.0
    assert inspect.signature(XAIProvider.stream_generate).parameters["timeout"].default == 300.0


@pytest.mark.asyncio
async def test_xai_cooldown_prevents_preferred_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_settings(tmp_path, monkeypatch)
    settings.auto_routing_enabled = False
    try:
        xai = ScriptedProvider(
            "xai",
            fail_with=ProviderError("rate limited", "xai", retryable=False, status_code=429),
        )
        caffeine = ScriptedProvider("caffeine")
        gateway = ModelGateway(
            settings=settings,
            secrets=secrets,
            db=db,
            providers={"xai": xai, "caffeine": caffeine},
        )
        first = await gateway.generate_for_agent(
            agent_name="manager",
            messages=[LLMMessage(role="user", content="Hi there.")],
        )
        assert first.provider == "caffeine"
        assert len(xai.calls) == 1

        second = await gateway.generate_for_agent(
            agent_name="manager",
            messages=[LLMMessage(role="user", content="Hi there.")],
        )
        assert second.provider == "caffeine"
        assert len(xai.calls) == 1
    finally:
        db.close()
