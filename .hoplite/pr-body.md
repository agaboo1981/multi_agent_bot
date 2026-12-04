## Summary

Upgrades Noa's Web Development department from two roles to nine specialists plus the existing coordinator and the independent QA reviewer, and fixes a pre-existing FastAPI/OpenTelemetry crash that broke every internal AI-engine request.

Everything is gated behind `WEB_DEV_TEAM_V2_ENABLED` (default `false`), so existing behaviour is unchanged until the flag is switched on.

### Web Development department

- **Nine specialists**, defined identically in `backend/api/src/modules/tasks/teams.catalog.ts` and `multi_agent_system/core/specialist_teams.py`: Product Manager, Project Manager, Business/System Analyst, UI/UX Designer, Frontend Developer, Backend Developer, QA Engineer, DevOps Engineer, SEO & Content Specialist.
- `web_architect_engineer` stays the coordinator; `web_qa_reviewer` stays a separate, non-delegating quality gate.
- **Product vs Project split is explicit**: the Product Manager owns value and scope (user stories, acceptance criteria, prioritisation); the Project Manager owns work breakdown, sequencing, dependencies and delivery tracking.
- **Selective activation**: a deterministic planner assigns Tier 1 (up to 2 specialists), Tier 2 (3-5) or Tier 3 (full delivery). Delegation to a specialist outside the activated plan is blocked; only the QA gate is always admitted.
- **Forward-only delegation DAG** (PM to BA to UI/UX to PjM to Backend to Frontend to DevOps to QA to SEO, plus coordinator fan-out), so delegation cycles are structurally impossible. `maxDelegationDepth` is 2.

### Collaboration

- `multi_agent_system/core/specialist_collaboration.py` runs bounded meetings: independent positions first (no groupthink), then constructive peer critique with evidence-backed objections, then lead resolution and action items. Participants are capped at 4, rounds at 3.
- Unresolved blocking objections escalate instead of being silently resolved.

### Persistence, recovery and verification

- New `task_checkpoints` table; Python persists `TRIAGE` and `VERIFICATION` checkpoints through the HMAC-signed internal API. BullMQ retries reload the latest checkpoint and continue rather than restarting.
- `POST /api/v1/tasks/:taskId/resume` requeues a failed task from its checkpoint, with its own usage reservation.
- Failed agent runs retry twice with a diagnosis-first instruction that forbids blind repetition.
- Tier 2+ tasks run the independent reviewer; a `rejected` verdict fails the task with the defects listed instead of claiming completion.
- New `task_collaboration_records` table records meetings, critiques, decisions and escalations, and links resolved decisions to `project_decisions`.

### Skills

- `multi_agent_system/skills/vendor_sync.py` vendors 22 pinned `SKILL.md` files and the UI/UX Pro Max design catalog with per-file SHA-256 in `MANIFEST.json`. `SkillManager` refuses any file whose hash does not match and wraps every skill body as untrusted data.
- Sources: `obra/superpowers` (12 skills), `anthropics/skills` (2), `supabase/agent-skills` (1), `Illyism/seo-skills` (6), `microsoft/playwright-cli` (1), plus the `nextlevelbuilder/ui-ux-pro-max-skill` catalogs behind a read-only `ui_ux_catalog_search` tool.
- `vercel-labs/agent-skills` is deliberately **not** vendored: the repository publishes no licence, so redistribution is not permitted.

### FastAPI `get_logger()` fix

FastAPI 0.165 calls `opentelemetry._logs.get_logger()` positionally; `opentelemetry-api` 1.46 made those arguments keyword-only. Every internal HTTP request raised:

```
TypeError: get_logger() takes 1 positional argument but 3 positional arguments (and 1 keyword-only argument) were given
```

This was not only test noise: it broke the AI engine's internal API at runtime under the resolved dependency set. Noa configures no OpenTelemetry SDK, exporter or collector, so FastAPI's native telemetry emits nothing. The internal app now disables tracing/metrics/logs, and passes the kwarg only when the installed FastAPI supports it so the `fastapi>=0.115.0` floor still works.

## Verification

Backend (`backend/api`, PostgreSQL 16 + Redis, migrations applied to a fresh database):

```
npm run typecheck         # clean
npx prisma migrate deploy # 10 migrations applied
npx prisma migrate diff   # "No difference detected." (zero schema drift)
npx vitest run            # 23 files, 130 tests passed
```

Python (`multi_agent_system/tests`):

```
python3 -m pytest multi_agent_system/tests -q   # 113 passed
```

Before this branch the Python suite was 103 passed / 10 failed; all 10 failures were the `get_logger()` crash fixed here.

New tests:

- `backend/api/tests/web-dev-team-catalog.test.ts` — roster, delegation DAG acyclicity, tool and limit bounds, other teams untouched.
- `backend/api/tests/web-dev-checkpoints.test.ts` — checkpoint round-trip, cross-workspace rejection, meeting/decision persistence linked to `project_decisions`, resume-from-checkpoint.
- `multi_agent_system/tests/test_web_dev_department.py` — tiered triage, meeting critique/escalation, skill hash verification and role scoping, reference path-traversal rejection, catalog search, HMAC signing and secret redaction on checkpoint writes.

## Rollout

1. Apply the migration (included).
2. Set `WEB_DEV_TEAM_V2_ENABLED=true` in staging and run one Tier 1 and one Tier 3 task.
3. Enable in production.

Rollback: unset the flag. The new tables are additive and unused when it is off.

Design notes live in `docs/WEB_DEVELOPMENT_TEAM.md`.
