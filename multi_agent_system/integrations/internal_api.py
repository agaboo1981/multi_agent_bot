"""HMAC-authenticated internal FastAPI entrypoint for the TypeScript control plane."""

from __future__ import annotations

import logging
from typing import Any, Literal

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from multi_agent_system.core.orchestrator import Orchestrator
from multi_agent_system.core.user_twin_context import verify_internal_request

logger = logging.getLogger(__name__)


class HistoryMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class TwinRespondPayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    user_id: str = Field(alias="userId", min_length=1)
    workspace_id: str = Field(alias="workspaceId", min_length=1)
    conversation_id: str = Field(alias="conversationId", min_length=1)
    message_id: str = Field(alias="messageId", min_length=1)
    message: str = Field(min_length=1)
    history: list[HistoryMessage] = Field(default_factory=list)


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


def create_internal_app(orchestrator: Orchestrator, secret: str) -> FastAPI:
    """Create the HMAC-verified FastAPI application wrapping Orchestrator."""
    if not secret or len(secret) < 32:
        raise ValueError("INTERNAL_SERVICE_SECRET must be at least 32 characters.")

    app = FastAPI(title="User Twin Internal AI Engine", docs_url=None, redoc_url=None)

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

        session_id = f"web:{payload.workspace_id}:{payload.conversation_id}"
        task, result = await orchestrator.execute_task(
            instruction=payload.message,
            agent_name="manager",
            session_id=session_id,
            twin_user_id=payload.user_id,
            workspace_id=payload.workspace_id,
            channel="web",
        )

        if not result.success:
            return JSONResponse(
                status_code=502,
                content={"error": "ai_engine_error"},
            )

        return {
            "content": result.summary,
            "engineTaskId": task.task_id,
        }

    return app
