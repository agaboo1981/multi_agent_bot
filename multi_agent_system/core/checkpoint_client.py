"""HMAC-signed client that persists specialist checkpoints and collaboration records to the control plane."""

from __future__ import annotations

import os
from typing import Any
from urllib.parse import quote, urlencode

import httpx

from multi_agent_system.core.secure_execution import redact_sensitive_text
from multi_agent_system.core.user_twin_context import sign_internal_request


class TaskPersistenceError(RuntimeError):
    """Raised when the control plane rejects or cannot persist task execution state."""


def _redact_tree(value: Any, depth: int = 0) -> Any:
    if depth > 6:
        return "[truncated]"
    if isinstance(value, str):
        return redact_sensitive_text(value)
    if isinstance(value, dict):
        return {
            str(k)[:80]: _redact_tree(v, depth + 1)
            for k, v in list(value.items())[:60]
        }
    if isinstance(value, (list, tuple)):
        return [_redact_tree(v, depth + 1) for v in list(value)[:60]]
    if value is None or isinstance(value, (int, float, bool)):
        return value
    return redact_sensitive_text(str(value))


class TaskPersistenceClient:
    """Persists execution checkpoints and collaboration records through the TypeScript control plane."""

    def __init__(
        self,
        base_url: str,
        internal_secret: str,
        timeout: float = 8.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        if not base_url or not internal_secret:
            raise ValueError("base_url and internal_secret are required for TaskPersistenceClient.")
        self.base_url = base_url.rstrip("/")
        self.internal_secret = internal_secret
        self.timeout = timeout
        self._transport = transport

    @classmethod
    def from_env(cls) -> "TaskPersistenceClient | None":
        base_url = (os.environ.get("INTERNAL_API_BASE_URL") or "").strip()
        secret = (os.environ.get("INTERNAL_SERVICE_SECRET") or "").strip()
        if not base_url or not secret:
            return None
        return cls(base_url=base_url, internal_secret=secret)

    @staticmethod
    def _validate_segment(value: str, label: str) -> str:
        clean = (value or "").strip()
        if not clean or "/" in clean or "\\" in clean or ".." in clean or clean == ".":
            raise TaskPersistenceError(f"Invalid {label} for task persistence.")
        return clean

    async def _post(self, path_and_query: str, body: dict[str, Any], *, label: str) -> dict[str, Any]:
        headers = {
            "content-type": "application/json",
            **sign_internal_request(
                secret=self.internal_secret,
                method="POST",
                path_and_query=path_and_query,
            ),
        }
        try:
            async with httpx.AsyncClient(
                base_url=self.base_url,
                timeout=self.timeout,
                transport=self._transport,
            ) as client:
                resp = await client.post(path_and_query, headers=headers, json=body)
        except Exception as exc:
            raise TaskPersistenceError(f"Failed contacting control plane: {exc}") from exc

        if resp.status_code not in (200, 201):
            raise TaskPersistenceError(
                f"Control plane rejected {label} persistence ({resp.status_code})."
            )
        try:
            payload = resp.json()
        except Exception as exc:
            raise TaskPersistenceError(f"Control plane returned invalid JSON for {label}: {exc}") from exc
        return payload if isinstance(payload, dict) else {}

    async def save_checkpoint(
        self,
        *,
        task_id: str,
        user_id: str,
        workspace_id: str,
        attempt: int,
        phase: str,
        step_index: int,
        state: dict[str, Any],
    ) -> dict[str, Any]:
        clean_task = self._validate_segment(task_id, "task_id")
        body = {
            "userId": user_id,
            "workspaceId": workspace_id,
            "attempt": max(0, int(attempt)),
            "phase": str(phase)[:64],
            "stepIndex": max(0, int(step_index)),
            "state": _redact_tree(state),
        }
        return await self._post(
            f"/internal/v1/tasks/{quote(clean_task, safe='')}/checkpoints",
            body,
            label="checkpoint",
        )

    async def save_collaboration(
        self,
        *,
        task_id: str,
        user_id: str,
        workspace_id: str,
        project_id: str | None,
        kind: str,
        round_index: int,
        participants: list[str],
        payload: dict[str, Any],
        decision: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        clean_task = self._validate_segment(task_id, "task_id")
        body: dict[str, Any] = {
            "userId": user_id,
            "workspaceId": workspace_id,
            "projectId": project_id or None,
            "kind": kind,
            "round": max(1, int(round_index)),
            "participants": [str(p)[:100] for p in participants][:6],
            "payload": _redact_tree(payload),
        }
        if decision is not None:
            body["decision"] = _redact_tree(decision)
        return await self._post(
            f"/internal/v1/tasks/{quote(clean_task, safe='')}/collaborations",
            body,
            label="collaboration",
        )


def build_checkpoints_query(*, user_id: str, workspace_id: str) -> str:
    """Build the query string shared by checkpoint read endpoints."""
    return urlencode({"workspaceId": workspace_id, "userId": user_id})
