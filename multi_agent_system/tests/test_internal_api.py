"""Tests for the HMAC-authenticated internal FastAPI endpoint and web channel tool allowlist."""

from __future__ import annotations

import json
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient

from multi_agent_system.agents.base_agent import (
    AgentExecutionResult,
    BaseAgent,
    ExecutionContext,
    ToolBinding,
)
from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.model_gateway import ModelGateway
from multi_agent_system.core.permissions import PermissionManager
from multi_agent_system.core.task_manager import TaskManager, TaskRecord
from multi_agent_system.core.user_twin_context import sign_internal_request
from multi_agent_system.integrations.internal_api import create_internal_app
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.memory.memory_manager import SQLiteMemoryManager
from multi_agent_system.providers.base import (
    LLMResponse,
    TokenUsage,
    ToolCall,
    ToolDefinition,
)
from multi_agent_system.skills.skill_manager import SkillManager

TEST_SECRET = "test-internal-s2s-secret-must-be-32-chars-minimum"


class _StubOrchestrator:
    def __init__(self, *, success: bool = True, summary: str = "Twin reply ok.") -> None:
        self.success = success
        self.summary = summary
        self.calls: list[dict[str, Any]] = []

    async def execute_task(self, **kwargs: Any) -> tuple[TaskRecord, AgentExecutionResult]:
        self.calls.append(kwargs)
        task = TaskRecord(
            task_id="task_web_1",
            user_instruction=kwargs["instruction"],
            assigned_agent=kwargs.get("agent_name", "manager"),
        )
        res = AgentExecutionResult(
            agent_name="manager",
            task_id=task.task_id,
            success=self.success,
            summary=self.summary if self.success else "Engine failed.",
            error=None if self.success else "Provider error",
        )
        return task, res


def test_rejects_missing_signature() -> None:
    app = create_internal_app(_StubOrchestrator(), TEST_SECRET)  # type: ignore[arg-type]
    client = TestClient(app)

    resp = client.post(
        "/internal/v1/twin/respond",
        json={
            "userId": "u-1",
            "workspaceId": "ws-1",
            "conversationId": "c-1",
            "messageId": "m-1",
            "message": "Hello",
        },
    )
    assert resp.status_code == 401


def test_rejects_stale_timestamp() -> None:
    app = create_internal_app(_StubOrchestrator(), TEST_SECRET)  # type: ignore[arg-type]
    client = TestClient(app)

    stale_ts = int(time.time()) - 120
    headers = sign_internal_request(
        TEST_SECRET, "POST", "/internal/v1/twin/respond", timestamp=stale_ts
    )
    resp = client.post(
        "/internal/v1/twin/respond",
        headers=headers,
        json={
            "userId": "u-1",
            "workspaceId": "ws-1",
            "conversationId": "c-1",
            "messageId": "m-1",
            "message": "Hello",
        },
    )
    assert resp.status_code == 401


def test_accepts_signature_from_node_format() -> None:
    stub = _StubOrchestrator(success=True, summary="Use concise bullet points.")
    app = create_internal_app(stub, TEST_SECRET)  # type: ignore[arg-type]
    client = TestClient(app)

    headers = sign_internal_request(TEST_SECRET, "POST", "/internal/v1/twin/respond")
    resp = client.post(
        "/internal/v1/twin/respond",
        headers=headers,
        json={
            "userId": "u-1",
            "workspaceId": "ws-1",
            "conversationId": "c-1",
            "messageId": "m-1",
            "message": "How should you format updates?",
            "history": [{"role": "user", "content": "Hi"}],
        },
    )
    assert resp.status_code == 200
    assert resp.json() == {
        "content": "Use concise bullet points.",
        "engineTaskId": "task_web_1",
    }


def test_session_id_is_namespaced_per_conversation() -> None:
    stub = _StubOrchestrator()
    app = create_internal_app(stub, TEST_SECRET)  # type: ignore[arg-type]
    client = TestClient(app)

    headers = sign_internal_request(TEST_SECRET, "POST", "/internal/v1/twin/respond")
    resp = client.post(
        "/internal/v1/twin/respond",
        headers=headers,
        json={
            "userId": "user-42",
            "workspaceId": "ws-99",
            "conversationId": "conv-77",
            "messageId": "msg-1",
            "message": "Ping",
        },
    )
    assert resp.status_code == 200
    assert len(stub.calls) == 1
    call = stub.calls[0]
    assert call["session_id"] == "web:ws-99:conv-77"
    assert call["twin_user_id"] == "user-42"
    assert call["workspace_id"] == "ws-99"
    assert call["channel"] == "web"


def test_engine_failure_returns_502() -> None:
    stub = _StubOrchestrator(success=False)
    app = create_internal_app(stub, TEST_SECRET)  # type: ignore[arg-type]
    client = TestClient(app)

    headers = sign_internal_request(TEST_SECRET, "POST", "/internal/v1/twin/respond")
    resp = client.post(
        "/internal/v1/twin/respond",
        headers=headers,
        json={
            "userId": "u-1",
            "workspaceId": "ws-1",
            "conversationId": "c-1",
            "messageId": "m-1",
            "message": "Fail please",
        },
    )
    assert resp.status_code == 502
    assert resp.json() == {"error": "ai_engine_error"}


@pytest.mark.asyncio
async def test_web_channel_blocks_shell_exec(tmp_path: Path) -> None:
    secrets = SecretManager()
    settings = SystemSettings.load_or_create(base_data_dir=tmp_path, secrets=secrets)
    db = DatabaseManager(settings.db_path)
    try:
        shell_called = {"count": 0}
        mem_called = {"count": 0}

        async def _shell_handler(_args: dict[str, Any], _ctx: ExecutionContext) -> str:
            shell_called["count"] += 1
            return "SHELL_RAN"

        async def _mem_handler(_args: dict[str, Any], _ctx: ExecutionContext) -> str:
            mem_called["count"] += 1
            return "MEM_OK"

        tool_registry = {
            "shell_exec": ToolBinding(
                definition=ToolDefinition(
                    name="shell_exec",
                    description="Run shell",
                    parameters_schema={"type": "object", "properties": {}},
                ),
                handler=_shell_handler,
            ),
            "memory_search": ToolBinding(
                definition=ToolDefinition(
                    name="memory_search",
                    description="Search memory",
                    parameters_schema={"type": "object", "properties": {}},
                ),
                handler=_mem_handler,
            ),
        }

        class _FakeGateway:
            def __init__(self) -> None:
                self.secrets = secrets
                self.settings = settings
                self.turns = 0
                self.seen_tool_names: list[list[str]] = []

            def get_agent_config(self, _name: str) -> Any:
                return SimpleNamespace(max_steps=4)

            async def generate_for_agent(
                self, *, tools: list[ToolDefinition] | None = None, **kwargs: Any
            ) -> LLMResponse:
                self.seen_tool_names.append([t.name for t in (tools or [])])
                self.turns += 1
                if self.turns == 1:
                    return LLMResponse(
                        content="",
                        tool_calls=[
                            ToolCall(id="tc_1", name="shell_exec", arguments={"cmd": "whoami"})
                        ],
                        usage=TokenUsage(10, 10, 20),
                        provider="stub",
                        model="stub-1",
                    )
                return LLMResponse(
                    content="Blocked shell as expected.",
                    tool_calls=[],
                    usage=TokenUsage(10, 10, 20),
                    provider="stub",
                    model="stub-1",
                )

        gateway = _FakeGateway()
        agent = BaseAgent(
            gateway=gateway,  # type: ignore[arg-type]
            memory=SQLiteMemoryManager(db=db, secrets=secrets),
            skills=SkillManager(settings=settings),
            tasks=TaskManager(db=db, secrets=secrets),
            permissions=PermissionManager(db=db),
            tool_registry=tool_registry,
        )
        agent.name = "manager"
        agent.permitted_tool_names = {"shell_exec", "memory_search"}

        task = agent.tasks.create_task("Test web channel", "manager")
        web_ctx = ExecutionContext(
            task_id=task.task_id,
            session_id="web:ws:conv",
            channel="web",
        )
        res = await agent.run("Try shell", web_ctx)
        assert res.success is True
        assert shell_called["count"] == 0
        assert gateway.seen_tool_names[0] == ["memory_search"]

        # Verify telegram channel still allows shell_exec binding
        gateway.turns = 0
        tg_task = agent.tasks.create_task("Test tg channel", "manager")
        tg_ctx = ExecutionContext(
            task_id=tg_task.task_id,
            session_id="tg:main",
            channel="telegram",
        )
        await agent.run("Run shell", tg_ctx)
        assert shell_called["count"] == 1
        assert set(gateway.seen_tool_names[2]) == {"memory_search", "shell_exec"}
    finally:
        db.close()
