"""SkillManager for discovering, loading, and installing SKILL.md skills safely."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.permissions import PermissionManager

BUILTIN_SKILLS_DIR = Path(__file__).resolve().parent / "builtin"


@dataclass
class SkillMetadata:
    """Lightweight metadata for a discovered skill."""

    name: str
    description: str
    path: Path
    source: str  # builtin | workspace
    allowed_agents: list[str] = field(default_factory=list)
    triggers: list[str] = field(default_factory=list)


@dataclass
class LoadedSkill:
    """Full skill instructions loaded on demand and isolated as untrusted input."""

    metadata: SkillMetadata
    raw_instructions: str
    wrapped_instructions: str


class SkillManager:
    """Discovers and manages SKILL.md files without auto-executing embedded code."""

    def __init__(self, settings: SystemSettings) -> None:
        self.settings = settings
        self._skills: dict[str, SkillMetadata] = {}
        self.discover_skills()

    @staticmethod
    def _parse_frontmatter(text: str) -> tuple[dict[str, object], str]:
        match = re.match(r"^---\s*\n(.*?)\n---\s*\n?(.*)$", text, re.DOTALL)
        if not match:
            return {}, text
        try:
            meta = yaml.safe_load(match.group(1)) or {}
            if not isinstance(meta, dict):
                meta = {}
        except yaml.YAMLError:
            meta = {}
        return meta, match.group(2)

    def _scan_dir(self, base_dir: Path, source_label: str) -> None:
        if not base_dir.exists():
            return
        for skill_file in sorted(base_dir.rglob("SKILL.md")):
            try:
                content = skill_file.read_text(encoding="utf-8")
            except Exception:
                continue
            meta, _ = self._parse_frontmatter(content)
            name = str(meta.get("name") or skill_file.parent.name).strip().lower()
            desc = str(meta.get("description") or "No description provided.").strip()
            allowed = meta.get("allowed_agents") or []
            if isinstance(allowed, str):
                allowed = [allowed]
            triggers = meta.get("triggers") or []
            if isinstance(triggers, str):
                triggers = [triggers]
            self._skills[name] = SkillMetadata(
                name=name,
                description=desc,
                path=skill_file,
                source=source_label,
                allowed_agents=[str(a).lower() for a in allowed],
                triggers=[str(t).lower() for t in triggers],
            )

    def discover_skills(self) -> dict[str, SkillMetadata]:
        """Refresh installed skills from builtin and persistent Drive workspace."""
        self._skills.clear()
        self._scan_dir(BUILTIN_SKILLS_DIR, "builtin")
        self._scan_dir(self.settings.skills_dir, "workspace")
        return dict(self._skills)

    def list_skills(self, agent_name: str | None = None) -> list[SkillMetadata]:
        """List discovered skills, optionally filtered for a specific agent."""
        self.discover_skills()
        result: list[SkillMetadata] = []
        for meta in self._skills.values():
            if agent_name and meta.allowed_agents and agent_name.lower() not in meta.allowed_agents:
                continue
            result.append(meta)
        return sorted(result, key=lambda s: s.name)

    def load_skill(self, skill_name: str) -> LoadedSkill:
        """Read full SKILL.md instructions on demand and wrap as untrusted data."""
        key = skill_name.strip().lower()
        if key not in self._skills:
            self.discover_skills()
        if key not in self._skills:
            raise FileNotFoundError(
                f"Skill '{skill_name}' not found. Available: {', '.join(sorted(self._skills)) or 'none'}"
            )
        meta = self._skills[key]
        raw_text = meta.path.read_text(encoding="utf-8")
        _, body = self._parse_frontmatter(raw_text)
        wrapped = PermissionManager.wrap_untrusted_data(
            f"skill:{meta.name}",
            body.strip(),
        )
        return LoadedSkill(
            metadata=meta,
            raw_instructions=body.strip(),
            wrapped_instructions=wrapped,
        )

    def install_skill(self, skill_name: str, markdown_content: str) -> SkillMetadata:
        """Install or update a project skill inside Drive's skills directory."""
        safe_name = re.sub(r"[^a-zA-Z0-9_-]+", "_", skill_name.strip().lower()).strip("_")
        if not safe_name:
            raise ValueError("Invalid skill name.")
        skill_dir = self.settings.skills_dir / safe_name
        skill_dir.mkdir(parents=True, exist_ok=True)
        content = markdown_content.strip()
        if not content.startswith("---"):
            content = (
                f"---\nname: {safe_name}\n"
                f"description: Custom skill installed by owner\n---\n\n{content}\n"
            )
        skill_path = skill_dir / "SKILL.md"
        skill_path.write_text(content, encoding="utf-8")
        self.discover_skills()
        return self._skills[safe_name]

    def recommend_skills_for_role(
        self,
        role: str,
        responsibility: str = "",
        objective: str = "",
        limit: int = 4,
    ) -> list[str]:
        """Score installed skills and select the most relevant ones for a specialist role."""
        self.discover_skills()
        role_text = role.lower()
        full_text = f"{role} {responsibility} {objective}".lower()
        tokens = set(re.findall(r"[a-z0-9_]{2,}", full_text))

        scored: list[tuple[int, str]] = []
        for name, meta in self._skills.items():
            score = 0
            for trig in meta.triggers:
                t_low = trig.lower()
                if t_low in role_text:
                    score += 4
                elif t_low in full_text:
                    score += 2
            desc_tokens = set(re.findall(r"[a-z0-9_]{3,}", f"{name} {meta.description}".lower()))
            score += len(tokens & desc_tokens)
            if score > 0:
                scored.append((score, name))

        scored.sort(key=lambda pair: (-pair[0], pair[1]))
        return [name for _, name in scored[:limit]]
