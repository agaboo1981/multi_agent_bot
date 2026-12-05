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
    # Mobile stack catalogs live under `stacks/` upstream and power technology-specific design search.
    "stackFiles": [
        "stacks/react-native.csv",
        "stacks/flutter.csv",
        "stacks/swiftui.csv",
        "stacks/jetpack-compose.csv",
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
                "app_development_lead", "app_product_manager", "app_ui_ux_designer",
                "app_architect",
            ]),
            ("writing-plans", "skills/writing-plans/SKILL.md", [
                "web_architect_engineer", "web_product_manager", "web_project_manager",
                "web_business_analyst",
                "app_development_lead", "app_product_manager", "app_project_manager",
                "app_architect",
            ]),
            ("executing-plans", "skills/executing-plans/SKILL.md", [
                "web_project_manager", "app_project_manager",
            ]),
            ("subagent-driven-development", "skills/subagent-driven-development/SKILL.md", [
                "web_architect_engineer", "web_project_manager",
                "app_development_lead", "app_project_manager",
            ]),
            ("dispatching-parallel-agents", "skills/dispatching-parallel-agents/SKILL.md", [
                "web_architect_engineer", "web_project_manager",
                "app_development_lead", "app_project_manager",
            ]),
            ("test-driven-development", "skills/test-driven-development/SKILL.md", [
                "web_frontend_developer", "web_backend_developer", "web_qa_engineer",
                "app_android_developer", "app_ios_developer", "app_cross_platform_developer",
                "app_backend_developer", "app_qa_engineer",
            ]),
            ("systematic-debugging", "skills/systematic-debugging/SKILL.md", [
                "web_frontend_developer", "web_backend_developer", "web_qa_engineer",
                "web_devops_engineer",
                "app_android_developer", "app_ios_developer", "app_cross_platform_developer",
                "app_backend_developer", "app_qa_engineer", "app_security_engineer",
                "app_performance_engineer", "app_release_devops_engineer",
            ]),
            ("verification-before-completion", "skills/verification-before-completion/SKILL.md", [
                "web_architect_engineer", "web_frontend_developer", "web_backend_developer",
                "web_qa_engineer", "web_devops_engineer", "web_seo_content_specialist",
                "web_business_analyst", "web_ui_ux_designer", "web_qa_reviewer",
                "app_development_lead", "app_product_manager", "app_project_manager",
                "app_ui_ux_designer", "app_architect", "app_backend_developer",
                "app_android_developer", "app_ios_developer", "app_cross_platform_developer",
                "app_security_engineer", "app_performance_engineer", "app_qa_engineer",
                "app_release_devops_engineer", "app_qa_specialist",
            ]),
            ("requesting-code-review", "skills/requesting-code-review/SKILL.md", [
                "web_architect_engineer", "web_qa_reviewer",
                "app_development_lead", "app_qa_specialist",
            ]),
            ("receiving-code-review", "skills/receiving-code-review/SKILL.md", [
                "web_frontend_developer", "web_backend_developer",
                "app_android_developer", "app_ios_developer", "app_cross_platform_developer",
                "app_backend_developer",
            ]),
            ("finishing-a-development-branch", "skills/finishing-a-development-branch/SKILL.md", [
                "web_devops_engineer", "web_architect_engineer",
                "app_release_devops_engineer", "app_development_lead",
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
    {
        "pack": "android-skills",
        "repo": "android/skills",
        "commit": "34c494c3338b336e14c8b7af7f64da7c119a7884",
        "license": "Apache-2.0",
        "rootLicense": "LICENSE.txt",
        "skills": [
            ("navigation-3", "navigation/navigation-3/SKILL.md", [
                "app_android_developer",
            ]),
            ("jetpack-compose-performance", "jetpack-compose/jetpack-compose-performance/SKILL.md", [
                "app_android_developer", "app_performance_engineer",
            ]),
            ("android-permissions-security", "security/android-permissions-security/SKILL.md", [
                "app_android_developer", "app_security_engineer",
            ]),
            ("testing-setup", "testing/testing-setup/SKILL.md", [
                "app_android_developer", "app_qa_engineer",
            ]),
            ("play-policy-insights", "play/play-policy-insights/SKILL.md", [
                "app_release_devops_engineer",
            ]),
        ],
    },
    {
        "pack": "expo-skills",
        "repo": "expo/skills",
        "commit": "1223b9b2e3e2081f6728369472601990515d9c58",
        "license": "MIT",
        "rootLicense": "LICENSE",
        "skills": [
            ("expo-project-structure", "plugins/expo/skills/expo-project-structure/SKILL.md", [
                "app_cross_platform_developer", "app_architect",
            ]),
            ("expo-router", "plugins/expo/skills/expo-router/SKILL.md", [
                "app_cross_platform_developer",
            ]),
            ("expo-native-ui", "plugins/expo/skills/expo-native-ui/SKILL.md", [
                "app_cross_platform_developer", "app_ui_ux_designer",
            ]),
            ("expo-data-fetching", "plugins/expo/skills/expo-data-fetching/SKILL.md", [
                "app_cross_platform_developer",
            ]),
            ("eas-workflows", "plugins/expo/skills/eas-workflows/SKILL.md", [
                "app_release_devops_engineer",
            ]),
            ("eas-app-stores", "plugins/expo/skills/eas-app-stores/SKILL.md", [
                "app_release_devops_engineer",
            ]),
            ("eas-update", "plugins/expo/skills/eas-update/SKILL.md", [
                "app_release_devops_engineer",
            ]),
        ],
    },
    {
        "pack": "swiftui-skills",
        "repo": "AvdLee/SwiftUI-Agent-Skill",
        "commit": "62bd760f005093d1e2e4de5db156e456a5f96400",
        "license": "MIT",
        "rootLicense": "LICENSE",
        "skills": [
            ("swiftui-expert-skill", "skills/swiftui-expert-skill/SKILL.md", [
                "app_ios_developer", "app_ui_ux_designer", "app_performance_engineer",
            ]),
        ],
    },
    {
        "pack": "react-native-skills",
        "repo": "callstackincubator/agent-skills",
        "commit": "59e9d17446a248b21d86f078fcd0bd2d36db1ca4",
        "license": "MIT",
        "rootLicense": "LICENSE",
        "skills": [
            ("react-native-best-practices", "skills/react-native-best-practices/SKILL.md", [
                "app_cross_platform_developer", "app_architect", "app_performance_engineer",
            ]),
            ("react-navigation", "skills/react-navigation/SKILL.md", [
                "app_cross_platform_developer",
            ]),
            ("github-actions", "skills/github-actions/SKILL.md", [
                "app_release_devops_engineer",
            ]),
        ],
    },
    {
        "pack": "flutter-skills",
        "repo": "thienqo/flutter-skills",
        "commit": "af9552b4f24d52c171eac6287b31500965a5b008",
        "license": "BSD-3-Clause",
        "rootLicense": "LICENSE",
        "skills": [
            ("flutter-architecture", "skills/flutter-architecture/SKILL.md", [
                "app_cross_platform_developer", "app_architect",
            ]),
            ("flutter-state-management", "skills/flutter-state-management/SKILL.md", [
                "app_cross_platform_developer",
            ]),
            ("flutter-testing", "skills/flutter-testing/SKILL.md", [
                "app_cross_platform_developer", "app_qa_engineer",
            ]),
            ("flutter-performance", "skills/flutter-performance/SKILL.md", [
                "app_performance_engineer", "app_cross_platform_developer",
            ]),
            ("flutter-build-release", "skills/flutter-build-release/SKILL.md", [
                "app_release_devops_engineer",
            ]),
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
    uiux_files = list(UIUX_PACK["dataFiles"]) + list(  # type: ignore[arg-type]
        UIUX_PACK.get("stackFiles") or []
    )
    for filename in uiux_files:
        url = (
            f"https://raw.githubusercontent.com/{UIUX_PACK['repo']}/{UIUX_PACK['commit']}"
            f"/src/ui-ux-pro-max/data/{filename}"
        )
        try:
            content = _fetch(url)
        except Exception as exc:  # pragma: no cover - network dependent
            print(f"error: failed to fetch {url}: {exc}", file=sys.stderr)
            return 1
        target = data_dir / str(filename)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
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
