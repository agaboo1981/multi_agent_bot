"""Isolated execution interface with host execution disabled until a sandbox provider is configured."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from typing import TYPE_CHECKING

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.memory.database import DatabaseManager

if TYPE_CHECKING:
    from multi_agent_system.core.security_audit import SecurityAuditLogger

HOST_EXECUTION_DISABLED_REASON = "host_execution_disabled"
HOST_EXECUTION_DISABLED_MESSAGE = (
    "Host code and shell execution are disabled for security. "
    "Configure an isolated sandbox execution provider."
)


@dataclass
class ExecutionResult:
    """Normalized execution output from an execution sandbox runner."""

    success: bool
    exit_code: int
    stdout: str
    stderr: str
    timed_out: bool = False
    blocked_reason: str | None = None
    runner: str = "sandbox"


class DisabledExecutionRunner:
    """Fail-closed execution stub rejecting host-level Python and shell execution."""

    def __init__(
        self,
        db: DatabaseManager,
        secrets: SecretManager,
        audit: SecurityAuditLogger | None = None,
    ) -> None:
        self.db = db
        self.secrets = secrets
        self.audit = audit

    def _audit_blocked(
        self, task_id: str | None, agent_name: str, runner: str, payload: str
    ) -> None:
        redacted_snippet = self.secrets.redact((payload or "")[:500])
        self.db.execute(
            """
            INSERT INTO command_audit_log (
                task_id, agent_name, runner, command_or_snippet, exit_code, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                task_id,
                agent_name.lower(),
                runner,
                redacted_snippet,
                -1,
                f"BLOCKED: {HOST_EXECUTION_DISABLED_REASON}",
                datetime.now(timezone.utc).isoformat(),
            ),
        )
        if self.audit is not None:
            self.audit.log_event(
                event_type="host_execution_blocked",
                actor=agent_name.lower(),
                severity="warning",
                task_id=task_id,
                details={
                    "runner": runner,
                    "reason": HOST_EXECUTION_DISABLED_REASON,
                    "snippet": redacted_snippet[:200],
                },
            )

    def _disabled_result(self, runner: str) -> ExecutionResult:
        return ExecutionResult(
            success=False,
            exit_code=-1,
            stdout="",
            stderr=HOST_EXECUTION_DISABLED_MESSAGE,
            blocked_reason=HOST_EXECUTION_DISABLED_REASON,
            runner=runner,
        )

    async def execute(
        self,
        code: str,
        agent_name: str,
        task_id: str | None = None,
        timeout: int | None = None,
    ) -> ExecutionResult:
        """Reject direct host Python execution and record an audit log entry."""
        del timeout
        self._audit_blocked(task_id, agent_name, "python", code)
        return self._disabled_result("python")

    async def execute_local(
        self,
        command: str,
        agent_name: str,
        task_id: str | None = None,
        require_approval_for_sensitive: bool = True,
    ) -> ExecutionResult:
        """Reject direct host shell execution and record an audit log entry."""
        del require_approval_for_sensitive
        self._audit_blocked(task_id, agent_name, "shell", command)
        return self._disabled_result("shell")
