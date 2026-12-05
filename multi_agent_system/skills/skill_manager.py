"""SkillManager for discovering, loading, and installing SKILL.md skills safely."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.permissions import PermissionManager

BUILTIN_SKILLS_DIR = Path(__file__).resolve().parent / "builtin"
VENDOR_SKILLS_DIR = Path(__file__).resolve().parent / "vendor"
VENDOR_MANIFEST_FILENAME = "MANIFEST.json"
MAX_REFERENCE_BYTES = 40_000


@dataclass
class SkillMetadata:
    """Lightweight metadata for a discovered skill."""

    name: str
    description: str
    path: Path
    source: str  # builtin | vendor | workspace
    allowed_agents: list[str] = field(default_factory=list)
    triggers: list[str] = field(default_factory=list)
    license: str | None = None
    upstream_commit: str | None = None
    sha256_verified: bool = False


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
        self._manifest: dict[str, dict[str, object]] = {}
        self.verification_errors: list[str] = []
        self.discover_skills()

    def _load_manifest(self) -> dict[str, dict[str, object]]:
        """Load pinned provenance for vendored skills."""
        manifest_path = VENDOR_SKILLS_DIR / VENDOR_MANIFEST_FILENAME
        if not manifest_path.exists():
            return {}
        try:
            payload = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}
        entries = payload.get("skills") if isinstance(payload, dict) else None
        if not isinstance(entries, list):
            return {}
        return {
            str(entry.get("name")).lower(): entry
            for entry in entries
            if isinstance(entry, dict) and entry.get("name")
        }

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

    def _scan_dir(
        self,
        base_dir: Path,
        source_label: str,
        manifest: dict[str, dict[str, object]] | None = None,
    ) -> None:
        if not base_dir.exists():
            return
        for skill_file in sorted(base_dir.rglob("SKILL.md")):
            try:
                content = skill_file.read_text(encoding="utf-8")
            except Exception:
                continue
            meta, _ = self._parse_frontmatter(content)
            name = str(meta.get("name") or skill_file.parent.name).strip().lower()
            entry = (manifest or {}).get(name)
            sha_verified = False
            if source_label == "vendor":
                if entry is None:
                    self.verification_errors.append(
                        f"Vendored skill '{name}' is missing from {VENDOR_MANIFEST_FILENAME}."
                    )
                    continue
                expected = str(entry.get("sha256") or "")
                actual = hashlib.sha256(content.encode("utf-8")).hexdigest()
                if not expected or expected != actual:
                    self.verification_errors.append(
                        f"Vendored skill '{name}' failed SHA-256 verification."
                    )
                    continue
                sha_verified = True
            desc = str(meta.get("description") or "No description provided.").strip()
            allowed = (entry or {}).get("allowedAgents") or meta.get("allowed_agents") or []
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
                license=str((entry or {}).get("license")) if entry else None,
                upstream_commit=str((entry or {}).get("upstreamCommit")) if entry else None,
                sha256_verified=sha_verified,
            )

    def discover_skills(self) -> dict[str, SkillMetadata]:
        """Refresh installed skills from builtin and persistent Drive workspace."""
        self._skills.clear()
        self.verification_errors = []
        self._manifest = self._load_manifest()
        self._scan_dir(BUILTIN_SKILLS_DIR, "builtin")
        self._scan_dir(VENDOR_SKILLS_DIR, "vendor", self._manifest)
        self._scan_dir(self.settings.skills_dir, "workspace")
        return dict(self._skills)

    def list_skills(self, agent_name: str | None = None) -> list[SkillMetadata]:
        """List discovered skills, optionally filtered for a specific agent."""
        self.discover_skills()
        result: list[SkillMetadata] = []
        for meta in self._skills.values():
            if (
                agent_name
                and meta.allowed_agents
                and "*" not in meta.allowed_agents
                and agent_name.lower() not in meta.allowed_agents
            ):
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

    def load_skill_reference(self, skill_name: str, reference_path: str) -> str:
        """Read a bounded, path-safe reference file bundled with a skill."""
        key = skill_name.strip().lower()
        if key not in self._skills:
            self.discover_skills()
        if key not in self._skills:
            raise FileNotFoundError(f"Skill '{skill_name}' not found.")

        root = self._skills[key].path.parent.resolve()
        clean_ref = (reference_path or "").strip().replace("\\", "/")
        if (
            not clean_ref
            or clean_ref.startswith("/")
            or ".." in clean_ref.split("/")
            or clean_ref.lower().endswith("skill.md")
        ):
            raise ValueError("Invalid skill reference path.")

        target = (root / clean_ref).resolve()
        if root not in target.parents or not target.is_file():
            raise FileNotFoundError(f"Skill reference '{reference_path}' not found.")
        if target.stat().st_size > MAX_REFERENCE_BYTES:
            raise ValueError("Skill reference exceeds the maximum permitted size.")

        body = target.read_text(encoding="utf-8", errors="replace")
        return PermissionManager.wrap_untrusted_data(
            f"skill:{key}:{clean_ref}",
            body,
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
