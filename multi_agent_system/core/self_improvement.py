"""Tiered Self-Improvement Engine for agent-authored SKILL.md docs and sandboxed Python tools."""

from __future__ import annotations

import ast
import json
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Callable

from multi_agent_system.agents.base_agent import ExecutionContext, ToolBinding
from multi_agent_system.core.permissions import PermissionManager
from multi_agent_system.core.polyglot_bridge import PolyglotBridge
from multi_agent_system.core.security_audit import SecurityAuditLogger
from multi_agent_system.execution.python_runner import PythonRunner
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.providers.base import ToolDefinition
from multi_agent_system.skills.skill_manager import SkillManager

BANNED_IMPORTS = {
    "os",
    "sys",
    "subprocess",
    "socket",
    "shutil",
    "pathlib",
    "importlib",
    "ctypes",
    "pty",
    "urllib",
    "http",
    "requests",
    "httpx",
    "multiprocessing",
    "threading",
}

BANNED_CALLS = {"eval", "exec", "compile", "__import__", "open", "globals", "locals", "vars", "getattr"}

BANNED_ATTRS = {"__subclasses__", "__builtins__", "__globals__", "__code__", "__mro__", "__base__", "__class__"}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def validate_tool_ast(code: str) -> tuple[bool, str]:
    """Static AST security scanner for agent-proposed Python tool implementations."""
    try:
        tree = ast.parse(code)
    except SyntaxError as exc:
        return False, f"Syntax error in tool code: {exc}"

    has_run_fn = False
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef) and node.name == "run":
            has_run_fn = True
        elif isinstance(node, ast.Import):
            for alias in node.names:
                root_pkg = alias.name.split(".")[0]
                if root_pkg in BANNED_IMPORTS:
                    return False, f"Blocked dangerous import: '{alias.name}'."
        elif isinstance(node, ast.ImportFrom):
            root_pkg = (node.module or "").split(".")[0]
            if root_pkg in BANNED_IMPORTS:
                return False, f"Blocked dangerous import from: '{node.module}'."
        elif isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name) and node.func.id in BANNED_CALLS:
                return False, f"Blocked dangerous built-in call: '{node.func.id}()'."
        elif isinstance(node, ast.Attribute):
            if node.attr in BANNED_ATTRS:
                return False, f"Blocked dangerous dunder attribute access: '.{node.attr}'."

    if not has_run_fn:
        return False, "Tool code must define `def run(args: dict) -> ...`."
    return True, "AST security check passed."


class SelfImprovementEngine:
    """Enables agents to propose validated skills and approval-gated Python tools safely."""

    def __init__(
        self,
        db: DatabaseManager,
        skills: SkillManager,
        python_runner: PythonRunner,
        permissions: PermissionManager,
        polyglot: PolyglotBridge,
        audit: SecurityAuditLogger,
    ) -> None:
        self.db = db
        self.skills = skills
        self.python_runner = python_runner
        self.permissions = permissions
        self.polyglot = polyglot
        self.audit = audit

    def propose_and_install_skill(
        self,
        name: str,
        markdown_content: str,
        created_by: str = "manager",
    ) -> tuple[bool, str]:
        """Tier 1: Validate prompt-injection safety & frontmatter, then install SKILL.md."""
        clean_name = re.sub(r"[^a-zA-Z0-9_-]+", "_", (name or "").strip().lower()).strip("_")
        if not clean_name:
            return False, "Valid skill name is required."

        _, injection_detected, _ = self.polyglot.sanitize_untrusted(
            f"proposed_skill:{clean_name}", markdown_content
        )
        if injection_detected:
            self.audit.log_event(
                event_type="skill_rejected_injection",
                actor=created_by,
                severity="warning",
                details={"skill_name": clean_name},
            )
            return False, f"Rejected skill '{clean_name}': potential prompt injection pattern detected."

        safe_md = self.audit.secrets.redact(markdown_content.strip())
        if not safe_md.startswith("---"):
            safe_md = (
                f"---\n"
                f"name: {clean_name}\n"
                f"description: Agent-authored skill '{clean_name}'\n"
                f"allowed_agents: []\n"
                f"triggers: [{clean_name}]\n"
                f"---\n\n{safe_md}"
            )
        meta = self.skills.install_skill(clean_name, safe_md)
        self.audit.log_event(
            event_type="skill_installed",
            actor=created_by,
            severity="info",
            details={"skill_name": meta.name, "path": str(meta.path)},
        )
        return True, f"Installed Tier-1 skill '{meta.name}' cleanly."

    async def propose_python_tool(
        self,
        name: str,
        description: str,
        parameters_schema: dict[str, Any],
        code: str,
        test_code: str,
        created_by: str = "manager",
    ) -> dict[str, Any]:
        """Tier 2: Static AST scan + sandbox test verification + owner approval gate."""
        clean_name = re.sub(r"[^a-zA-Z0-9_]+", "_", (name or "").strip().lower()).strip("_")
        if not clean_name:
            return {"accepted": False, "error": "Invalid tool name."}

        ast_ok, ast_msg = validate_tool_ast(code)
        if not ast_ok:
            self.audit.log_event(
                event_type="tool_rejected_ast",
                actor=created_by,
                severity="warning",
                details={"tool_name": clean_name, "reason": ast_msg},
            )
            return {"accepted": False, "error": ast_msg}

        combined_test = f"{code.rstrip()}\n\n{test_code.rstrip()}\nprint('__TOOL_TEST_OK__')"
        py_res = await self.python_runner.execute(combined_test, agent_name=created_by)
        if not py_res.success or "__TOOL_TEST_OK__" not in (py_res.stdout or ""):
            err = py_res.blocked_reason or py_res.stderr or "Sandbox unit tests failed."
            self.audit.log_event(
                event_type="tool_rejected_sandbox",
                actor=created_by,
                severity="warning",
                details={"tool_name": clean_name, "error": err[:300]},
            )
            return {"accepted": False, "error": f"Sandbox verification failed: {err[:400]}"}

        tool_id = f"tool_{uuid.uuid4().hex[:8]}"
        now = _now_iso()
        req = self.permissions.create_approval_request(
            task_id="self_improvement",
            agent_name=created_by,
            operation_type="change_account_settings",
            description=(
                f"Activate agent-created Python tool `{clean_name}` ({description[:120]}). "
                "Passed static AST check and isolated sandbox tests."
            ),
            payload={"tool_id": tool_id, "name": clean_name},
        )
        self.db.execute(
            """
            INSERT INTO generated_tools (
                tool_id, name, description, parameters_schema_json, code, test_code,
                created_by, status, approval_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?, ?)
            ON CONFLICT(name) DO UPDATE SET
                tool_id = excluded.tool_id,
                description = excluded.description,
                parameters_schema_json = excluded.parameters_schema_json,
                code = excluded.code,
                test_code = excluded.test_code,
                created_by = excluded.created_by,
                status = 'pending_approval',
                approval_id = excluded.approval_id,
                updated_at = excluded.updated_at;
            """,
            (
                tool_id,
                clean_name,
                description.strip(),
                json.dumps(parameters_schema or {"type": "object", "properties": {}}),
                code,
                test_code,
                created_by,
                req.approval_id,
                now,
                now,
            ),
        )
        self.audit.log_event(
            event_type="tool_staged_for_approval",
            actor=created_by,
            severity="info",
            details={"tool_id": tool_id, "name": clean_name, "approval_id": req.approval_id},
        )
        return {
            "accepted": True,
            "tool_id": tool_id,
            "name": clean_name,
            "approval_id": req.approval_id,
            "status": "pending_approval",
            "sandbox_stdout": (py_res.stdout or "").strip()[:300],
        }

    def _build_sandbox_binding(self, row: dict[str, Any]) -> ToolBinding:
        code_src = str(row["code"])
        name = str(row["name"])
        desc = str(row["description"])
        schema = json.loads(row["parameters_schema_json"] or '{"type":"object","properties":{}}')

        async def _sandboxed_handler(args: dict[str, Any], ctx: ExecutionContext) -> str:
            payload_json = json.dumps(args or {})
            script = (
                "import json\n"
                f"{code_src}\n"
                f"_args = json.loads({payload_json!r})\n"
                "_out = run(_args)\n"
                "print(json.dumps(_out) if isinstance(_out, (dict, list)) else str(_out))\n"
            )
            res = await self.python_runner.execute(
                script,
                agent_name=ctx.call_stack[-1] if ctx.call_stack else "manager",
                task_id=ctx.task_id,
            )
            if not res.success:
                return f"ERROR: Custom tool '{name}' failed: {res.blocked_reason or res.stderr}"
            return (res.stdout or "").strip()

        return ToolBinding(
            definition=ToolDefinition(name=name, description=desc, parameters_schema=schema),
            handler=_sandboxed_handler,
        )

    def activate_approved_tool(
        self,
        tool_id: str,
        tool_registry: dict[str, ToolBinding],
        manager_permitted_names: set[str],
    ) -> tuple[bool, str]:
        """Re-verify AST, bind sandboxed handler into live tool_registry, and persist active status."""
        row = self.db.fetchone("SELECT * FROM generated_tools WHERE tool_id = ?", (tool_id,))
        if not row:
            return False, f"Generated tool '{tool_id}' not found."
        ast_ok, ast_msg = validate_tool_ast(row["code"])
        if not ast_ok:
            self.db.execute(
                "UPDATE generated_tools SET status='rejected', updated_at=? WHERE tool_id=?",
                (_now_iso(), tool_id),
            )
            return False, f"AST re-verification failed: {ast_msg}"

        binding = self._build_sandbox_binding(row)
        tool_registry[binding.definition.name] = binding
        manager_permitted_names.add(binding.definition.name)
        self.db.execute(
            "UPDATE generated_tools SET status='active', updated_at=? WHERE tool_id=?",
            (_now_iso(), tool_id),
        )
        self.audit.log_event(
            event_type="tool_activated",
            actor="owner_approval",
            severity="info",
            details={"tool_id": tool_id, "name": binding.definition.name},
        )
        return True, f"Activated sandboxed tool `{binding.definition.name}`."

    def reject_tool(self, tool_id: str) -> None:
        self.db.execute(
            "UPDATE generated_tools SET status='rejected', updated_at=? WHERE tool_id=?",
            (_now_iso(), tool_id),
        )
        self.audit.log_event(
            event_type="tool_rejected_by_owner",
            actor="owner_approval",
            severity="info",
            details={"tool_id": tool_id},
        )

    def load_active_generated_tools(
        self,
        tool_registry: dict[str, ToolBinding],
        manager_permitted_names: set[str],
    ) -> int:
        """Restore previously approved custom tools after restart."""
        rows = self.db.fetchall("SELECT * FROM generated_tools WHERE status = 'active'")
        loaded = 0
        for row in rows:
            ast_ok, _ = validate_tool_ast(row["code"])
            if not ast_ok:
                continue
            binding = self._build_sandbox_binding(row)
            tool_registry[binding.definition.name] = binding
            manager_permitted_names.add(binding.definition.name)
            loaded += 1
        return loaded

    def list_generated_tools(self) -> list[dict[str, Any]]:
        return self.db.fetchall(
            "SELECT tool_id, name, description, created_by, status, approval_id, updated_at "
            "FROM generated_tools ORDER BY updated_at DESC"
        )
