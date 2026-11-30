"""Controlled Python execution runner with AST checks, workspace isolation, and secret stripping."""

from __future__ import annotations

import ast
import asyncio
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.memory.database import DatabaseManager

FORBIDDEN_PYTHON_CALLS = {
    ("os", "system"),
    ("os", "popen"),
    ("os", "execv"),
    ("os", "execl"),
    ("subprocess", "Popen"),
    ("subprocess", "run"),
    ("subprocess", "call"),
    ("shutil", "rmtree"),
}


@dataclass
class ExecutionResult:
    """Normalized execution output from PythonRunner or ShellRunner."""

    success: bool
    exit_code: int
    stdout: str
    stderr: str
    timed_out: bool = False
    blocked_reason: str | None = None
    runner: str = "python"


class PythonRunner:
    """Executes agent-generated Python code in an isolated workspace subprocess."""

    def __init__(
        self,
        settings: SystemSettings,
        secrets: SecretManager,
        db: DatabaseManager,
    ) -> None:
        self.settings = settings
        self.secrets = secrets
        self.db = db

    @staticmethod
    def check_ast_safety(code: str) -> str | None:
        """Inspect Python AST to block secret harvesting or raw shell escape patterns."""
        try:
            tree = ast.parse(code)
        except SyntaxError as exc:
            return f"SyntaxError in Python code: {exc}"

        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name.startswith("google.colab"):
                        return "Importing google.colab inside agent code is forbidden."
            elif isinstance(node, ast.ImportFrom):
                if (node.module or "").startswith("google.colab"):
                    return "Importing google.colab inside agent code is forbidden."
            elif isinstance(node, ast.Attribute):
                if node.attr == "environ" and isinstance(node.value, ast.Name) and node.value.id == "os":
                    return "Accessing os.environ directly in agent code is blocked for secret protection."
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                if isinstance(node.func.value, ast.Name):
                    pair = (node.func.value.id, node.func.attr)
                    if pair in FORBIDDEN_PYTHON_CALLS:
                        return f"Call {pair[0]}.{pair[1]}() is blocked in PythonRunner; use ShellRunner instead."
        return None

    def _audit_log(
        self, task_id: str | None, agent_name: str, snippet: str, exit_code: int, status: str
    ) -> None:
        self.db.execute(
            """
            INSERT INTO command_audit_log (task_id, agent_name, runner, command_or_snippet, exit_code, status, created_at)
            VALUES (?, ?, 'python', ?, ?, ?, ?)
            """,
            (
                task_id,
                agent_name.lower(),
                self.secrets.redact(snippet[:500]),
                exit_code,
                status,
                datetime.now(timezone.utc).isoformat(),
            ),
        )

    async def execute(
        self,
        code: str,
        agent_name: str,
        task_id: str | None = None,
        timeout: int | None = None,
    ) -> ExecutionResult:
        """Run Python code in the agent's isolated workspace without secret env vars."""
        violation = self.check_ast_safety(code)
        if violation:
            self._audit_log(task_id, agent_name, code, -1, f"BLOCKED: {violation}")
            return ExecutionResult(
                success=False,
                exit_code=-1,
                stdout="",
                stderr=violation,
                blocked_reason=violation,
                runner="python",
            )

        workspace: Path = self.settings.agent_workspace(agent_name)
        script_path = workspace / "_agent_exec_tmp.py"
        script_path.write_text(code, encoding="utf-8")

        clean_env = self.secrets.get_clean_env()
        clean_env["PYTHONIOENCODING"] = "utf-8"
        run_timeout = timeout or self.settings.python_exec_timeout_seconds
        cap = self.settings.exec_output_char_limit

        try:
            proc = await asyncio.create_subprocess_exec(
                sys.executable,
                str(script_path),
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
                self._audit_log(task_id, agent_name, code, -1, "TIMEOUT")
                return ExecutionResult(
                    success=False,
                    exit_code=-1,
                    stdout="",
                    stderr=f"Python execution timed out after {run_timeout}s.",
                    timed_out=True,
                    runner="python",
                )

            stdout = self.secrets.redact(out_b.decode("utf-8", errors="replace"))[:cap]
            stderr = self.secrets.redact(err_b.decode("utf-8", errors="replace"))[:cap]
            rc = int(proc.returncode or 0)
            self._audit_log(
                task_id, agent_name, code, rc, "OK" if rc == 0 else "ERROR"
            )
            return ExecutionResult(
                success=(rc == 0),
                exit_code=rc,
                stdout=stdout,
                stderr=stderr,
                runner="python",
            )
        finally:
            if script_path.exists():
                try:
                    script_path.unlink()
                except OSError:
                    pass
