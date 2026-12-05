"""HMAC-authenticated internal FastAPI entrypoint for the TypeScript control plane."""

from __future__ import annotations

import inspect
import logging
import time
from typing import Any, Literal

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from multi_agent_system.core.orchestrator import Orchestrator
from multi_agent_system.core.specialist_teams import _aggregate_usage_telemetry
from multi_agent_system.core.user_twin_context import verify_internal_request

logger = logging.getLogger(__name__)


class ModelPolicyPayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    max_cost_tier: int | None = Field(default=None, alias="maxCostTier", ge=0)
    allowed_providers: list[str] | None = Field(default=None, alias="allowedProviders")
    max_token_budget: int | None = Field(default=None, alias="maxTokenBudget", ge=1)


class HistoryMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class TwinRespondPayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    user_id: str = Field(alias="userId", min_length=1)
    workspace_id: str = Field(alias="workspaceId", min_length=1)
    conversation_id: str = Field(alias="conversationId", min_length=1)
    message_id: str = Field(alias="messageId", min_length=1)
    project_id: str | None = Field(default=None, alias="projectId")
    message: str = Field(min_length=1)
    history: list[HistoryMessage] = Field(default_factory=list)
    model_policy: ModelPolicyPayload | None = Field(default=None, alias="modelPolicy")


class SpecialistTaskContextPayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    relevant_profile_domains: list[str] = Field(
        default_factory=list, alias="relevantProfileDomains"
    )
    memories: list[Any] = Field(default_factory=list)
    recent_messages: list[dict[str, Any]] = Field(
        default_factory=list, alias="recentMessages"
    )
    document_refs: list[Any] = Field(default_factory=list, alias="documentRefs")
    notes: str | None = None
    allow_collaboration: bool = Field(default=True, alias="allowCollaboration")


class SpecialistTaskExecutePayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    task_id: str = Field(alias="taskId", min_length=1)
    parent_task_id: str | None = Field(default=None, alias="parentTaskId")
    user_id: str = Field(alias="userId", min_length=1)
    workspace_id: str = Field(alias="workspaceId", min_length=1)
    conversation_id: str | None = Field(default=None, alias="conversationId")
    project_id: str | None = Field(default=None, alias="projectId")
    project_slug: str | None = Field(default=None, alias="projectSlug")
    team_key: str = Field(alias="teamKey", min_length=1)
    assigned_agent_role: str | None = Field(default=None, alias="assignedAgentRole")
    objective: str = Field(min_length=1)
    acceptance_criteria: list[str] | str | None = Field(
        default=None, alias="acceptanceCriteria"
    )
    context: SpecialistTaskContextPayload = Field(
        default_factory=SpecialistTaskContextPayload
    )
    approved_actions: list[str] = Field(default_factory=list, alias="approvedActions")
    attempt: int = Field(default=1, ge=1)
    delegation_depth: int = Field(default=0, ge=0, alias="delegationDepth")
    timeout_ms: int = Field(default=60000, ge=100, le=600000, alias="timeoutMs")
    model_policy: ModelPolicyPayload | None = Field(default=None, alias="modelPolicy")


def _authorize_internal(request: Request, secret: str) -> JSONResponse | None:
    ts = request.headers.get("x-internal-timestamp", "")
    sig = request.headers.get("x-internal-signature", "")
    path_and_query = request.url.path
    if request.url.query:
        path_and_query = f"{path_and_query}?{request.url.query}"
    if not verify_internal_request(
        secret=secret,
        method=request.method,
        path_and_query=path_and_query,
        timestamp=ts,
        signature=sig,
    ):
        return JSONResponse(
            status_code=401,
            content={"error": "unauthorized", "message": "Invalid internal signature."},
        )
    return None


def _build_fastapi_app() -> FastAPI:
    """Build the internal FastAPI app with native telemetry disabled.

    Noa has no OpenTelemetry SDK, exporter, or collector, so FastAPI's built-in
    telemetry cannot emit anything. It also breaks on FastAPI 0.165 with
    opentelemetry-api 1.46, which made ``get_logger`` arguments keyword-only while
    FastAPI still calls it positionally. The kwarg is passed only when the installed
    FastAPI supports it, keeping older versions working.
    """
    kwargs: dict[str, Any] = {
        "title": "User Twin Internal AI Engine",
        "docs_url": None,
        "redoc_url": None,
    }
    if "telemetry" in inspect.signature(FastAPI.__init__).parameters:
        kwargs["telemetry"] = {"tracing": False, "metrics": False, "logs": False}
    return FastAPI(**kwargs)


def create_internal_app(orchestrator: Orchestrator, secret: str) -> FastAPI:
    """Create the HMAC-verified FastAPI application wrapping Orchestrator."""
    if not secret or len(secret) < 32:
        raise ValueError("INTERNAL_SERVICE_SECRET must be at least 32 characters.")

    app = _build_fastapi_app()

    @app.get("/internal/healthz")
    async def healthz(request: Request) -> Any:
        denied = _authorize_internal(request, secret)
        if denied is not None:
            return denied
        return {"status": "ok"}

    @app.post("/internal/v1/twin/respond")
    async def twin_respond(request: Request, payload: TwinRespondPayload) -> Any:
        denied = _authorize_internal(request, secret)
        if denied is not None:
            return denied

        logger.info(
            "Internal twin respond request user=%s conv=%s history_len=%d",
            payload.user_id,
            payload.conversation_id,
            len(payload.history),
        )

        t_start = time.monotonic()
        session_id = f"web:{payload.workspace_id}:{payload.conversation_id}"
        policy_dict = (
            payload.model_policy.model_dump(exclude_none=True)
            if payload.model_policy is not None
            else None
        )
        exec_kwargs: dict[str, Any] = {
            "instruction": payload.message,
            "agent_name": "manager",
            "session_id": session_id,
            "twin_user_id": payload.user_id,
            "workspace_id": payload.workspace_id,
            "channel": "web",
            "model_policy": policy_dict,
            "project_id": payload.project_id,
            "conversation_id": payload.conversation_id,
        }
        try:
            sig = inspect.signature(orchestrator.execute_task)
            params = sig.parameters
            accepts_var_kw = any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
            )
            if not accepts_var_kw:
                for optional_key in ("model_policy", "project_id", "conversation_id"):
                    if optional_key not in params:
                        exec_kwargs.pop(optional_key, None)
        except (TypeError, ValueError):
            pass

        task, result = await orchestrator.execute_task(**exec_kwargs)

        if not result.success:
            return JSONResponse(
                status_code=502,
                content={"error": "ai_engine_error"},
            )

        model_calls = list(getattr(result, "model_usage_events", []) or [])
        usage = _aggregate_usage_telemetry(
            model_calls=model_calls,
            specialist_executions=len(getattr(task, "delegated_agents", []) or []),
            tool_events=list(getattr(result, "tool_audit_log", []) or []),
            duration_ms=(time.monotonic() - t_start) * 1000.0,
        )
        if not model_calls and (
            result.token_usage.prompt_tokens
            or result.token_usage.completion_tokens
            or result.token_usage.total_tokens
        ):
            usage["promptTokens"] = int(result.token_usage.prompt_tokens)
            usage["completionTokens"] = int(result.token_usage.completion_tokens)
            usage["totalTokens"] = int(result.token_usage.total_tokens)

        response_body: dict[str, Any] = {
            "content": result.summary,
            "engineTaskId": task.task_id,
        }
        if (
            model_calls
            or result.token_usage.total_tokens > 0
            or result.token_usage.prompt_tokens > 0
            or result.token_usage.completion_tokens > 0
            or payload.model_policy is not None
        ):
            response_body["usage"] = usage
        return response_body

    @app.post("/internal/v1/twin/tasks/execute")
    async def twin_execute_specialist_task(
        request: Request, payload: SpecialistTaskExecutePayload
    ) -> Any:
        denied = _authorize_internal(request, secret)
        if denied is not None:
            return denied

        logger.info(
            "Internal specialist task execute request task=%s team=%s user=%s ws=%s",
            payload.task_id,
            payload.team_key,
            payload.user_id,
            payload.workspace_id,
        )
        return await orchestrator.execute_specialist_task(payload.model_dump())

    return app
