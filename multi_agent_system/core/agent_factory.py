"""Dynamic Agent Factory for objective analysis, proportional team assembly, and skill/tool equipping."""

from __future__ import annotations

import json
import re
from typing import Any

from multi_agent_system.core.agent_registry import AgentRegistry, AgentSpec, make_agent_id
from multi_agent_system.memory.cortex_memory import CortexMemoryEngine, slugify
from multi_agent_system.skills.skill_manager import SkillManager

# Least-privilege tool profiles by organisational department
DEPARTMENT_TOOL_PROFILES: dict[str, list[str]] = {
    "research": [
        "web_search",
        "fetch_webpage",
        "file_list",
        "file_read",
        "file_write",
        "load_skill",
        "memory_read",
        "memory_write",
        "mcp_search_tools",
        "mcp_call_tool",
        "connector_list",
        "connector_call",
        "send_agent_message",
        "box_status",
        "box_tool",
    ],
    "product_strategy": [
        "web_search",
        "fetch_webpage",
        "python_exec",
        "file_list",
        "file_read",
        "file_write",
        "load_skill",
        "memory_read",
        "memory_write",
        "connector_list",
        "connector_call",
        "send_agent_message",
        "request_approval",
    ],
    "engineering": [
        "python_exec",
        "shell_exec",
        "file_list",
        "file_read",
        "file_write",
        "load_skill",
        "memory_read",
        "memory_write",
        "mcp_search_tools",
        "mcp_list_tools",
        "mcp_call_tool",
        "connector_list",
        "connector_call",
        "send_agent_message",
        "box_status",
        "box_tool",
        "request_approval",
    ],
    "qa_security": [
        "python_exec",
        "shell_exec",
        "file_list",
        "file_read",
        "file_write",
        "load_skill",
        "memory_read",
        "memory_write",
        "mcp_search_tools",
        "mcp_call_tool",
        "send_agent_message",
        "request_approval",
    ],
    "operations": [
        "file_list",
        "file_read",
        "file_write",
        "load_skill",
        "memory_read",
        "memory_write",
        "connector_list",
        "connector_call",
        "send_agent_message",
    ],
}


# Domain blueprints used to size and compose teams proportionally
ROLE_TEMPLATES: list[dict[str, Any]] = [
    {
        "keywords": ["fintech", "market", "nigeria", "business", "competitor", "research", "startup", "saas"],
        "role": "Market & Competitor Intelligence Researcher",
        "department": "research",
        "responsibility": "Research target market dynamics, competitors, customer needs, and cite primary sources.",
    },
    {
        "keywords": ["nigeria", "fintech", "payment", "regulation", "cbn", "sec", "compliance", "kyc", "aml", "legal", "gdpr", "ndpc"],
        "role": "Financial & Regulatory Compliance Researcher",
        "department": "research",
        "responsibility": "Research licensing, CBN/SEC/NDPC regulations, KYC/AML tiers, and legal constraints.",
    },
    {
        "keywords": ["fintech", "business", "revenue", "pricing", "monetization", "financial", "startup", "product", "saas"],
        "role": "Product & Business Strategy Analyst",
        "department": "product_strategy",
        "responsibility": "Define MVP product requirements, user flows, pricing, unit economics, and commercial risks.",
    },
    {
        "keywords": ["build", "app", "application", "platform", "system", "software", "architect", "api", "backend", "database", "fintech"],
        "role": "Principal Software Architect",
        "department": "engineering",
        "responsibility": "Design system architecture, data schema, API contracts, payment rail integration, and scalability trade-offs.",
    },
    {
        "keywords": ["build", "app", "application", "backend", "api", "python", "code", "implement", "database", "fintech"],
        "role": "Backend & Integration Engineer",
        "department": "engineering",
        "responsibility": "Implement backend services, APIs, webhooks, idempotency, and automated unit/integration modules.",
    },
    {
        "keywords": ["security", "audit", "auth", "fintech", "payment", "encryption", "vulnerability", "build", "app"],
        "role": "Security Engineer & Auditor",
        "department": "qa_security",
        "responsibility": "Audit authentication, secret handling, injection defenses, compliance controls, and architectural risks.",
    },
    {
        "keywords": ["qa", "test", "testing", "quality", "build", "app", "application", "platform", "fintech", "software"],
        "role": "QA & Automated Testing Specialist",
        "department": "qa_security",
        "responsibility": "Design edge-case test matrices, write pytest suites, and verify reliability and performance.",
    },
]


class AgentFactory:
    """Creates specialised, least-privilege agents and assembles proportional teams."""

    def __init__(
        self,
        registry: AgentRegistry,
        skills: SkillManager,
        cortex_memory: CortexMemoryEngine,
    ) -> None:
        self.registry = registry
        self.skills = skills
        self.cortex = cortex_memory

    @staticmethod
    def estimate_complexity(objective: str) -> str:
        """Estimate whether an objective is simple, moderate, or complex_project."""
        text = (objective or "").lower()
        words = len(text.split())
        project_signals = sum(
            1
            for kw in (
                "build",
                "develop",
                "create",
                "launch",
                "fintech",
                "application",
                "platform",
                "architecture",
                "security",
                "compliance",
                "research",
                "business",
                "test",
                "qa",
            )
            if kw in text
        )
        if words <= 12 and project_signals <= 1:
            return "simple"
        if project_signals >= 3 or words >= 25:
            return "complex_project"
        return "moderate"

    def create_specialist(
        self,
        role: str,
        department: str,
        responsibility: str,
        objective: str,
        project_slug: str = "general",
        name: str | None = None,
        agent_id: str | None = None,
        extra_tools: list[str] | None = None,
        extra_skills: list[str] | None = None,
        custom_instructions: str | None = None,
    ) -> AgentSpec:
        """Create and persist one specialised agent equipped with role-matched skills & tools."""
        dept_aliases = {
            "qa": "qa_security",
            "security": "qa_security",
            "product": "product_strategy",
            "strategy": "product_strategy",
            "finance": "product_strategy",
        }
        normalized_dept = dept_aliases.get(department.lower().strip(), department.lower().strip())
        dept = normalized_dept if normalized_dept in DEPARTMENT_TOOL_PROFILES else "research"
        slug_proj = slugify(project_slug)
        raw_id = agent_id or f"{slug_proj[:16]}_{make_agent_id(role)[:26]}"
        aid = make_agent_id(raw_id)
        display_name = name or role

        recommended_skills = self.skills.recommend_skills_for_role(
            role=role, responsibility=responsibility, objective=objective, limit=4
        )
        if extra_skills:
            for s in extra_skills:
                if s not in recommended_skills:
                    recommended_skills.append(s)

        allowed_tools = list(DEPARTMENT_TOOL_PROFILES[dept])
        if extra_tools:
            for t in extra_tools:
                if t not in allowed_tools:
                    allowed_tools.append(t)

        instructions = custom_instructions or (
            f"You are {display_name}, serving as {role} (Department: {dept}) on project '{slug_proj}'.\n\n"
            f"Primary Responsibility:\n{responsibility}\n\n"
            f"Assigned Project Objective:\n{objective}\n\n"
            f"Reporting Line: You report directly to the Central Manager Agent (`manager`).\n"
            "Operating Rules:\n"
            "- Load your assigned SKILL.md skills with `load_skill` before specialized work.\n"
            "- Stay strictly within your domain; send findings, peer critiques, or escalations to `manager` or collaborators via `send_agent_message`.\n"
            "- Never rubber-stamp weak proposals: challenge assumptions with evidence.\n"
            "- Never fabricate citations, tool output, or test results."
        )

        spec = AgentSpec(
            agent_id=aid,
            name=display_name,
            role=role,
            department=dept,
            responsibility=responsibility,
            system_instructions=instructions,
            objective=objective,
            assigned_skills=recommended_skills,
            allowed_tools=allowed_tools,
            memory_scopes=[slug_proj, "decisions", "knowledge"],
            reports_to="manager",
            permissions={
                "max_steps": 6,
                "token_budget": 18000,
                "can_delegate": False,
                "can_send_external_without_approval": False,
            },
            project_slug=slug_proj,
            status="active",
        )
        saved = self.registry.create_or_update_agent(spec)
        self.cortex.append_agent_note(
            saved.agent_id,
            f"Role initialized: {saved.role} (skills={saved.assigned_skills}) for project `{slug_proj}`.",
        )
        return saved

    def assemble_team_for_objective(
        self,
        objective: str,
        project_slug: str | None = None,
        custom_roles: list[dict[str, str]] | None = None,
    ) -> list[AgentSpec]:
        """Analyze objective complexity and create a proportional, specialised agent team."""
        proj = slugify(project_slug or "_".join(re.findall(r"[a-zA-Z0-9]+", objective)[:4]) or "project")
        complexity = self.estimate_complexity(objective)

        if custom_roles:
            created: list[AgentSpec] = []
            for item in custom_roles:
                created.append(
                    self.create_specialist(
                        role=item["role"],
                        department=item.get("department", "research"),
                        responsibility=item.get("responsibility", objective),
                        objective=objective,
                        project_slug=proj,
                        name=item.get("name"),
                    )
                )
            return created

        if complexity == "simple":
            # Do not spawn unnecessary agents for trivial queries
            return []

        lowered = objective.lower()
        selected_templates: list[tuple[int, dict[str, Any]]] = []
        for tpl in ROLE_TEMPLATES:
            hits = sum(1 for kw in tpl["keywords"] if kw in lowered)
            if hits > 0:
                selected_templates.append((hits, tpl))

        selected_templates.sort(key=lambda pair: pair[0], reverse=True)
        max_agents = 7 if complexity == "complex_project" else 3
        chosen = [tpl for _, tpl in selected_templates[:max_agents]]
        if not chosen:
            chosen = [ROLE_TEMPLATES[0], ROLE_TEMPLATES[2]]

        # Specialize Nigerian fintech naming/focus when relevant
        is_nigeria = "nigeria" in lowered or "naira" in lowered or "cbn" in lowered
        team: list[AgentSpec] = []
        for tpl in chosen:
            role_title = tpl["role"]
            resp = tpl["responsibility"]
            if is_nigeria and "Market" in role_title:
                role_title = "Nigerian Market & Competitor Intelligence Researcher"
                resp = f"Analyze Nigerian market adoption, local competitors, NGN pricing, and user behavior for: {objective}"
            elif is_nigeria and "Regulatory" in role_title:
                role_title = "Nigerian Financial Regulations Researcher (CBN/SEC/NDPC)"
                resp = f"Verify CBN licensing, SEC rules, NDPC data protection, and tiered KYC/AML requirements for: {objective}"
            elif is_nigeria and "Backend" in role_title:
                role_title = "Backend & Nigerian Payment Rails Engineer"
                resp = f"Design and implement backend APIs, Paystack/Flutterwave/NIP webhooks, idempotency, and database persistence for: {objective}"

            spec = self.create_specialist(
                role=role_title,
                department=tpl["department"],
                responsibility=resp,
                objective=objective,
                project_slug=proj,
            )
            team.append(spec)

        roster_summary = ", ".join(f"{a.role} (`{a.agent_id}`)" for a in team)
        self.cortex.update_project_memory(
            proj,
            "Assembled Team",
            f"Objective: {objective[:180]} | Team ({len(team)} specialists): {roster_summary}",
            title=proj.replace("-", " ").title(),
        )
        return team
