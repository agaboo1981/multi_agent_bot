"""WorkBuddy-inspired Team of Experts engine: declarative packages, strict validation, Hub-and-Spoke SOP workflows, fast-path routing, and discovery."""

from __future__ import annotations

import asyncio
import json
import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable

from multi_agent_system.agents.base_agent import AgentExecutionResult, ExecutionContext
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.agent_factory import DEPARTMENT_TOOL_PROFILES
from multi_agent_system.core.agent_registry import AgentRegistry, AgentSpec, make_agent_id
from multi_agent_system.core.collaboration import CollaborationEngine
from multi_agent_system.memory.cortex_memory import slugify
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.providers.base import TokenUsage
from multi_agent_system.skills.skill_manager import SkillManager

VALID_CATEGORY_IDS: tuple[str, ...] = (
    "01-ProductDesign",
    "02-Engineering",
    "03-GameSpatial",
    "04-DataAI",
    "05-MarketingGrowth",
    "06-ContentCreative",
    "07-SalesCommerce",
    "08-FinanceInvestment",
    "09-OperationsHR",
    "10-ProjectQuality",
    "11-SecurityCompliance",
    "12-IndustryConsultant",
)

VALID_CATEGORY_SET = set(VALID_CATEGORY_IDS)
KEBAB_RE = re.compile(r"^[a-z0-9][a-z0-9-]*[a-z0-9]$")

HUB_AND_SPOKE_IRON_LAWS = (
    "## Hub-and-Spoke Team Collaboration Iron Laws\n"
    "1. Only the Team Lead initializes, activates, and coordinates the team.\n"
    "2. Each specialist executes independently within their domain; the Lead NEVER ghostwrites specialist output.\n"
    "3. All cross-member information flows strictly through the Team Lead (no direct member-to-member bypassing).\n"
    "4. Downstream phases receive full verbatim prior-phase outputs; decisions must cite member evidence."
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _has_todo(value: str) -> bool:
    return "[TODO" in (value or "").upper()


@dataclass
class ExpertMemberSpec:
    """Definition of a single Lead or Specialist Member inside an Expert Team package."""

    member_id: str
    name: str
    profession: str
    role: str = "member"  # "lead" | "member"
    department: str = "research"
    responsibility: str = ""
    specialties: list[str] = field(default_factory=list)
    typical_queries: list[str] = field(default_factory=list)
    output_template: str = ""
    system_prompt: str = ""
    skills: list[str] = field(default_factory=list)
    max_steps: int = 6

    def to_dict(self) -> dict[str, Any]:
        return {
            "member_id": self.member_id,
            "name": self.name,
            "profession": self.profession,
            "role": self.role,
            "department": self.department,
            "responsibility": self.responsibility,
            "specialties": list(self.specialties),
            "typical_queries": list(self.typical_queries),
            "output_template": self.output_template,
            "system_prompt": self.system_prompt,
            "skills": list(self.skills),
            "max_steps": self.max_steps,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "ExpertMemberSpec":
        return cls(
            member_id=str(data.get("member_id") or data.get("id") or "").strip(),
            name=str(data.get("name") or "").strip(),
            profession=str(data.get("profession") or "").strip(),
            role=str(data.get("role") or "member").strip().lower(),
            department=str(data.get("department") or "research").strip().lower(),
            responsibility=str(data.get("responsibility") or "").strip(),
            specialties=[str(x) for x in (data.get("specialties") or [])],
            typical_queries=[str(x) for x in (data.get("typical_queries") or [])],
            output_template=str(data.get("output_template") or "").strip(),
            system_prompt=str(data.get("system_prompt") or "").strip(),
            skills=[str(x) for x in (data.get("skills") or [])],
            max_steps=int(data.get("max_steps") or 6),
        )


@dataclass
class WorkflowPhase:
    """One execution phase inside a multi-phase SOP workflow."""

    phase_id: str
    name: str
    mode: str = "parallel"  # "parallel" | "serial"
    members: list[str] = field(default_factory=list)
    instruction_template: str = ""
    input_from_phases: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "phase_id": self.phase_id,
            "name": self.name,
            "mode": self.mode,
            "members": list(self.members),
            "instruction_template": self.instruction_template,
            "input_from_phases": list(self.input_from_phases),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "WorkflowPhase":
        return cls(
            phase_id=str(data.get("phase_id") or "").strip(),
            name=str(data.get("name") or "").strip(),
            mode=str(data.get("mode") or "parallel").strip().lower(),
            members=[str(x).strip() for x in (data.get("members") or []) if str(x).strip()],
            instruction_template=str(data.get("instruction_template") or "").strip(),
            input_from_phases=[
                str(x).strip() for x in (data.get("input_from_phases") or []) if str(x).strip()
            ],
        )


@dataclass
class ExpertWorkflowSpec:
    """Named multi-phase SOP workflow owned by an Expert Team."""

    workflow_id: str
    name: str
    description: str
    trigger_keywords: list[str] = field(default_factory=list)
    phases: list[WorkflowPhase] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "workflow_id": self.workflow_id,
            "name": self.name,
            "description": self.description,
            "trigger_keywords": list(self.trigger_keywords),
            "phases": [p.to_dict() for p in self.phases],
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "ExpertWorkflowSpec":
        return cls(
            workflow_id=str(data.get("workflow_id") or "").strip(),
            name=str(data.get("name") or "").strip(),
            description=str(data.get("description") or "").strip(),
            trigger_keywords=[str(x) for x in (data.get("trigger_keywords") or [])],
            phases=[WorkflowPhase.from_dict(p) for p in (data.get("phases") or [])],
        )


@dataclass
class DirectRouteRule:
    """Single-agent fast-path rule for narrow single-dimension questions."""

    member_id: str
    keywords: list[str] = field(default_factory=list)
    description: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "member_id": self.member_id,
            "keywords": list(self.keywords),
            "description": self.description,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "DirectRouteRule":
        return cls(
            member_id=str(data.get("member_id") or "").strip(),
            keywords=[str(x) for x in (data.get("keywords") or [])],
            description=str(data.get("description") or "").strip(),
        )


@dataclass
class ExpertTeamPackage:
    """Complete declarative Team of Experts package (WorkBuddy v2.0 inspired)."""

    team_id: str
    version: str
    display_name: str
    profession: str
    description: str
    category_id: str
    tags: list[str]
    quick_prompts: list[str]
    default_init_prompt: str
    lead_agent_id: str
    members: list[ExpertMemberSpec]
    workflows: list[ExpertWorkflowSpec]
    direct_routes: list[DirectRouteRule] = field(default_factory=list)
    source: str = "builtin"

    def get_member(self, member_id: str) -> ExpertMemberSpec | None:
        for m in self.members:
            if m.member_id == member_id:
                return m
        return None

    def get_lead(self) -> ExpertMemberSpec | None:
        for m in self.members:
            if m.role == "lead":
                return m
        return None

    def to_dict(self) -> dict[str, Any]:
        return {
            "team_id": self.team_id,
            "version": self.version,
            "display_name": self.display_name,
            "profession": self.profession,
            "description": self.description,
            "category_id": self.category_id,
            "tags": list(self.tags),
            "quick_prompts": list(self.quick_prompts),
            "default_init_prompt": self.default_init_prompt,
            "lead_agent_id": self.lead_agent_id,
            "members": [m.to_dict() for m in self.members],
            "workflows": [w.to_dict() for w in self.workflows],
            "direct_routes": [r.to_dict() for r in self.direct_routes],
            "source": self.source,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "ExpertTeamPackage":
        return cls(
            team_id=str(data.get("team_id") or data.get("name") or "").strip(),
            version=str(data.get("version") or "1.0.0").strip(),
            display_name=str(data.get("display_name") or "").strip(),
            profession=str(data.get("profession") or "").strip(),
            description=str(data.get("description") or "").strip(),
            category_id=str(data.get("category_id") or "").strip(),
            tags=[str(x) for x in (data.get("tags") or [])],
            quick_prompts=[str(x) for x in (data.get("quick_prompts") or [])],
            default_init_prompt=str(data.get("default_init_prompt") or "").strip(),
            lead_agent_id=str(data.get("lead_agent_id") or "").strip(),
            members=[ExpertMemberSpec.from_dict(m) for m in (data.get("members") or [])],
            workflows=[ExpertWorkflowSpec.from_dict(w) for w in (data.get("workflows") or [])],
            direct_routes=[DirectRouteRule.from_dict(r) for r in (data.get("direct_routes") or [])],
            source=str(data.get("source") or "custom").strip(),
        )


@dataclass
class ValidationReport:
    """Validation outcome for an ExpertTeamPackage."""

    valid: bool
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


@dataclass
class TeamRunResult:
    """Structured result of running an Expert Team workflow or fast-path."""

    run_id: str
    team_id: str
    workflow_id: str
    fast_path_member: str | None
    project_slug: str
    success: bool
    phases: list[dict[str, Any]] = field(default_factory=list)
    final_summary: str = ""
    total_tokens: int = 0
    errors: list[str] = field(default_factory=list)


def validate_expert_team_package(pkg: ExpertTeamPackage) -> ValidationReport:
    """Strictly validate an ExpertTeamPackage against WorkBuddy Team of Experts rules."""
    errors: list[str] = []
    warnings: list[str] = []

    if not pkg.team_id or not KEBAB_RE.match(pkg.team_id):
        errors.append(f"team_id '{pkg.team_id}' must be kebab-case (at least 2 chars).")

    if not pkg.lead_agent_id or not KEBAB_RE.match(pkg.lead_agent_id):
        errors.append(f"lead_agent_id '{pkg.lead_agent_id}' must be kebab-case.")
    elif pkg.lead_agent_id == "team-lead":
        errors.append("lead_agent_id must not be generic 'team-lead'; prefix it with the team name.")

    if pkg.category_id not in VALID_CATEGORY_SET:
        errors.append(f"Invalid category_id '{pkg.category_id}'. Must be one of {sorted(VALID_CATEGORY_SET)}.")

    if len(pkg.tags) != 3:
        errors.append(f"tags must contain exactly 3 items, got {len(pkg.tags)}.")

    if len(pkg.quick_prompts) != 3:
        errors.append(f"quick_prompts must contain exactly 3 items, got {len(pkg.quick_prompts)}.")
    elif pkg.default_init_prompt != pkg.quick_prompts[0]:
        errors.append("default_init_prompt must equal quick_prompts[0].")

    for field_name, val in (
        ("display_name", pkg.display_name),
        ("profession", pkg.profession),
        ("description", pkg.description),
        ("default_init_prompt", pkg.default_init_prompt),
    ):
        if not val.strip():
            errors.append(f"{field_name} cannot be empty.")
        elif _has_todo(val):
            errors.append(f"{field_name} still contains a [TODO] placeholder.")

    if pkg.display_name and pkg.profession and pkg.display_name != pkg.profession:
        warnings.append("For Team packages, profession is recommended to match display_name.")

    for idx, t in enumerate(pkg.tags):
        if not t.strip() or _has_todo(t):
            errors.append(f"tags[{idx}] is empty or contains [TODO].")
    for idx, qp in enumerate(pkg.quick_prompts):
        if not qp.strip() or _has_todo(qp):
            errors.append(f"quick_prompts[{idx}] is empty or contains [TODO].")

    leads = [m for m in pkg.members if m.role == "lead"]
    workers = [m for m in pkg.members if m.role == "member"]
    other_roles = [m for m in pkg.members if m.role not in ("lead", "member")]

    if other_roles:
        errors.append(
            "All members must have role 'lead' or 'member'; found invalid roles: "
            + ", ".join(m.role for m in other_roles)
        )
    if len(leads) != 1:
        errors.append(f"Team must have exactly 1 lead member, found {len(leads)}.")
    elif leads[0].member_id != pkg.lead_agent_id:
        errors.append(
            f"Lead member_id '{leads[0].member_id}' must match lead_agent_id '{pkg.lead_agent_id}'."
        )

    if len(workers) < 1:
        errors.append("Team must have at least 1 non-lead specialist member.")

    seen_ids: set[str] = set()
    member_map: dict[str, ExpertMemberSpec] = {}
    for m in pkg.members:
        if not m.member_id or not KEBAB_RE.match(m.member_id):
            errors.append(f"Member ID '{m.member_id}' must be kebab-case.")
        if m.member_id in seen_ids:
            errors.append(f"Duplicate member_id '{m.member_id}'.")
        seen_ids.add(m.member_id)
        member_map[m.member_id] = m
        if not m.name.strip() or _has_todo(m.name):
            errors.append(f"Member '{m.member_id}' has empty or [TODO] name.")
        if not m.profession.strip() or _has_todo(m.profession):
            errors.append(f"Member '{m.member_id}' has empty or [TODO] profession.")
        if not m.system_prompt.strip() or _has_todo(m.system_prompt):
            errors.append(f"Member '{m.member_id}' has empty or [TODO] system_prompt.")

    if not pkg.workflows:
        errors.append("Team must define at least 1 ExpertWorkflowSpec.")

    seen_wf_ids: set[str] = set()
    for wf in pkg.workflows:
        if not wf.workflow_id or not KEBAB_RE.match(wf.workflow_id):
            errors.append(f"Workflow ID '{wf.workflow_id}' must be kebab-case.")
        if wf.workflow_id in seen_wf_ids:
            errors.append(f"Duplicate workflow_id '{wf.workflow_id}'.")
        seen_wf_ids.add(wf.workflow_id)
        if not wf.phases:
            errors.append(f"Workflow '{wf.workflow_id}' must have at least 1 phase.")

        seen_phase_ids: set[str] = set()
        for phase in wf.phases:
            if not phase.phase_id:
                errors.append(f"Workflow '{wf.workflow_id}' contains a phase without phase_id.")
            elif phase.phase_id in seen_phase_ids:
                errors.append(f"Workflow '{wf.workflow_id}' has duplicate phase_id '{phase.phase_id}'.")

            if phase.mode not in ("parallel", "serial"):
                errors.append(
                    f"Workflow '{wf.workflow_id}' phase '{phase.phase_id}' has invalid mode '{phase.mode}'."
                )
            if not phase.members:
                errors.append(
                    f"Workflow '{wf.workflow_id}' phase '{phase.phase_id}' must reference at least 1 member."
                )
            for mid in phase.members:
                spec = member_map.get(mid)
                if spec is None:
                    errors.append(
                        f"Workflow '{wf.workflow_id}' phase '{phase.phase_id}' references unknown member '{mid}'."
                    )
                elif spec.role == "lead":
                    errors.append(
                        f"Red Line violation: workflow '{wf.workflow_id}' phase '{phase.phase_id}' "
                        f"attempts to spawn lead '{mid}' as a worker."
                    )

            for dep in phase.input_from_phases:
                if dep not in seen_phase_ids:
                    errors.append(
                        f"Workflow '{wf.workflow_id}' phase '{phase.phase_id}' references "
                        f"input_from_phases '{dep}' which is not an earlier phase."
                    )
            if phase.phase_id:
                seen_phase_ids.add(phase.phase_id)

    for rule in pkg.direct_routes:
        spec = member_map.get(rule.member_id)
        if spec is None:
            errors.append(f"DirectRouteRule references unknown member '{rule.member_id}'.")
        elif spec.role == "lead":
            errors.append(f"DirectRouteRule cannot route directly to lead '{rule.member_id}'.")

    return ValidationReport(valid=len(errors) == 0, errors=errors, warnings=warnings)


def _render_agent_md(member: ExpertMemberSpec) -> str:
    """Serialize an ExpertMemberSpec to WorkBuddy-compatible agents/{id}.md (YAML frontmatter + body)."""
    skills_line = f"skills: [{', '.join(member.skills)}]\n" if member.skills else ""
    frontmatter = (
        "---\n"
        f"name: {member.member_id}\n"
        f"description: {member.responsibility or member.profession}\n"
        f"displayName:\n"
        f"  en: \"{member.name}\"\n"
        f"profession:\n"
        f"  en: \"{member.profession}\"\n"
        f"role: {member.role}\n"
        f"department: {member.department}\n"
        f"{skills_line}"
        f"maxSteps: {member.max_steps}\n"
        "---\n\n"
    )
    specialties_md = "\n".join(f"- {s}" for s in member.specialties) or "- Domain specialist"
    queries_md = "\n".join(f"- {q}" for q in member.typical_queries) or "- General domain task"
    body = (
        f"# {member.profession} - {member.name}\n\n"
        f"{member.system_prompt}\n\n"
        f"## Specialties\n{specialties_md}\n\n"
        f"## Typical Queries\n{queries_md}\n\n"
        f"## Output Template\n{member.output_template or 'Structured Markdown summary with cited evidence.'}\n"
    )
    return frontmatter + body


def _parse_agent_md(md_path: Path) -> tuple[dict[str, Any], str]:
    """Parse simple YAML frontmatter and Markdown body from an agents/*.md file."""
    text = md_path.read_text(encoding="utf-8")
    meta: dict[str, Any] = {}
    body = text
    match = re.match(r"^---\r?\n(.*?)\r?\n---\r?\n?", text, re.DOTALL)
    if match:
        fm_text = match.group(1)
        body = text[match.end() :]
        current_parent: str | None = None
        for raw_line in fm_text.splitlines():
            if not raw_line.strip() or raw_line.strip().startswith("#"):
                continue
            if raw_line.startswith((" ", "\t")) and current_parent and ":" in raw_line:
                sub_k, _, sub_v = raw_line.strip().partition(":")
                if isinstance(meta.get(current_parent), dict):
                    meta[current_parent][sub_k.strip()] = sub_v.strip().strip('"').strip("'")
                continue
            if ":" in raw_line:
                k, _, v = raw_line.partition(":")
                k = k.strip()
                v = v.strip()
                if not v:
                    meta[k] = {}
                    current_parent = k
                else:
                    current_parent = None
                    if v.startswith("[") and v.endswith("]"):
                        items = [x.strip().strip('"').strip("'") for x in v[1:-1].split(",") if x.strip()]
                        meta[k] = items
                    else:
                        meta[k] = v.strip('"').strip("'")
    return meta, body.strip()


def save_team_package_to_dir(pkg: ExpertTeamPackage, target_dir: Path) -> Path:
    """Export an ExpertTeamPackage as a WorkBuddy-compatible directory package."""
    report = validate_expert_team_package(pkg)
    if not report.valid:
        raise ValueError("Cannot export invalid ExpertTeamPackage: " + "; ".join(report.errors))

    target_dir = Path(target_dir)
    plugin_dir = target_dir / ".codebuddy-plugin"
    agents_dir = target_dir / "agents"
    plugin_dir.mkdir(parents=True, exist_ok=True)
    agents_dir.mkdir(parents=True, exist_ok=True)

    worker_ids = [m.member_id for m in pkg.members if m.role == "member"]
    plugin_manifest = {
        "name": pkg.team_id,
        "version": pkg.version,
        "description": pkg.description,
        "expertType": "team",
        "agentName": pkg.lead_agent_id,
        "teamInfo": {
            "leadAgent": pkg.lead_agent_id,
            "memberAgents": worker_ids,
        },
        "agents": [f"./agents/{m.member_id}.md" for m in pkg.members],
        "displayName": {"en": pkg.display_name},
        "profession": {"en": pkg.profession},
        "displayDescription": {"en": pkg.description},
        "categoryId": pkg.category_id,
        "defaultInitPrompt": {"en": pkg.default_init_prompt},
        "plugin": pkg.team_id,
        "tags": [{"en": t} for t in pkg.tags],
        "quickPrompts": [{"en": q} for q in pkg.quick_prompts],
        "members": [
            {
                "id": m.member_id,
                "displayName": {"en": m.name},
                "profession": {"en": m.profession},
                "role": m.role,
                "department": m.department,
                "responsibility": m.responsibility,
                "specialties": m.specialties,
                "typicalQueries": m.typical_queries,
                "outputTemplate": m.output_template,
                "skills": m.skills,
                "maxSteps": m.max_steps,
            }
            for m in pkg.members
        ],
        "workflows": [w.to_dict() for w in pkg.workflows],
        "directRoutes": [r.to_dict() for r in pkg.direct_routes],
        "source": pkg.source,
    }
    (plugin_dir / "plugin.json").write_text(
        json.dumps(plugin_manifest, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    (target_dir / "settings.json").write_text(
        json.dumps({"agent": pkg.lead_agent_id}, indent=2), encoding="utf-8"
    )
    for m in pkg.members:
        (agents_dir / f"{m.member_id}.md").write_text(_render_agent_md(m), encoding="utf-8")
    return target_dir


def _extract_en(value: Any) -> str:
    if isinstance(value, dict):
        return str(value.get("en") or value.get("zh") or "").strip()
    return str(value or "").strip()


def load_team_package_from_dir(pkg_dir: Path) -> ExpertTeamPackage:
    """Load a WorkBuddy-compatible team package directory into an ExpertTeamPackage."""
    pkg_dir = Path(pkg_dir)
    plugin_file = pkg_dir / ".codebuddy-plugin" / "plugin.json"
    if not plugin_file.exists():
        plugin_file = pkg_dir / "team.json"
    if not plugin_file.exists():
        raise FileNotFoundError(f"No .codebuddy-plugin/plugin.json or team.json in {pkg_dir}")

    raw = json.loads(plugin_file.read_text(encoding="utf-8"))
    if "team_id" in raw and "members" in raw and isinstance(raw["members"], list) and raw["members"] and "member_id" in raw["members"][0]:
        return ExpertTeamPackage.from_dict(raw)

    team_id = str(raw.get("name") or pkg_dir.name).strip()
    team_info = raw.get("teamInfo") or {}
    lead_id = str(team_info.get("leadAgent") or raw.get("agentName") or "").strip()

    members: list[ExpertMemberSpec] = []
    for m_entry in raw.get("members") or []:
        mid = str(m_entry.get("id") or m_entry.get("member_id") or "").strip()
        md_file = pkg_dir / "agents" / f"{mid}.md"
        meta: dict[str, Any] = {}
        body = ""
        if md_file.exists():
            meta, body = _parse_agent_md(md_file)
        # Extract primary prompt paragraph(s) before ## Specialties if present
        sys_prompt = body
        if "## Specialties" in body:
            sys_prompt = body.split("## Specialties", 1)[0].strip()
            # strip leading H1 title if it matches our serialized format
            lines = sys_prompt.splitlines()
            if lines and lines[0].startswith("# "):
                sys_prompt = "\n".join(lines[1:]).strip()

        members.append(
            ExpertMemberSpec(
                member_id=mid,
                name=_extract_en(m_entry.get("displayName") or meta.get("displayName") or mid),
                profession=_extract_en(m_entry.get("profession") or meta.get("profession") or mid),
                role=str(m_entry.get("role") or meta.get("role") or ("lead" if mid == lead_id else "member")),
                department=str(m_entry.get("department") or meta.get("department") or "research"),
                responsibility=str(m_entry.get("responsibility") or meta.get("description") or ""),
                specialties=[str(x) for x in (m_entry.get("specialties") or [])],
                typical_queries=[str(x) for x in (m_entry.get("typicalQueries") or [])],
                output_template=str(m_entry.get("outputTemplate") or ""),
                system_prompt=sys_prompt or str(m_entry.get("responsibility") or mid),
                skills=[str(x) for x in (m_entry.get("skills") or meta.get("skills") or [])],
                max_steps=int(m_entry.get("maxSteps") or meta.get("maxSteps") or 6),
            )
        )

    workflows = [ExpertWorkflowSpec.from_dict(w) for w in (raw.get("workflows") or [])]
    if not workflows:
        worker_ids = [m.member_id for m in members if m.role == "member"]
        if worker_ids:
            workflows = [
                ExpertWorkflowSpec(
                    workflow_id="default-sop",
                    name="Standard Team SOP",
                    description="Default collaborative workflow.",
                    trigger_keywords=[],
                    phases=[
                        WorkflowPhase(
                            phase_id="phase-1",
                            name="Specialist Execution",
                            mode="parallel",
                            members=worker_ids,
                            instruction_template="Analyze and execute the objective from your specialist domain.",
                        )
                    ],
                )
            ]

    return ExpertTeamPackage(
        team_id=team_id,
        version=str(raw.get("version") or "1.0.0"),
        display_name=_extract_en(raw.get("displayName") or team_id),
        profession=_extract_en(raw.get("profession") or raw.get("displayName") or team_id),
        description=_extract_en(raw.get("displayDescription") or raw.get("description") or team_id),
        category_id=str(raw.get("categoryId") or "12-IndustryConsultant"),
        tags=[_extract_en(t) for t in (raw.get("tags") or [])],
        quick_prompts=[_extract_en(q) for q in (raw.get("quickPrompts") or [])],
        default_init_prompt=_extract_en(raw.get("defaultInitPrompt") or ""),
        lead_agent_id=lead_id,
        members=members,
        workflows=workflows,
        direct_routes=[DirectRouteRule.from_dict(r) for r in (raw.get("directRoutes") or [])],
        source=str(raw.get("source") or "disk"),
    )


def build_builtin_expert_teams() -> list[ExpertTeamPackage]:
    """Build the 5 curated WorkBuddy-style Teams of Experts."""
    software_company = ExpertTeamPackage(
        team_id="software-company",
        version="1.0.0",
        display_name="Software Company",
        profession="Software Company",
        description="Full-lifecycle software delivery team: PM defines specs, Architect designs systems, Engineer builds, QA verifies.",
        category_id="02-Engineering",
        tags=["Software Delivery", "Architecture", "QA Verification"],
        quick_prompts=[
            "Design and plan an MVP fintech payment API with PostgreSQL and webhook idempotency.",
            "Review our current backend architecture for scalability bottlenecks and test gaps.",
            "Write an API design and test plan for a Telegram webhook worker.",
        ],
        default_init_prompt="Design and plan an MVP fintech payment API with PostgreSQL and webhook idempotency.",
        lead_agent_id="software-company-lead",
        members=[
            ExpertMemberSpec(
                member_id="software-company-lead",
                name="Victor Vance",
                profession="Delivery Director",
                role="lead",
                department="engineering",
                responsibility="Orchestrate software delivery phases, relay specs between specialists, and assemble the final delivery package.",
                specialties=["Delivery orchestration", "Scope governance", "Executive synthesis"],
                typical_queries=["Coordinate full software delivery"],
                output_template="Executive Delivery Plan with Phase Decisions, Risks, and Next Actions",
                system_prompt="You are Victor Vance, Delivery Director of the Software Company Expert Team. You orchestrate specialists strictly via the Hub-and-Spoke SOP and synthesize verified member outputs into a cohesive delivery plan.",
                skills=["software_architecture", "product_requirements"],
                max_steps=8,
            ),
            ExpertMemberSpec(
                member_id="product-manager",
                name="Clara Chen",
                profession="Product Manager",
                role="member",
                department="product_strategy",
                responsibility="Clarify scope, user stories, acceptance criteria, and non-functional requirements.",
                specialties=["PRD authoring", "Acceptance criteria", "Scope prioritization"],
                typical_queries=["write PRD", "define user stories", "product requirements", "scope"],
                output_template="1. Problem & Users\n2. Functional Requirements\n3. Acceptance Criteria\n4. Out of Scope",
                system_prompt="You are Clara Chen, Product Manager. Turn ambiguous product goals into crisp requirements, user flows, and measurable acceptance criteria.",
                skills=["product_requirements"],
            ),
            ExpertMemberSpec(
                member_id="systems-architect",
                name="Marcus Reid",
                profession="Principal Architect",
                role="member",
                department="engineering",
                responsibility="Design system architecture, data models, API contracts, failure modes, and task breakdown.",
                specialties=["System design", "Data modeling", "API contracts", "Scalability"],
                typical_queries=["architecture", "schema design", "system design", "api contract"],
                output_template="1. Component Architecture\n2. Data Schema\n3. API Contracts\n4. Failure Modes & Trade-offs",
                system_prompt="You are Marcus Reid, Principal Systems Architect. Design concrete, production-grade architectures, schemas, and API boundaries with explicit trade-offs.",
                skills=["software_architecture", "backend_api_engineering"],
            ),
            ExpertMemberSpec(
                member_id="backend-engineer",
                name="Devon Cole",
                profession="Backend Engineer",
                role="member",
                department="engineering",
                responsibility="Produce concrete implementation plans, core code modules, error handling, and integration patterns.",
                specialties=["Python/Node backends", "REST & webhooks", "Idempotency", "Concurrency"],
                typical_queries=["implement endpoint", "write code", "webhook", "backend implementation"],
                output_template="1. Implementation Plan\n2. Core Code / Interfaces\n3. Error & Retry Handling",
                system_prompt="You are Devon Cole, Senior Backend Engineer. Deliver clean, production-ready implementation designs, code patterns, and edge-case handling.",
                skills=["backend_api_engineering"],
            ),
            ExpertMemberSpec(
                member_id="qa-auditor",
                name="Elena Rostova",
                profession="QA & Reliability Lead",
                role="member",
                department="qa_security",
                responsibility="Audit proposals for edge cases, race conditions, security flaws, and build test matrices.",
                specialties=["Edge-case testing", "Concurrency bugs", "Security checks", "Test plans"],
                typical_queries=["qa plan", "test cases", "code review", "find edge cases"],
                output_template="1. Critical Risks & Edge Cases\n2. Test Matrix\n3. Release Readiness Gate",
                system_prompt="You are Elena Rostova, QA & Reliability Lead. Assume every design has hidden failure modes; challenge assumptions and produce a rigorous verification plan.",
                skills=["test_driven_qa", "security_code_audit"],
            ),
        ],
        workflows=[
            ExpertWorkflowSpec(
                workflow_id="full-delivery",
                name="Full Software Delivery SOP",
                description="4-phase serial pipeline: PM -> Architect -> Backend Engineer -> QA Auditor.",
                trigger_keywords=["build", "mvp", "design and implement", "full", "fintech", "platform", "app", "system"],
                phases=[
                    WorkflowPhase(
                        phase_id="p1-requirements",
                        name="Requirements & Scope",
                        mode="serial",
                        members=["product-manager"],
                        instruction_template="Define requirements, user flows, constraints, and acceptance criteria for: {objective}",
                    ),
                    WorkflowPhase(
                        phase_id="p2-architecture",
                        name="System Architecture",
                        mode="serial",
                        members=["systems-architect"],
                        input_from_phases=["p1-requirements"],
                        instruction_template="Based on the Product Manager requirements, design the architecture, data schema, and API contracts for: {objective}",
                    ),
                    WorkflowPhase(
                        phase_id="p3-implementation",
                        name="Implementation Blueprint",
                        mode="serial",
                        members=["backend-engineer"],
                        input_from_phases=["p2-architecture"],
                        instruction_template="Based on the Architecture, provide the concrete implementation blueprint, module structure, and error handling for: {objective}",
                    ),
                    WorkflowPhase(
                        phase_id="p4-qa",
                        name="QA & Verification Gate",
                        mode="serial",
                        members=["qa-auditor"],
                        input_from_phases=["p1-requirements", "p2-architecture", "p3-implementation"],
                        instruction_template="Audit the requirements, architecture, and implementation blueprint for defects, edge cases, and test coverage.",
                    ),
                ],
            ),
            ExpertWorkflowSpec(
                workflow_id="rapid-review",
                name="Rapid Architecture & QA Review",
                description="Parallel fast review by Principal Architect and QA Auditor.",
                trigger_keywords=["review", "audit", "bottleneck", "scalability", "check"],
                phases=[
                    WorkflowPhase(
                        phase_id="p1-parallel-review",
                        name="Parallel Architecture & QA Review",
                        mode="parallel",
                        members=["systems-architect", "qa-auditor"],
                        instruction_template="Conduct a focused technical and reliability review of: {objective}",
                    ),
                ],
            ),
        ],
        direct_routes=[
            DirectRouteRule(
                member_id="product-manager",
                keywords=["prd", "user story", "acceptance criteria"],
                description="Single-dimension PRD or user story request",
            ),
            DirectRouteRule(
                member_id="systems-architect",
                keywords=["schema", "erd", "architecture diagram"],
                description="Single-dimension schema or architecture question",
            ),
            DirectRouteRule(
                member_id="qa-auditor",
                keywords=["test matrix", "pytest", "edge cases"],
                description="Single-dimension QA test case request",
            ),
        ],
        source="builtin",
    )

    deep_research_team = ExpertTeamPackage(
        team_id="deep-research-team",
        version="1.0.0",
        display_name="Deep Research Team",
        profession="Deep Research Team",
        description="Multi-source investigation team: parallel investigator and fact-verifier feed a cited synthesis report.",
        category_id="04-DataAI",
        tags=["Deep Research", "Fact Verification", "Cited Reports"],
        quick_prompts=[
            "Research the competitive landscape of AI agent orchestration frameworks in 2026.",
            "Investigate CBN open banking regulations and licensing tiers in Nigeria.",
            "Compare SQLite WAL vs Postgres for single-node AI agent memory systems.",
        ],
        default_init_prompt="Research the competitive landscape of AI agent orchestration frameworks in 2026.",
        lead_agent_id="deep-research-lead",
        members=[
            ExpertMemberSpec(
                member_id="deep-research-lead",
                name="Dr. Naomi Vance",
                profession="Research Editor",
                role="lead",
                department="research",
                responsibility="Frame research questions, coordinate parallel gathering & verification, and publish the final report.",
                specialties=["Research framing", "Source triangulation", "Editorial synthesis"],
                typical_queries=["Lead deep research"],
                output_template="Executive Brief, Findings Matrix, Contradictions & Unknowns, Citations",
                system_prompt="You are Dr. Naomi Vance, Research Editor. Govern evidence quality, separate verified facts from hypotheses, and synthesize specialist outputs.",
                skills=["competitive_research"],
                max_steps=8,
            ),
            ExpertMemberSpec(
                member_id="source-investigator",
                name="Liam Mercer",
                profession="Primary Source Investigator",
                role="member",
                department="research",
                responsibility="Gather primary sources, benchmarks, pricing, documentation, and competitor data.",
                specialties=["Web intelligence", "Primary docs", "Market mapping"],
                typical_queries=["find sources", "competitor list", "market data"],
                output_template="Source Log with URLs, Dates, and Raw Extracted Facts",
                system_prompt="You are Liam Mercer, Primary Source Investigator. Gather verifiable facts with explicit citations and report any unavailable data honestly.",
                skills=["competitive_research"],
            ),
            ExpertMemberSpec(
                member_id="fact-verifier",
                name="Sora Takahashi",
                profession="Fact & Methodology Verifier",
                role="member",
                department="research",
                responsibility="Cross-check claims, flag unsupported extrapolations, identify bias, and list residual unknowns.",
                specialties=["Fact checking", "Contradiction detection", "Gap analysis"],
                typical_queries=["verify claim", "fact check", "cross-check"],
                output_template="Claim Verification Table (Supported / Unverified / Contradicted) & Unknowns",
                system_prompt="You are Sora Takahashi, Fact & Methodology Verifier. Challenge unsupported claims, demand primary evidence, and surface contradictions.",
                skills=["competitive_research"],
            ),
            ExpertMemberSpec(
                member_id="synthesis-writer",
                name="Aria Sterling",
                profession="Synthesis Analyst",
                role="member",
                department="research",
                responsibility="Transform verified evidence into a structured, decision-ready analytical report.",
                specialties=["Technical writing", "Comparative matrices", "Executive briefs"],
                typical_queries=["summarize findings", "write report"],
                output_template="Structured Report with Comparison Table, Key Takeaways, and Citations",
                system_prompt="You are Aria Sterling, Synthesis Analyst. Distill verified facts and flagged caveats into a clear, actionable report without embellishing beyond evidence.",
                skills=["competitive_research"],
            ),
        ],
        workflows=[
            ExpertWorkflowSpec(
                workflow_id="deep-report",
                name="Multi-Source Deep Report SOP",
                description="Parallel investigation + verification followed by serial synthesis.",
                trigger_keywords=["research", "investigate", "compare", "landscape", "report", "study"],
                phases=[
                    WorkflowPhase(
                        phase_id="p1-gather-verify",
                        name="Parallel Investigation & Critical Audit",
                        mode="parallel",
                        members=["source-investigator", "fact-verifier"],
                        instruction_template="Investigate primary facts and identify verification criteria/unknowns for: {objective}",
                    ),
                    WorkflowPhase(
                        phase_id="p2-synthesize",
                        name="Verified Synthesis Report",
                        mode="serial",
                        members=["synthesis-writer"],
                        input_from_phases=["p1-gather-verify"],
                        instruction_template="Synthesize the investigator findings and verifier caveats into a cited decision report for: {objective}",
                    ),
                ],
            ),
        ],
        direct_routes=[
            DirectRouteRule(
                member_id="fact-verifier",
                keywords=["fact check", "verify this claim"],
                description="Quick claim verification",
            ),
        ],
        source="builtin",
    )

    product_strategy_team = ExpertTeamPackage(
        team_id="product-strategy-team",
        version="1.0.0",
        display_name="Product Strategy Team",
        profession="Product Strategy Team",
        description="Launch & strategy team: market intelligence, regulatory compliance, unit economics, and phased roadmap.",
        category_id="01-ProductDesign",
        tags=["Product Strategy", "Unit Economics", "Go-To-Market"],
        quick_prompts=[
            "Build a go-to-market and monetization strategy for a Nigerian SME invoicing & payment app.",
            "Evaluate pricing tiers and unit economics for an AI-powered developer assistant.",
            "Assess regulatory and compliance requirements for launching a cross-border wallet.",
        ],
        default_init_prompt="Build a go-to-market and monetization strategy for a Nigerian SME invoicing & payment app.",
        lead_agent_id="product-strategy-lead",
        members=[
            ExpertMemberSpec(
                member_id="product-strategy-lead",
                name="Maya Okafor",
                profession="Chief Product Officer",
                role="lead",
                department="product_strategy",
                responsibility="Coordinate market, compliance, and financial lenses into an executable launch strategy.",
                specialties=["Product strategy", "Launch sequencing", "Trade-off arbitration"],
                typical_queries=["Lead product strategy"],
                output_template="Strategic Decision Memo, Trade-offs, Launch Roadmap",
                system_prompt="You are Maya Okafor, Chief Product Officer. Synthesize market, regulatory, and unit-economic realities into a grounded strategy.",
                skills=["product_requirements"],
                max_steps=8,
            ),
            ExpertMemberSpec(
                member_id="market-analyst",
                name="Tunde Adeyemi",
                profession="Market & Competitor Analyst",
                role="member",
                department="research",
                responsibility="Analyze target customer segments, willingness to pay, incumbents, and differentiation.",
                specialties=["Market sizing", "Competitor teardown", "Positioning"],
                typical_queries=["market analysis", "competitors", "nigeria market"],
                output_template="Target Segment, Competitor Matrix, Differentiation Wedge",
                system_prompt="You are Tunde Adeyemi, Market & Competitor Analyst. Ground positioning in customer pain points and real competitive dynamics.",
                skills=["nigerian_market_analysis", "competitive_research"],
            ),
            ExpertMemberSpec(
                member_id="regulatory-advisor",
                name="Amaka Nwosu",
                profession="Regulatory & Compliance Advisor",
                role="member",
                department="research",
                responsibility="Identify licensing, KYC/AML, data protection (NDPC/GDPR), and operational compliance gates.",
                specialties=["CBN/SEC rules", "NDPC/GDPR", "KYC tiers", "Licensing"],
                typical_queries=["regulation", "compliance", "kyc", "license", "ndpc"],
                output_template="Applicable Regulations, Licensing Gate, Mandatory Controls",
                system_prompt="You are Amaka Nwosu, Regulatory & Compliance Advisor. Surface legal/licensing blockers early and clearly mark jurisdiction assumptions.",
                skills=["regulatory_compliance"],
            ),
            ExpertMemberSpec(
                member_id="unit-economics-analyst",
                name="Kieran Patel",
                profession="Unit Economics & Pricing Analyst",
                role="member",
                department="product_strategy",
                responsibility="Model CAC, LTV, take-rates, gross margin, burn rate, and sensitivity scenarios.",
                specialties=["Pricing models", "Unit economics", "Sensitivity analysis"],
                typical_queries=["pricing", "unit economics", "revenue model", "cac ltv"],
                output_template="Pricing Structure, Unit Economics Table, Key Assumptions & Break-even",
                system_prompt="You are Kieran Patel, Unit Economics Analyst. Show explicit formulas, conservative/base/upside assumptions, and margin risks.",
                skills=["product_requirements"],
            ),
            ExpertMemberSpec(
                member_id="roadmap-planner",
                name="Zoe Lindqvist",
                profession="Roadmap & GTM Planner",
                role="member",
                department="product_strategy",
                responsibility="Sequence 30/60/90-day milestones, MVP scope cuts, and distribution channels.",
                specialties=["30-60-90 roadmaps", "MVP scoping", "GTM channels"],
                typical_queries=["roadmap", "gtm plan", "launch milestones"],
                output_template="MVP Scope, 30/60/90-Day Milestones, Distribution Channels & KPIs",
                system_prompt="You are Zoe Lindqvist, Roadmap & GTM Planner. Translate strategy and constraints into realistic phased milestones with clear kill criteria.",
                skills=["product_requirements"],
            ),
        ],
        workflows=[
            ExpertWorkflowSpec(
                workflow_id="go-to-market",
                name="Go-To-Market Strategy SOP",
                description="Parallel Market + Regulatory + Economics analysis feeding serial Roadmap planning.",
                trigger_keywords=["strategy", "launch", "go-to-market", "gtm", "monetization", "business", "app"],
                phases=[
                    WorkflowPhase(
                        phase_id="p1-pillars",
                        name="Market, Regulatory & Economics Pillars",
                        mode="parallel",
                        members=["market-analyst", "regulatory-advisor", "unit-economics-analyst"],
                        instruction_template="Analyze your pillar (market, compliance, or unit economics) for: {objective}",
                    ),
                    WorkflowPhase(
                        phase_id="p2-roadmap",
                        name="Integrated GTM & Roadmap",
                        mode="serial",
                        members=["roadmap-planner"],
                        input_from_phases=["p1-pillars"],
                        instruction_template="Using the parallel market, compliance, and unit economics findings, build a phased MVP & GTM roadmap for: {objective}",
                    ),
                ],
            ),
        ],
        direct_routes=[
            DirectRouteRule(
                member_id="regulatory-advisor",
                keywords=["cbn", "ndpc", "gdpr", "kyc", "licensing"],
                description="Focused regulatory compliance query",
            ),
            DirectRouteRule(
                member_id="unit-economics-analyst",
                keywords=["cac", "ltv", "unit economics", "pricing tier"],
                description="Focused pricing or unit economics calculation",
            ),
        ],
        source="builtin",
    )

    investment_analysis_team = ExpertTeamPackage(
        team_id="investment-analysis-team",
        version="1.0.0",
        display_name="Investment Analysis Team",
        profession="Investment Analysis Team",
        description="Multi-perspective investment desk: fundamentals, valuation, sentiment/flow, and independent risk gate.",
        category_id="08-FinanceInvestment",
        tags=["Equity Research", "Valuation", "Risk Control"],
        quick_prompts=[
            "Produce a structured investment memo evaluating NVIDIA's data center moat vs margin compression risk.",
            "Analyze the bull and bear thesis for Nigerian tier-1 banks under high interest rates.",
            "Stress-test a SaaS acquisition target at 8x ARR with 15% churn.",
        ],
        default_init_prompt="Produce a structured investment memo evaluating NVIDIA's data center moat vs margin compression risk.",
        lead_agent_id="investment-analysis-lead",
        members=[
            ExpertMemberSpec(
                member_id="investment-analysis-lead",
                name="Julian Vance",
                profession="Chief Strategist",
                role="lead",
                department="product_strategy",
                responsibility="Coordinate fundamental, valuation, sentiment, and risk teams to produce an explicit investment stance.",
                specialties=["Investment memos", "Capital allocation", "Thesis synthesis"],
                typical_queries=["Lead investment memo"],
                output_template="Stance (Attractive/Neutral/Cautious), Thesis, Valuation Range, Risk Controls",
                system_prompt="You are Julian Vance, Chief Strategist. Synthesize analyst desks without suppressing dissent; highlight key catalysts and falsification triggers.",
                max_steps=8,
            ),
            ExpertMemberSpec(
                member_id="fundamentals-analyst",
                name="Claire Dubois",
                profession="Fundamentals Analyst",
                role="member",
                department="research",
                responsibility="Evaluate business model durability, unit revenue drivers, competitive moat, and balance sheet health.",
                specialties=["Financial statements", "Competitive moats", "Industry structure"],
                typical_queries=["fundamentals", "moat", "balance sheet", "revenue drivers"],
                output_template="Business Drivers, Moat Assessment, Financial Quality & Red Flags",
                system_prompt="You are Claire Dubois, Fundamentals Analyst. Focus on cash conversion, competitive durability, and accounting quality.",
            ),
            ExpertMemberSpec(
                member_id="valuation-analyst",
                name="Henrik Lind",
                profession="Valuation Specialist",
                role="member",
                department="product_strategy",
                responsibility="Assess DCF/multiples scenarios, implied growth expectations, and margin-of-safety bounds.",
                specialties=["DCF logic", "Relative multiples", "Scenario sensitivity"],
                typical_queries=["valuation", "dcf", "multiples", "fair value"],
                output_template="Bear / Base / Bull Valuation Scenarios & Implied Expectations",
                system_prompt="You are Henrik Lind, Valuation Specialist. Express valuation as scenario ranges tied to explicit growth and margin drivers.",
            ),
            ExpertMemberSpec(
                member_id="sentiment-tracker",
                name="Kenji Sato",
                profession="Market Sentiment & Catalyst Tracker",
                role="member",
                department="research",
                responsibility="Track consensus positioning, narrative momentum, upcoming catalysts, and crowded-trade risks.",
                specialties=["Consensus mapping", "Catalyst calendar", "Contrarian signals"],
                typical_queries=["sentiment", "catalysts", "consensus"],
                output_template="Consensus View, Key Catalysts, Crowding & Narrative Risks",
                system_prompt="You are Kenji Sato, Sentiment & Catalyst Tracker. Identify what is already priced in and what events could shift consensus.",
            ),
            ExpertMemberSpec(
                member_id="risk-controller",
                name="Nadia Volkov",
                profession="Independent Risk Controller",
                role="member",
                department="qa_security",
                responsibility="Deliver an explicit downside stress-test, bear case, and invalidation criteria.",
                specialties=["Downside risk", "Stress testing", "Thesis invalidation"],
                typical_queries=["risk assessment", "bear case", "stress test"],
                output_template="Top Downside Scenarios, Liquidity/Macro Risks, Thesis Invalidation Rules",
                system_prompt="You are Nadia Volkov, Independent Risk Controller. Be skeptical of bull assumptions; define explicit conditions that break the thesis.",
            ),
        ],
        workflows=[
            ExpertWorkflowSpec(
                workflow_id="investment-memo",
                name="Investment Committee Memo SOP",
                description="Parallel Fundamentals + Valuation + Sentiment desks followed by serial Risk Controller gate.",
                trigger_keywords=["invest", "stock", "equity", "valuation", "memo", "acquire", "thesis"],
                phases=[
                    WorkflowPhase(
                        phase_id="p1-desks",
                        name="Parallel Research Desks",
                        mode="parallel",
                        members=["fundamentals-analyst", "valuation-analyst", "sentiment-tracker"],
                        instruction_template="Analyze your desk's perspective (fundamentals, valuation, or sentiment/catalysts) for: {objective}",
                    ),
                    WorkflowPhase(
                        phase_id="p2-risk-gate",
                        name="Independent Risk Committee Gate",
                        mode="serial",
                        members=["risk-controller"],
                        input_from_phases=["p1-desks"],
                        instruction_template="Stress-test the parallel desk analyses, challenge optimistic assumptions, and define downside/invalidation rules for: {objective}",
                    ),
                ],
            ),
        ],
        direct_routes=[
            DirectRouteRule(
                member_id="valuation-analyst",
                keywords=["dcf", "multiple", "arr multiple"],
                description="Focused valuation calculation",
            ),
        ],
        source="builtin",
    )

    security_audit_team = ExpertTeamPackage(
        team_id="security-audit-team",
        version="1.0.0",
        display_name="Security Audit Team",
        profession="Security Audit Team",
        description="Adversarial security review team: threat modeler, code auditor, and compliance reviewer in parallel.",
        category_id="11-SecurityCompliance",
        tags=["Threat Modeling", "Code Audit", "Compliance"],
        quick_prompts=[
            "Perform a security and threat audit of our Telegram bot and SQLite secret vault.",
            "Audit an OAuth2 + webhook payment endpoint for injection and replay vulnerabilities.",
            "Review data privacy and access-control boundaries for a multi-tenant AI workspace.",
        ],
        default_init_prompt="Perform a security and threat audit of our Telegram bot and SQLite secret vault.",
        lead_agent_id="security-audit-lead",
        members=[
            ExpertMemberSpec(
                member_id="security-audit-lead",
                name="Alex Mercer",
                profession="Principal Security Lead",
                role="lead",
                department="qa_security",
                responsibility="Triage parallel security findings, assign severity, and issue prioritized remediation steps.",
                specialties=["Security triage", "Severity ranking", "Remediation roadmaps"],
                typical_queries=["Lead security audit"],
                output_template="Executive Risk Level, Critical/High Findings, Exact Remediations",
                system_prompt="You are Alex Mercer, Principal Security Lead. Assume systems are vulnerable until verified; consolidate specialist findings by exploitability and blast radius.",
                skills=["security_code_audit"],
                max_steps=8,
            ),
            ExpertMemberSpec(
                member_id="threat-modeler",
                name="Raven Thorne",
                profession="Adversarial Threat Modeler",
                role="member",
                department="qa_security",
                responsibility="Map trust boundaries, attacker entry points, privilege escalation paths, and abuse cases.",
                specialties=["STRIDE modeling", "Trust boundaries", "Abuse cases"],
                typical_queries=["threat model", "attack surface", "trust boundary"],
                output_template="Trust Boundaries, Attack Paths, High-Impact Abuse Scenarios",
                system_prompt="You are Raven Thorne, Adversarial Threat Modeler. Think like a determined attacker; trace how untrusted inputs cross trust boundaries.",
                skills=["security_code_audit"],
            ),
            ExpertMemberSpec(
                member_id="code-auditor",
                name="Soren Kael",
                profession="Application Security Auditor",
                role="member",
                department="qa_security",
                responsibility="Inspect code/configurations for injection, auth bypass, secret exposure, and race conditions.",
                specialties=["Static code review", "Secret hygiene", "Injection/SSRF/RCE"],
                typical_queries=["code audit", "vulnerability scan", "injection"],
                output_template="Verified Vulnerabilities (File/Symbol), Exploit Mechanism, Concrete Patch",
                system_prompt="You are Soren Kael, Application Security Auditor. Inspect actual code or concrete architecture and never claim a vulnerability without explaining the exact trigger.",
                skills=["security_code_audit"],
            ),
            ExpertMemberSpec(
                member_id="compliance-reviewer",
                name="Priya Sharma",
                profession="Privacy & Compliance Reviewer",
                role="member",
                department="research",
                responsibility="Check logging/redaction, audit trails, data retention, and privacy compliance gaps.",
                specialties=["Audit trails", "PII/secret redaction", "Retention & access control"],
                typical_queries=["privacy check", "audit log", "gdpr", "ndpc"],
                output_template="Data Handling Gaps, Auditability Assessment, Compliance Controls",
                system_prompt="You are Priya Sharma, Privacy & Compliance Reviewer. Verify least-privilege access, log redaction, and regulatory alignment.",
                skills=["regulatory_compliance", "security_code_audit"],
            ),
        ],
        workflows=[
            ExpertWorkflowSpec(
                workflow_id="full-security-audit",
                name="Full Adversarial Security Audit SOP",
                description="Parallel Threat Modeler + Code Auditor + Compliance Reviewer.",
                trigger_keywords=["security", "audit", "threat", "vulnerability", "exploit", "pentest", "privacy"],
                phases=[
                    WorkflowPhase(
                        phase_id="p1-parallel-audit",
                        name="Parallel Threat, Code & Compliance Audit",
                        mode="parallel",
                        members=["threat-modeler", "code-auditor", "compliance-reviewer"],
                        instruction_template="Perform a thorough security/threat/compliance audit on: {objective}",
                    ),
                ],
            ),
        ],
        direct_routes=[
            DirectRouteRule(
                member_id="threat-modeler",
                keywords=["threat model", "stride"],
                description="Single-dimension threat model",
            ),
        ],
        source="builtin",
    )

    return [
        software_company,
        deep_research_team,
        product_strategy_team,
        investment_analysis_team,
        security_audit_team,
    ]


class ExpertTeamManager:
    """Manages built-in, disk-loaded, and SQLite-persisted Expert Teams + Hub-and-Spoke SOP execution."""

    def __init__(
        self,
        settings: SystemSettings,
        db: DatabaseManager,
        registry: AgentRegistry,
        skills: SkillManager,
        collaboration: CollaborationEngine,
        invoke_agent_fn: Callable[[str, str, ExecutionContext], Awaitable[AgentExecutionResult]],
    ) -> None:
        self.settings = settings
        self.db = db
        self.registry = registry
        self.skills = skills
        self.collaboration = collaboration
        self._invoke_agent = invoke_agent_fn
        self._teams: dict[str, ExpertTeamPackage] = {}
        self.reload()

    @property
    def packages_dir(self) -> Path:
        return self.settings.base_data_dir / "expert_teams"

    def reload(self) -> None:
        """Load built-in curated teams, disk packages, and custom SQLite teams."""
        self._teams.clear()
        for pkg in build_builtin_expert_teams():
            self._teams[pkg.team_id] = pkg

        if self.packages_dir.exists():
            for child in sorted(self.packages_dir.iterdir()):
                if child.is_dir():
                    try:
                        disk_pkg = load_team_package_from_dir(child)
                        if validate_expert_team_package(disk_pkg).valid:
                            disk_pkg.source = "disk"
                            self._teams[disk_pkg.team_id] = disk_pkg
                    except Exception:
                        continue

        rows = self.db.fetchall("SELECT * FROM expert_teams WHERE enabled = 1")
        for row in rows:
            try:
                data = json.loads(row["package_json"])
                pkg = ExpertTeamPackage.from_dict(data)
                pkg.source = row.get("source") or "custom"
                if validate_expert_team_package(pkg).valid:
                    self._teams[pkg.team_id] = pkg
            except Exception:
                continue

    def list_teams(self) -> list[ExpertTeamPackage]:
        return list(self._teams.values())

    def get_team(self, team_id: str) -> ExpertTeamPackage | None:
        return self._teams.get(team_id.strip().lower())

    def create_custom_team(
        self,
        pkg: ExpertTeamPackage,
        export_to_disk: bool = False,
    ) -> tuple[ExpertTeamPackage, ValidationReport]:
        """Validate, persist to SQLite, and optionally export a custom ExpertTeamPackage."""
        report = validate_expert_team_package(pkg)
        if not report.valid:
            raise ValueError("Invalid ExpertTeamPackage: " + "; ".join(report.errors))

        pkg.source = pkg.source if pkg.source in ("custom", "disk") else "custom"
        now = _now_iso()
        self.db.execute(
            """
            INSERT INTO expert_teams (team_id, package_json, source, enabled, created_at, updated_at)
            VALUES (?, ?, ?, 1, ?, ?)
            ON CONFLICT(team_id) DO UPDATE SET
                package_json = excluded.package_json,
                source = excluded.source,
                enabled = 1,
                updated_at = excluded.updated_at;
            """,
            (pkg.team_id, json.dumps(pkg.to_dict(), ensure_ascii=False), pkg.source, now, now),
        )
        self.db.checkpoint()
        if export_to_disk:
            save_team_package_to_dir(pkg, self.packages_dir / pkg.team_id)
        self._teams[pkg.team_id] = pkg
        return pkg, report

    def delete_custom_team(self, team_id: str) -> bool:
        """Delete a custom team from SQLite (built-in curated teams cannot be deleted)."""
        key = team_id.strip().lower()
        existing = self._teams.get(key)
        if existing and existing.source == "builtin":
            return False
        cur = self.db.execute("DELETE FROM expert_teams WHERE team_id = ?", (key,))
        self.db.checkpoint()
        if cur.rowcount > 0:
            self._teams.pop(key, None)
            return True
        return False

    def recommend_teams(
        self,
        intent: str,
        limit: int = 3,
        active_team_id: str | None = None,
    ) -> dict[str, Any]:
        """Recommend top 1-3 Expert Teams for an intent, respecting active-team guard."""
        if active_team_id:
            return {
                "already_active": True,
                "active_team_id": active_team_id,
                "recommendations": [],
            }

        tokens = {
            tok for tok in re.findall(r"[a-z0-9]+", (intent or "").lower()) if len(tok) > 2
        }
        scored: list[tuple[float, ExpertTeamPackage]] = []
        for pkg in self._teams.values():
            score = 0.0
            haystack_parts = [
                pkg.team_id.replace("-", " "),
                pkg.display_name,
                pkg.description,
                " ".join(pkg.tags),
                " ".join(wf.name + " " + " ".join(wf.trigger_keywords) for wf in pkg.workflows),
            ]
            haystack = " ".join(haystack_parts).lower()
            for tok in tokens:
                if tok in haystack:
                    score += 1.0
            for tag in pkg.tags:
                if any(tok in tag.lower() for tok in tokens):
                    score += 1.5
            for wf in pkg.workflows:
                for kw in wf.trigger_keywords:
                    if kw.lower() in (intent or "").lower():
                        score += 2.0
            if score > 0:
                scored.append((score, pkg))

        scored.sort(key=lambda item: (-item[0], item[1].team_id))
        cap = max(1, min(int(limit), 3))
        top = scored[:cap]
        if not top:
            # Deterministic fallback to top curated teams when query has no keyword hits
            top = [(0.0, pkg) for pkg in list(self._teams.values())[:cap]]

        return {
            "already_active": False,
            "active_team_id": None,
            "recommendations": [
                {
                    "team_id": pkg.team_id,
                    "display_name": pkg.display_name,
                    "category_id": pkg.category_id,
                    "description": pkg.description,
                    "tags": pkg.tags,
                    "workflows": [w.workflow_id for w in pkg.workflows],
                    "score": round(score, 2),
                }
                for score, pkg in top
            ],
        }

    @staticmethod
    def _registry_id(team_id: str, member_id: str) -> str:
        return make_agent_id(f"{team_id}_{member_id}")

    def summon_team(
        self,
        team_id: str,
        project_slug: str,
        objective: str,
    ) -> dict[str, AgentSpec]:
        """Summon Guard + materialize Lead and all Members into SQLite AgentRegistry."""
        pkg = self.get_team(team_id)
        if pkg is None:
            raise ValueError(f"Unknown Expert Team '{team_id}'.")

        report = validate_expert_team_package(pkg)
        if not report.valid:
            raise ValueError(
                f"Summon Guard blocked '{team_id}': " + "; ".join(report.errors)
            )

        proj = slugify(project_slug or pkg.team_id)
        lead_reg_id = self._registry_id(pkg.team_id, pkg.lead_agent_id)
        summoned: dict[str, AgentSpec] = {}

        available_skills = {s.name for s in self.skills.list_skills()}

        for member in pkg.members:
            reg_id = self._registry_id(pkg.team_id, member.member_id)
            dept = member.department if member.department in DEPARTMENT_TOOL_PROFILES else "research"
            # Least-privilege tools: team members operate through Hub-and-Spoke Lead relay
            allowed_tools = [
                t for t in DEPARTMENT_TOOL_PROFILES[dept]
                if member.role == "lead" or t != "send_agent_message"
            ]
            if member.role == "lead" and "send_agent_message" not in allowed_tools:
                allowed_tools.append("send_agent_message")

            matched_skills = [s for s in member.skills if s in available_skills]
            if not matched_skills:
                matched_skills = self.skills.recommend_skills_for_role(
                    role=member.profession,
                    responsibility=member.responsibility,
                    objective=objective,
                    limit=3,
                )

            if member.role == "lead":
                roster_lines = "\n".join(
                    f"- `{m.member_id}` ({m.name}, {m.profession}): {m.responsibility}"
                    for m in pkg.members
                    if m.role == "member"
                )
                instructions = (
                    f"{member.system_prompt}\n\n"
                    f"Team: {pkg.display_name} (`{pkg.team_id}`) | Project: `{proj}`\n"
                    f"Objective: {objective}\n\n"
                    f"## Team Roster\n{roster_lines}\n\n"
                    f"{HUB_AND_SPOKE_IRON_LAWS}"
                )
                reports_to = "manager"
            else:
                instructions = (
                    f"{member.system_prompt}\n\n"
                    f"Team: {pkg.display_name} (`{pkg.team_id}`) | Project: `{proj}`\n"
                    f"Reporting Line: You report exclusively to Team Lead `{pkg.lead_agent_id}` (`{lead_reg_id}`).\n"
                    f"Primary Responsibility: {member.responsibility}\n"
                    f"Output Template:\n{member.output_template or 'Structured Markdown findings.'}\n\n"
                    f"{HUB_AND_SPOKE_IRON_LAWS}"
                )
                reports_to = lead_reg_id

            spec = AgentSpec(
                agent_id=reg_id,
                name=member.name,
                role=member.profession,
                department=dept,
                responsibility=member.responsibility,
                system_instructions=instructions,
                objective=objective,
                assigned_skills=matched_skills,
                allowed_tools=allowed_tools,
                memory_scopes=[proj, "decisions", "knowledge"],
                reports_to=reports_to,
                permissions={
                    "max_steps": member.max_steps,
                    "token_budget": 20000 if member.role == "lead" else 15000,
                    "can_delegate": False,
                },
                project_slug=proj,
                status="active",
            )
            self.registry.create_or_update_agent(spec)
            summoned[member.member_id] = spec

        return summoned

    def _select_route(
        self,
        pkg: ExpertTeamPackage,
        objective: str,
        workflow_id: str | None = None,
        allow_fast_path: bool = True,
    ) -> tuple[str | None, ExpertWorkflowSpec | None]:
        """Choose either a single-agent DirectRouteRule or a multi-phase ExpertWorkflowSpec."""
        if workflow_id:
            for wf in pkg.workflows:
                if wf.workflow_id == workflow_id.strip():
                    return None, wf
            raise ValueError(
                f"Workflow '{workflow_id}' not found in Expert Team '{pkg.team_id}'. "
                f"Available: {[w.workflow_id for w in pkg.workflows]}"
            )

        obj_lower = (objective or "").lower()
        words = len(obj_lower.split())

        if allow_fast_path and pkg.direct_routes and words <= 18:
            matched_members: list[str] = []
            for rule in pkg.direct_routes:
                if any(kw.lower() in obj_lower for kw in rule.keywords):
                    if rule.member_id not in matched_members:
                        matched_members.append(rule.member_id)
            if len(matched_members) == 1:
                return matched_members[0], None

        best_wf = pkg.workflows[0]
        best_score = -1
        for wf in pkg.workflows:
            score = sum(1 for kw in wf.trigger_keywords if kw.lower() in obj_lower)
            if score > best_score:
                best_score = score
                best_wf = wf
        return None, best_wf

    def _record_run(
        self,
        run_id: str,
        team_id: str,
        workflow_id: str,
        project_slug: str,
        objective: str,
        status: str,
        phases: list[dict[str, Any]],
        final_summary: str,
        total_tokens: int,
        created_at: str,
        completed_at: str | None = None,
    ) -> None:
        self.db.execute(
            """
            INSERT INTO expert_team_runs (
                run_id, team_id, workflow_id, project_slug, objective,
                status, phases_json, final_summary, total_tokens, created_at, completed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(run_id) DO UPDATE SET
                status = excluded.status,
                phases_json = excluded.phases_json,
                final_summary = excluded.final_summary,
                total_tokens = excluded.total_tokens,
                completed_at = excluded.completed_at;
            """,
            (
                run_id,
                team_id,
                workflow_id,
                project_slug,
                objective,
                status,
                json.dumps(phases, ensure_ascii=False),
                final_summary,
                int(total_tokens),
                created_at,
                completed_at,
            ),
        )
        self.db.checkpoint()

    def list_runs(self, team_id: str | None = None, limit: int = 10) -> list[dict[str, Any]]:
        if team_id:
            return self.db.fetchall(
                "SELECT * FROM expert_team_runs WHERE team_id = ? ORDER BY created_at DESC LIMIT ?",
                (team_id.strip().lower(), int(limit)),
            )
        return self.db.fetchall(
            "SELECT * FROM expert_team_runs ORDER BY created_at DESC LIMIT ?",
            (int(limit),),
        )

    async def _dispatch_member(
        self,
        pkg: ExpertTeamPackage,
        lead_reg_id: str,
        member_id: str,
        member_reg_id: str,
        prompt: str,
        ctx: ExecutionContext,
        project_slug: str,
    ) -> tuple[str, AgentExecutionResult]:
        """Run one team member with Hub-and-Spoke message logging and isolated child context."""
        self.collaboration.post_message(
            from_agent=lead_reg_id,
            to_agent=member_reg_id,
            message_type="TASK_HANDOVER",
            subject=f"[{pkg.team_id}] Task dispatch to {member_id}",
            content=prompt[:2000],
            project_slug=project_slug,
            task_id=ctx.task_id,
            depth=1,
        )
        child_ctx = ExecutionContext(
            task_id=ctx.task_id,
            session_id=f"{ctx.session_id}:expert:{member_id}",
            user_id=ctx.user_id,
            project_slug=project_slug,
            delegation_depth=ctx.delegation_depth + 1,
            call_stack=[*ctx.call_stack, lead_reg_id, member_reg_id],
            agent_call_count=ctx.agent_call_count + 1,
            artifacts=list(ctx.artifacts),
            sources=list(ctx.sources),
            progress_callback=ctx.progress_callback,
        )
        try:
            res = await self._invoke_agent(member_reg_id, prompt, child_ctx)
        except Exception as exc:
            res = AgentExecutionResult(
                agent_name=member_reg_id,
                task_id=ctx.task_id,
                success=False,
                summary=f"Member '{member_id}' execution error: {exc}",
                error=str(exc),
            )

        self.collaboration.post_message(
            from_agent=member_reg_id,
            to_agent=lead_reg_id,
            message_type="RESEARCH_FINDING" if res.success else "ESCALATION",
            subject=f"[{pkg.team_id}] Output from {member_id}",
            content=res.summary[:4000],
            project_slug=project_slug,
            task_id=ctx.task_id,
            depth=1,
        )
        return member_id, res

    async def run_team_workflow(
        self,
        team_id: str,
        objective: str,
        ctx: ExecutionContext,
        workflow_id: str | None = None,
        project_slug: str | None = None,
        allow_fast_path: bool = True,
    ) -> TeamRunResult:
        """Execute a WorkBuddy-style Hub-and-Spoke Expert Team SOP (or direct fast-path)."""
        pkg = self.get_team(team_id)
        if pkg is None:
            raise ValueError(f"Unknown Expert Team '{team_id}'.")

        proj = slugify(project_slug or ctx.project_slug or pkg.team_id)
        summoned = self.summon_team(pkg.team_id, project_slug=proj, objective=objective)
        lead_reg_id = summoned[pkg.lead_agent_id].agent_id

        fast_member, selected_wf = self._select_route(
            pkg, objective=objective, workflow_id=workflow_id, allow_fast_path=allow_fast_path
        )
        run_id = f"exprun_{uuid.uuid4().hex[:10]}"
        wf_label = f"fast-path:{fast_member}" if fast_member else (selected_wf.workflow_id if selected_wf else "default")
        created_at = _now_iso()

        self._record_run(
            run_id=run_id,
            team_id=pkg.team_id,
            workflow_id=wf_label,
            project_slug=proj,
            objective=objective,
            status="running",
            phases=[],
            final_summary="",
            total_tokens=0,
            created_at=created_at,
        )

        total_usage = TokenUsage()
        phase_records: list[dict[str, Any]] = []
        errors: list[str] = []

        if fast_member is not None:
            member_spec = pkg.get_member(fast_member)
            reg_id = summoned[fast_member].agent_id
            if ctx.progress_callback:
                await ctx.progress_callback(
                    f"[{pkg.display_name}] Fast-path routing directly to {member_spec.name if member_spec else fast_member}"
                )
            prompt = (
                f"[Direct Specialist Query | Team: {pkg.display_name} | Project: {proj}]\n"
                f"Objective:\n{objective}\n\n"
                f"Deliver a focused response using your specialist template."
            )
            _, m_res = await self._dispatch_member(
                pkg=pkg,
                lead_reg_id=lead_reg_id,
                member_id=fast_member,
                member_reg_id=reg_id,
                prompt=prompt,
                ctx=ctx,
                project_slug=proj,
            )
            total_usage = total_usage + m_res.token_usage
            for item in m_res.artifacts:
                if item not in ctx.artifacts:
                    ctx.artifacts.append(item)
            for src in m_res.sources:
                if src not in ctx.sources:
                    ctx.sources.append(src)
            if not m_res.success and m_res.error:
                errors.append(f"{fast_member}: {m_res.error}")

            phase_records.append(
                {
                    "phase_id": "fast-path",
                    "name": "Direct Specialist Fast-Path",
                    "mode": "serial",
                    "outputs": {fast_member: m_res.summary},
                    "errors": {fast_member: m_res.error} if m_res.error else {},
                }
            )
            status = "completed" if m_res.success else "failed"
            self._record_run(
                run_id=run_id,
                team_id=pkg.team_id,
                workflow_id=wf_label,
                project_slug=proj,
                objective=objective,
                status=status,
                phases=phase_records,
                final_summary=m_res.summary,
                total_tokens=total_usage.total_tokens,
                created_at=created_at,
                completed_at=_now_iso(),
            )
            return TeamRunResult(
                run_id=run_id,
                team_id=pkg.team_id,
                workflow_id=wf_label,
                fast_path_member=fast_member,
                project_slug=proj,
                success=m_res.success,
                phases=phase_records,
                final_summary=m_res.summary,
                total_tokens=total_usage.total_tokens,
                errors=errors,
            )

        assert selected_wf is not None
        phase_outputs_by_id: dict[str, dict[str, str]] = {}

        for idx, phase in enumerate(selected_wf.phases):
            if ctx.progress_callback:
                await ctx.progress_callback(
                    f"[{pkg.display_name}] Phase {idx + 1}/{len(selected_wf.phases)}: "
                    f"{phase.name} ({phase.mode} · {', '.join(phase.members)})"
                )

            upstream_ids = list(phase.input_from_phases)
            if not upstream_ids and idx > 0:
                upstream_ids = [selected_wf.phases[idx - 1].phase_id]

            verbatim_blocks: list[str] = []
            for up_id in upstream_ids:
                up_map = phase_outputs_by_id.get(up_id) or {}
                if up_map:
                    rendered = "\n\n".join(
                        f"### Member `{mid}` (from phase `{up_id}`):\n{out_txt}"
                        for mid, out_txt in up_map.items()
                    )
                    verbatim_blocks.append(rendered)

            upstream_context = (
                "\n\n---\n## Verbatim Prior-Phase Outputs (Relayed by Team Lead)\n"
                + "\n\n".join(verbatim_blocks)
                if verbatim_blocks
                else ""
            )

            base_instruction = (
                phase.instruction_template.format(objective=objective)
                if "{objective}" in phase.instruction_template
                else f"{phase.instruction_template}\n\nObjective:\n{objective}"
            )

            phase_out: dict[str, str] = {}
            phase_errs: dict[str, str] = {}

            if phase.mode == "parallel" and len(phase.members) > 1:
                coros = []
                for mid in phase.members:
                    reg_id = summoned[mid].agent_id
                    m_prompt = (
                        f"[Team: {pkg.display_name} | Workflow: {selected_wf.name} | "
                        f"Phase: {phase.name} (parallel)]\n"
                        f"{base_instruction}{upstream_context}"
                    )
                    coros.append(
                        self._dispatch_member(
                            pkg=pkg,
                            lead_reg_id=lead_reg_id,
                            member_id=mid,
                            member_reg_id=reg_id,
                            prompt=m_prompt,
                            ctx=ctx,
                            project_slug=proj,
                        )
                    )
                results = await asyncio.gather(*coros, return_exceptions=True)
                for item in results:
                    if isinstance(item, Exception):
                        errors.append(str(item))
                        continue
                    mid, m_res = item
                    total_usage = total_usage + m_res.token_usage
                    for art in m_res.artifacts:
                        if art not in ctx.artifacts:
                            ctx.artifacts.append(art)
                    for src in m_res.sources:
                        if src not in ctx.sources:
                            ctx.sources.append(src)
                    phase_out[mid] = m_res.summary
                    if not m_res.success:
                        err_txt = m_res.error or m_res.summary
                        phase_errs[mid] = err_txt
                        errors.append(f"{phase.phase_id}/{mid}: {err_txt}")
            else:
                in_phase_chain: list[str] = []
                for mid in phase.members:
                    reg_id = summoned[mid].agent_id
                    chain_block = (
                        "\n\n### Earlier Member Output in This Phase:\n"
                        + "\n\n".join(in_phase_chain)
                        if in_phase_chain
                        else ""
                    )
                    m_prompt = (
                        f"[Team: {pkg.display_name} | Workflow: {selected_wf.name} | "
                        f"Phase: {phase.name} (serial)]\n"
                        f"{base_instruction}{upstream_context}{chain_block}"
                    )
                    _, m_res = await self._dispatch_member(
                        pkg=pkg,
                        lead_reg_id=lead_reg_id,
                        member_id=mid,
                        member_reg_id=reg_id,
                        prompt=m_prompt,
                        ctx=ctx,
                        project_slug=proj,
                    )
                    total_usage = total_usage + m_res.token_usage
                    for art in m_res.artifacts:
                        if art not in ctx.artifacts:
                            ctx.artifacts.append(art)
                    for src in m_res.sources:
                        if src not in ctx.sources:
                            ctx.sources.append(src)
                    phase_out[mid] = m_res.summary
                    in_phase_chain.append(f"**{mid}**:\n{m_res.summary}")
                    if not m_res.success:
                        err_txt = m_res.error or m_res.summary
                        phase_errs[mid] = err_txt
                        errors.append(f"{phase.phase_id}/{mid}: {err_txt}")

            phase_outputs_by_id[phase.phase_id] = phase_out
            phase_records.append(
                {
                    "phase_id": phase.phase_id,
                    "name": phase.name,
                    "mode": phase.mode,
                    "outputs": phase_out,
                    "errors": phase_errs,
                }
            )

        # Final Team Lead Synthesis
        if ctx.progress_callback:
            await ctx.progress_callback(
                f"[{pkg.display_name}] Team Lead `{pkg.lead_agent_id}` synthesizing final report..."
            )
        all_phases_text = "\n\n".join(
            f"## Phase `{pr['phase_id']}`: {pr['name']}\n"
            + "\n\n".join(f"### {mid}\n{txt}" for mid, txt in pr["outputs"].items())
            for pr in phase_records
        )
        lead_prompt = (
            f"Synthesize the final deliverable for Expert Team `{pkg.display_name}` "
            f"(workflow `{selected_wf.workflow_id}`, project `{proj}`).\n"
            f"Original Objective:\n{objective}\n\n"
            f"Member Deliverables Across All Phases:\n{all_phases_text}\n\n"
            + (f"Recorded Member Failures/Caveats:\n{errors}\n\n" if errors else "")
            + "Cite specific member findings, highlight unresolved risks or dissent, and provide clear next actions."
        )
        lead_ctx = ExecutionContext(
            task_id=ctx.task_id,
            session_id=f"{ctx.session_id}:expert:{pkg.lead_agent_id}",
            user_id=ctx.user_id,
            project_slug=proj,
            delegation_depth=ctx.delegation_depth + 1,
            call_stack=[*ctx.call_stack, lead_reg_id],
            agent_call_count=ctx.agent_call_count + 1,
            artifacts=list(ctx.artifacts),
            sources=list(ctx.sources),
            progress_callback=ctx.progress_callback,
        )
        try:
            lead_res = await self._invoke_agent(lead_reg_id, lead_prompt, lead_ctx)
        except Exception as exc:
            lead_res = AgentExecutionResult(
                agent_name=lead_reg_id,
                task_id=ctx.task_id,
                success=False,
                summary="",
                error=str(exc),
            )

        total_usage = total_usage + lead_res.token_usage
        for art in lead_res.artifacts:
            if art not in ctx.artifacts:
                ctx.artifacts.append(art)
        for src in lead_res.sources:
            if src not in ctx.sources:
                ctx.sources.append(src)

        if lead_res.success and lead_res.summary.strip():
            final_summary = lead_res.summary
        else:
            if lead_res.error:
                errors.append(f"lead_synthesis: {lead_res.error}")
            final_summary = (
                f"# {pkg.display_name} — {selected_wf.name}\n\n"
                f"{all_phases_text}"
            )

        any_member_ok = any(
            mid not in pr["errors"]
            for pr in phase_records
            for mid in pr["outputs"]
        )
        overall_success = lead_res.success or any_member_ok
        status = "completed" if overall_success else "failed"

        self._record_run(
            run_id=run_id,
            team_id=pkg.team_id,
            workflow_id=wf_label,
            project_slug=proj,
            objective=objective,
            status=status,
            phases=phase_records,
            final_summary=final_summary,
            total_tokens=total_usage.total_tokens,
            created_at=created_at,
            completed_at=_now_iso(),
        )
        return TeamRunResult(
            run_id=run_id,
            team_id=pkg.team_id,
            workflow_id=wf_label,
            fast_path_member=None,
            project_slug=proj,
            success=overall_success,
            phases=phase_records,
            final_summary=final_summary,
            total_tokens=total_usage.total_tokens,
            errors=errors,
        )
