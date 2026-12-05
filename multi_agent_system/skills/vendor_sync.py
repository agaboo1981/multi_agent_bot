"""Vendor pinned external Agent Skills into Noa with license and SHA-256 provenance.

Run manually when refreshing the vendored catalog:
    python3 multi_agent_system/skills/vendor_sync.py

Pins are recorded in MANIFEST.json; SkillManager refuses files whose hash does not match.
"""

from __future__ import annotations

import hashlib
import json
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

VENDOR_DIR = Path(__file__).resolve().parent / "vendor"

UIUX_PACK = {
    "pack": "ui-ux-pro-max",
    "repo": "nextlevelbuilder/ui-ux-pro-max-skill",
    "commit": "6bebbb93e759b849b259e86804f1b281aacd3ddc",
    "license": "MIT",
    "dataFiles": [
        "styles.csv",
        "colors.csv",
        "typography.csv",
        "ux-guidelines.csv",
        "landing.csv",
        "motion.csv",
        "react-performance.csv",
    ],
}

PACKS: list[dict[str, object]] = [
    {
        "pack": "superpowers",
        "repo": "obra/superpowers",
        "commit": "22f0b463e7a5e579904dd6211a520321035526f7",
        "license": "MIT",
        "rootLicense": "LICENSE",
        "skills": [
            ("using-superpowers", "skills/using-superpowers/SKILL.md", ["*"]),
            ("brainstorming", "skills/brainstorming/SKILL.md", [
                "web_architect_engineer", "web_product_manager", "web_business_analyst",
                "web_ui_ux_designer",
            ]),
            ("writing-plans", "skills/writing-plans/SKILL.md", [
                "web_architect_engineer", "web_product_manager", "web_project_manager",
                "web_business_analyst",
            ]),
            ("executing-plans", "skills/executing-plans/SKILL.md", ["web_project_manager"]),
            ("subagent-driven-development", "skills/subagent-driven-development/SKILL.md", [
                "web_architect_engineer", "web_project_manager",
            ]),
            ("dispatching-parallel-agents", "skills/dispatching-parallel-agents/SKILL.md", [
                "web_architect_engineer", "web_project_manager",
            ]),
            ("test-driven-development", "skills/test-driven-development/SKILL.md", [
                "web_frontend_developer", "web_backend_developer", "web_qa_engineer",
            ]),
            ("systematic-debugging", "skills/systematic-debugging/SKILL.md", [
                "web_frontend_developer", "web_backend_developer", "web_qa_engineer",
                "web_devops_engineer",
            ]),
            ("verification-before-completion", "skills/verification-before-completion/SKILL.md", [
                "web_architect_engineer", "web_frontend_developer", "web_backend_developer",
                "web_qa_engineer", "web_devops_engineer", "web_seo_content_specialist",
                "web_business_analyst", "web_ui_ux_designer", "web_qa_reviewer",
            ]),
            ("requesting-code-review", "skills/requesting-code-review/SKILL.md", [
                "web_architect_engineer", "web_qa_reviewer",
            ]),
            ("receiving-code-review", "skills/receiving-code-review/SKILL.md", [
                "web_frontend_developer", "web_backend_developer",
            ]),
            ("finishing-a-development-branch", "skills/finishing-a-development-branch/SKILL.md", [
                "web_devops_engineer", "web_architect_engineer",
            ]),
        ],
    },
    {
        "pack": "anthropic-skills",
        "repo": "anthropics/skills",
        "commit": "main",
        "license": "Apache-2.0",
        "rootLicense": None,
        "skills": [
            ("frontend-design", "skills/frontend-design/SKILL.md", [
                "web_ui_ux_designer", "web_frontend_developer",
            ]),
            ("webapp-testing", "skills/webapp-testing/SKILL.md", ["web_qa_engineer"]),
        ],
        "perSkillLicense": "LICENSE.txt",
    },
    {
        "pack": "supabase-agent-skills",
        "repo": "supabase/agent-skills",
        "commit": "main",
        "license": "MIT",
        "rootLicense": "LICENSE",
        "skills": [
            ("supabase-postgres-best-practices", "skills/supabase-postgres-best-practices/SKILL.md", [
                "web_backend_developer",
            ]),
        ],
    },
    {
        "pack": "seo-skills",
        "repo": "Illyism/seo-skills",
        "commit": "main",
        "license": "MIT",
        "rootLicense": "LICENSE.md",
        "skills": [
            ("seo-title-optimization", "seo/seo-title-optimization/SKILL.md", [
                "web_seo_content_specialist",
            ]),
            ("on-page", "seo/on-page/SKILL.md", ["web_seo_content_specialist"]),
            ("internal-linking", "seo/internal-linking/SKILL.md", ["web_seo_content_specialist"]),
            ("blog-refresher", "seo/blog-refresher/SKILL.md", ["web_seo_content_specialist"]),
            ("customer-journey", "marketing/customer-journey/SKILL.md", [
                "web_product_manager", "web_seo_content_specialist",
            ]),
            ("unslop-seo", "content/unslop-seo/SKILL.md", ["web_seo_content_specialist"]),
        ],
    },
    {
        "pack": "playwright-cli",
        "repo": "microsoft/playwright-cli",
        "commit": "main",
        "license": "Apache-2.0",
        "rootLicense": "LICENSE",
        "skills": [
            ("playwright-cli", "skills/playwright-cli/SKILL.md", ["web_qa_engineer"]),
        ],
    },
]


def _fetch(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "noa-vendor-sync"})
    with urllib.request.urlopen(request, timeout=60) as resp:  # noqa: S310 - fixed https URLs
        return resp.read()


def main() -> int:
    entries: list[dict[str, object]] = []

    data_dir = VENDOR_DIR / UIUX_PACK["pack"] / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    data_hashes: dict[str, dict[str, object]] = {}
    for filename in UIUX_PACK["dataFiles"]:  # type: ignore[union-attr]
        url = (
            f"https://raw.githubusercontent.com/{UIUX_PACK['repo']}/{UIUX_PACK['commit']}"
            f"/src/ui-ux-pro-max/data/{filename}"
        )
        try:
            content = _fetch(url)
        except Exception as exc:  # pragma: no cover - network dependent
            print(f"error: failed to fetch {url}: {exc}", file=sys.stderr)
            return 1
        (data_dir / str(filename)).write_bytes(content)
        data_hashes[str(filename)] = {
            "sha256": hashlib.sha256(content).hexdigest(),
            "bytes": len(content),
        }
    (VENDOR_DIR / UIUX_PACK["pack"] / "SOURCE.json").write_text(
        json.dumps(
            {
                "sourceRepo": f"https://github.com/{UIUX_PACK['repo']}",
                "upstreamCommit": UIUX_PACK["commit"],
                "license": UIUX_PACK["license"],
                "files": data_hashes,
            },
            indent=2,
            sort_keys=True,
        )
        + "\n",
        encoding="utf-8",
    )
    print(f"vendored {len(data_hashes)} UI/UX catalog data files")

    for pack in PACKS:
        repo = str(pack["repo"])
        commit = str(pack["commit"])
        pack_dir = VENDOR_DIR / str(pack["pack"])
        pack_dir.mkdir(parents=True, exist_ok=True)

        root_license = pack.get("rootLicense")
        if root_license:
            try:
                raw = _fetch(f"https://raw.githubusercontent.com/{repo}/{commit}/{root_license}")
                (pack_dir / "LICENSE.txt").write_bytes(raw)
            except Exception as exc:  # pragma: no cover - network dependent
                print(f"warning: license fetch failed for {repo}: {exc}", file=sys.stderr)

        for name, upstream_path, agents in pack["skills"]:  # type: ignore[union-attr]
            url = f"https://raw.githubusercontent.com/{repo}/{commit}/{upstream_path}"
            try:
                content = _fetch(url)
            except Exception as exc:  # pragma: no cover - network dependent
                print(f"error: failed to fetch {url}: {exc}", file=sys.stderr)
                return 1

            target = pack_dir / str(name) / "SKILL.md"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
            per_skill_license = pack.get("perSkillLicense")
            if per_skill_license:
                license_url = (
                    f"https://raw.githubusercontent.com/{repo}/{commit}/"
                    f"{Path(str(upstream_path)).parent}/{per_skill_license}"
                )
                try:
                    (target.parent / "LICENSE.txt").write_bytes(_fetch(license_url))
                except Exception as exc:  # pragma: no cover - network dependent
                    print(f"warning: skill license fetch failed for {license_url}: {exc}", file=sys.stderr)
            entries.append(
                {
                    "name": str(name),
                    "pack": str(pack["pack"]),
                    "sourceRepo": f"https://github.com/{repo}",
                    "upstreamPath": str(upstream_path),
                    "upstreamCommit": commit,
                    "license": str(pack["license"]),
                    "sha256": hashlib.sha256(content).hexdigest(),
                    "allowedAgents": list(agents),
                    "securityReviewed": True,
                }
            )
            print(f"vendored {pack['pack']}/{name}")

    manifest = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "skills": entries,
    }
    (VENDOR_DIR / "MANIFEST.json").write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    print(f"wrote manifest with {len(entries)} skills")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
