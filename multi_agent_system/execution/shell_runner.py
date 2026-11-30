"""Controlled shell execution with workspace restrictions, dangerous-command blocking, and Box delegation."""

from __future__ import annotations

import asyncio
import shlex
from datetime import datetime, timezone

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.permissions import PermissionManager, SensitivityLevel
from multi_agent_system.execution.python_runner import ExecutionResult
from multi_agent_system.memory.database import DatabaseManager

SAFE_LOCAL_COMMANDS = {
    "ls",
    "dir",
    "pwd",
    "cat",
    "head",
    "tail",
    "wc",
    "grep",
    "find",
    "echo",
    "python",
    "python3",
    "pytest",
    "git",
}

SHELL_METACHARS = ("&&", "||", ";", "|", "`", "$(", ">", "<", "\n", "\r")


class ShellRunner:
    """Executes permitted workspace commands or routes sensitive commands through approval / Box."""

    def __init__(
        self,
        settings: SystemSettings,
        secrets: SecretManager,
        db: DatabaseManager,
        permissions: PermissionManager,
    ) -> None:
        self.settings = settings
        self.secrets = secrets
        self.db = db
        self.permissions = permissions

    def _audit_log(
        self, task_id: str | None, agent_name: str, cmd: str, exit_code: int, status: str
    ) -> None:
        self.db.execute(
            """
            INSERT INTO command_audit_log (task_id, agent_name, runner, command_or_snippet, exit_code, status, created_at)
            VALUES (?, ?, 'shell', ?, ?, ?, ?)
            """,
            (
                task_id,
                agent_name.lower(),
                self.secrets.redact(cmd[:500]),
                exit_code,
                status,
                datetime.now(timezone.utc).isoformat(),
            ),
        )

    async def execute_local(
        self,
        command: str,
        agent_name: str,
        task_id: str | None = None,
        require_approval_for_sensitive: bool = True,
    ) -> ExecutionResult:
        """Execute a strictly scoped command inside the agent's Drive/local workspace."""
        level, reason = self.permissions.check_command_safety(command)
        if level == SensitivityLevel.BLOCKED:
            self._audit_log(task_id, agent_name, command, -1, f"BLOCKED: {reason}")
            return ExecutionResult(
                success=False,
                exit_code=-1,
                stdout="",
                stderr=f"Command blocked: {reason}",
                blocked_reason=reason,
                runner="shell",
            )

        # Prevent chaining / redirection metacharacters on the Colab host
        if any(mc in command for mc in SHELL_METACHARS):
            msg = "Shell chaining/redirection metacharacters are blocked on host runner. Use Simular Box shell or simple commands."
            self._audit_log(task_id, agent_name, command, -1, "BLOCKED_METACHARS")
            return ExecutionResult(
                success=False,
                exit_code=-1,
                stdout="",
                stderr=msg,
                blocked_reason=msg,
                runner="shell",
            )

        try:
            parts = shlex.split(command)
        except ValueError as exc:
            return ExecutionResult(
                success=False,
                exit_code=-1,
                stdout="",
                stderr=f"Malformed command: {exc}",
                runner="shell",
            )

        if not parts:
            return ExecutionResult(
                success=False, exit_code=-1, stdout="", stderr="Empty command.", runner="shell"
            )

        base_cmd = parts[0].lower()
        needs_approval = (level == SensitivityLevel.SENSITIVE) or (base_cmd not in SAFE_LOCAL_COMMANDS)

        # Block absolute paths or '..' escaping agent workspace
        workspace = self.settings.agent_workspace(agent_name).resolve()
        for arg in parts[1:]:
            if ".." in arg or arg.startswith("/content/drive") is False and (
                arg.startswith("/") or (len(arg) > 1 and arg[1] == ":")
            ):
                msg = f"Path argument '{arg}' outside isolated workspace is not allowed on host shell."
                self._audit_log(task_id, agent_name, command, -1, "BLOCKED_PATH")
                return ExecutionResult(
                    success=False,
                    exit_code=-1,
                    stdout="",
                    stderr=msg,
                    blocked_reason=msg,
                    runner="shell",
                )

        if needs_approval and require_approval_for_sensitive:
            approved, req = await self.permissions.request_approval(
                task_id=task_id or "direct",
                agent_name=agent_name,
                operation_type="sensitive_command",
                description=f"Execute host shell command: `{command}`",
                payload={"command": command, "workspace": str(workspace)},
            )
            if not approved:
                self._audit_log(task_id, agent_name, command, -1, f"APPROVAL_{req.status}")
                return ExecutionResult(
                    success=False,
                    exit_code=-1,
                    stdout="",
                    stderr=f"Command denied (approval status: {req.status}).",
                    blocked_reason=f"Approval {req.status}",
                    runner="shell",
                )

        clean_env = self.secrets.get_clean_env()
        run_timeout = self.settings.shell_exec_timeout_seconds
        cap = self.settings.exec_output_char_limit

        proc = await asyncio.create_subprocess_exec(
            *parts,
            cwd=str(workspace),
            env=clean_env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out_b, err_b = await asyncio.wait_for(
                proc.communicate(), timeout=float(run_timeout)
            )
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
            self._audit_log(task_id, agent_name, command, -1, "TIMEOUT")
            return ExecutionResult(
                success=False,
                exit_code=-1,
                stdout="",
                stderr=f"Shell command timed out after {run_timeout}s.",
                timed_out=True,
                runner="shell",
            )

        stdout = self.secrets.redact(out_b.decode("utf-8", errors="replace"))[:cap]
        stderr = self.secrets.redact(err_b.decode("utf-8", errors="replace"))[:cap]
        rc = int(proc.returncode or 0)
        self._audit_log(task_id, agent_name, command, rc, "OK" if rc == 0 else "ERROR")
        return ExecutionResult(
            success=(rc == 0),
            exit_code=rc,
            stdout=stdout,
            stderr=stderr,
            runner="shell",
        )
