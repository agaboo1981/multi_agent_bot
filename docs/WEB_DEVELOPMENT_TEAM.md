# Web Development Department (v2)

The web department is a nine-specialist team plus the existing coordinator and an
independent quality gate. It runs on Noa's existing orchestration, model router,
skills, task queue, approvals, and billing — no parallel infrastructure.

## Roster

| Role key | Responsibility |
| --- | --- |
| `web_architect_engineer` | Coordinator: triage, specialist activation, arbitration, consolidation |
| `web_product_manager` | Vision, user stories, prioritisation, acceptance criteria (what/why) |
| `web_project_manager` | Work breakdown, sequencing, dependencies, delivery tracking (how/when) |
| `web_business_analyst` | Workflows, data flows, business rules, functional specs |
| `web_ui_ux_designer` | User flows, design systems, responsive and WCAG 2.2 AA requirements |
| `web_frontend_developer` | Interfaces, components, state, API integration |
| `web_backend_developer` | APIs, schemas/migrations, auth, business logic |
| `web_qa_engineer` | Test strategy, functional/E2E coverage, defect reporting |
| `web_devops_engineer` | CI/CD, infrastructure, deployment runbooks, monitoring |
| `web_seo_content_specialist` | Technical SEO, structured data, content structure |
| `web_qa_reviewer` | Independent quality gate (never delegates, never rewrites production code) |

Product and project management are deliberately separate: the Product Manager owns
value and scope, the Project Manager owns sequencing and delivery tracking.

## Selective activation

`plan_web_development_task` (Python) and the coordinator prompt derive a tier from the
objective:

- **Tier 1** — up to 2 specialists, no meeting (targeted fixes).
- **Tier 2** — 3–5 specialists, no meeting by default (cross-functional feature).
- **Tier 3** — 6+ specialists, one bounded meeting (full delivery).

Delegation is restricted to the activated plan. The only exception is the QA gate,
which always runs separately for tier 2 and above.

## Delegation graph

Delegation is a forward-only DAG following the execution order
(PM → BA → UI/UX → PjM → Backend → Frontend → DevOps → QA → SEO), plus the coordinator
delegating to anyone. Cycles are impossible and lateral consultation is relayed by the
coordinator. Maximum delegation depth is 2.

## Skills

External skills are vendored, pinned, and hash-verified. Never fetch skills at runtime.

| Pack | Skills | License |
| --- | --- | --- |
| `obra/superpowers` | 12 procedural skills (brainstorming, writing-plans, TDD, systematic-debugging, verification-before-completion, …) | MIT |
| `anthropics/skills` | `frontend-design`, `webapp-testing` | Apache-2.0 |
| `supabase/agent-skills` | `supabase-postgres-best-practices` | MIT |
| `Illyism/seo-skills` | `seo-title-optimization`, `on-page`, `internal-linking`, `blog-refresher`, `customer-journey`, `unslop-seo` | MIT |
| `microsoft/playwright-cli` | `playwright-cli` | Apache-2.0 |
| `nextlevelbuilder/ui-ux-pro-max-skill` | design catalog data (queried through `ui_ux_catalog_search`) | MIT |

`vercel-labs/agent-skills` is intentionally **not** vendored: the repository publishes no
license text, so redistribution is not permitted without clarification.

Refresh the catalog with `python3 multi_agent_system/skills/vendor_sync.py`. It rewrites
`MANIFEST.json` with commit pins, SHA-256 hashes, and licenses. `SkillManager` refuses any
vendored file whose hash does not match, and wraps every skill body in
`<untrusted_data>` markers.

## Execution discipline

- **Checkpoints:** the executor persists `TRIAGE` and `VERIFICATION` checkpoints through
  the HMAC-signed internal API. BullMQ retries and `POST /api/v1/tasks/:id/resume` reload
  the latest checkpoint and continue instead of restarting.
- **Recovery:** a failed agent run retries up to twice with a diagnosis-first instruction
  that forbids blind repetition.
- **Verification:** tier 2+ tasks run the independent reviewer; a `rejected` verdict fails
  the task with the defects and no completion claim.
- **Honesty:** specialists must attach evidence and report exact blockers; the gate
  conditions the task on that evidence.

## Configuration

`WEB_DEV_TEAM_V2_ENABLED` (default `false`) enables the nine-specialist plan, meetings,
checkpoint resume, and QA gate for the web team. Other teams are unaffected.

With the flag off the engine pins the original topology and cost bounds: the coordinator
may delegate only to `web_qa_reviewer`, delegation depth stays at 1, and the team keeps
the 2-call / 32k-token / 3-attempt limits. Enabling the department is therefore an
explicit rollout decision, not a silent cost increase.

## Database and API

- `task_checkpoints` — `(taskId, attempt, stepIndex)` unique, `state_json` powers resume.
- `task_collaboration_records` — meetings, critiques, decisions, escalations, handovers;
  `project_decision_id` links resolved decisions to `project_decisions`.
- Internal: `POST/GET /internal/v1/tasks/:taskId/checkpoints`, `POST /internal/v1/tasks/:taskId/collaborations`.
- Public: `GET /api/v1/tasks/:taskId` now returns `latestCheckpoint` and
  `collaborationRecords`; `POST /api/v1/tasks/:taskId/resume` requeues a failed task from
  its checkpoint.
