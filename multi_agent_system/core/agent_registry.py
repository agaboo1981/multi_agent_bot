"""Persistent Dynamic Agent Registry backed by SQLite."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from multi_agent_system.memory.database import DatabaseManager


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def make_agent_id(name_or_role: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_]+", "_", name_or_role.strip().lower()).strip("_")
    return slug[:48] or "specialist"


@dataclass
class AgentSpec:
    """Complete organisational specification for a dynamically created specialist agent."""

    agent_id: str
    name: str
    role: str
    department: str
    responsibility: str
    system_instructions: str
    objective: str = ""
    assigned_skills: list[str] = field(default_factory=list)
    allowed_tools: list[str] = field(default_factory=list)
    memory_scopes: list[str] = field(default_factory=list)
    reports_to: str = "manager"
    permissions: dict[str, Any] = field(
        default_factory=lambda: {"max_steps": 6, "token_budget": 15000, "can_delegate": False}
    )
    project_slug: str = "general"
    status: str = "active"  # active | idle | retired
    provider: str = "auto"
    model: str = "auto"
    created_at: str = ""
    updated_at: str = ""


class AgentRegistry:
    """Manages persistent creation, modification, retirement, and lookup of specialist agents."""

    def __init__(self, db: DatabaseManager) -> None:
        self.db = db

    def _row_to_spec(self, row: dict[str, Any]) -> AgentSpec:
        return AgentSpec(
            agent_id=row["agent_id"],
            name=row["name"],
            role=row["role"],
            department=row["department"],
            responsibility=row["responsibility"],
            system_instructions=row["system_instructions"],
            objective=row["objective"],
            assigned_skills=json.loads(row["assigned_skills_json"] or "[]"),
            allowed_tools=json.loads(row["allowed_tools_json"] or "[]"),
            memory_scopes=json.loads(row["memory_scopes_json"] or "[]"),
            reports_to=row["reports_to"],
            permissions=json.loads(row["permissions_json"] or "{}"),
            project_slug=row["project_slug"],
            status=row["status"],
            provider=row["provider"],
            model=row["model"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    def create_or_update_agent(self, spec: AgentSpec) -> AgentSpec:
        """Persist a new specialist agent (or update an existing one)."""
        now = _now_iso()
        spec.agent_id = make_agent_id(spec.agent_id)
        if spec.agent_id == "manager":
            raise ValueError("Agent ID 'manager' is reserved for the Central Manager Agent.")
        if not spec.created_at:
            spec.created_at = now
        spec.updated_at = now

        self.db.execute(
            """
            INSERT INTO dynamic_agents (
                agent_id, name, role, department, responsibility, system_instructions,
                objective, assigned_skills_json, allowed_tools_json, memory_scopes_json,
                reports_to, permissions_json, project_slug, status, provider, model,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(agent_id) DO UPDATE SET
                name = excluded.name,
                role = excluded.role,
                department = excluded.department,
                responsibility = excluded.responsibility,
                system_instructions = excluded.system_instructions,
                objective = excluded.objective,
                assigned_skills_json = excluded.assigned_skills_json,
                allowed_tools_json = excluded.allowed_tools_json,
                memory_scopes_json = excluded.memory_scopes_json,
                reports_to = excluded.reports_to,
                permissions_json = excluded.permissions_json,
                project_slug = excluded.project_slug,
                status = excluded.status,
                provider = excluded.provider,
                model = excluded.model,
                updated_at = excluded.updated_at;
            """,
            (
                spec.agent_id,
                spec.name,
                spec.role,
                spec.department,
                spec.responsibility,
                spec.system_instructions,
                spec.objective,
                json.dumps(spec.assigned_skills),
                json.dumps(spec.allowed_tools),
                json.dumps(spec.memory_scopes),
                spec.reports_to,
                json.dumps(spec.permissions),
                spec.project_slug,
                spec.status,
                spec.provider,
                spec.model,
                spec.created_at,
                spec.updated_at,
            ),
        )
        self.db.checkpoint()
        return spec

    def get_agent(self, agent_id: str) -> AgentSpec | None:
        row = self.db.fetchone(
            "SELECT * FROM dynamic_agents WHERE agent_id = ?",
            (make_agent_id(agent_id),),
        )
        return self._row_to_spec(row) if row else None

    def list_agents(
        self,
        project_slug: str | None = None,
        status: str | None = None,
    ) -> list[AgentSpec]:
        clauses: list[str] = []
        params: list[Any] = []
        if project_slug:
            clauses.append("project_slug = ?")
            params.append(project_slug)
        if status:
            clauses.append("status = ?")
            params.append(status)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        rows = self.db.fetchall(
            f"SELECT * FROM dynamic_agents {where} ORDER BY created_at ASC",
            tuple(params),
        )
        return [self._row_to_spec(r) for r in rows]

    def set_status(self, agent_id: str, status: str) -> AgentSpec | None:
        spec = self.get_agent(agent_id)
        if not spec:
            return None
        spec.status = status
        return self.create_or_update_agent(spec)

    def retire_agent(self, agent_id: str) -> AgentSpec | None:
        return self.set_status(agent_id, "retired")

    def reactivate_agent(self, agent_id: str) -> AgentSpec | None:
        return self.set_status(agent_id, "active")

    def modify_agent(
        self,
        agent_id: str,
        instructions: str | None = None,
        responsibility: str | None = None,
        add_skills: list[str] | None = None,
        remove_skills: list[str] | None = None,
        grant_tools: list[str] | None = None,
        revoke_tools: list[str] | None = None,
    ) -> AgentSpec | None:
        spec = self.get_agent(agent_id)
        if not spec:
            return None
        if instructions is not None:
            spec.system_instructions = instructions
        if responsibility is not None:
            spec.responsibility = responsibility
        if add_skills:
            for sk in add_skills:
                if sk not in spec.assigned_skills:
                    spec.assigned_skills.append(sk)
        if remove_skills:
            spec.assigned_skills = [s for s in spec.assigned_skills if s not in remove_skills]
        if grant_tools:
            for tl in grant_tools:
                if tl not in spec.allowed_tools:
                    spec.allowed_tools.append(tl)
        if revoke_tools:
            spec.allowed_tools = [t for t in spec.allowed_tools if t not in revoke_tools]
        return self.create_or_update_agent(spec)
