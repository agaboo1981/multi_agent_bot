# App Development Department (v2)

The app department is a thirteen-specialist team plus the existing independent QA
gate. It runs on Noa's existing orchestration, model router, skills, task queue,
approvals, and billing — no parallel infrastructure.

## Roster

| Role key | Responsibility |
| --- | --- |
| `app_development_lead` | Coordinator: technology triage, specialist activation, arbitration, consolidation |
| `app_product_manager` | Vision, user stories, platform scope trade-offs, acceptance criteria (what/why) |
| `app_project_manager` | Work breakdown, dependencies, sequencing, delivery tracking (how/when) |
| `app_ui_ux_designer` | Mobile flows, HIG/Material 3 design systems, accessibility |
| `app_architect` | Stack selection, architecture, state management, offline/sync strategy |
| `app_android_developer` | Kotlin, Jetpack Compose, Android platform APIs |
| `app_ios_developer` | Swift, SwiftUI, Apple platform APIs |
| `app_cross_platform_developer` | React Native/Expo and Flutter |
| `app_backend_developer` | Mobile APIs, auth, databases, push notifications, synchronisation |
| `app_qa_engineer` | Functional and automated testing, regression, device compatibility |
| `app_security_engineer` | OWASP MASVS audit, secure storage, authentication, permissions |
| `app_release_devops_engineer` | Build automation, signing, CI/CD, store rollout, monitoring |
| `app_performance_engineer` | Startup, memory, battery, network, rendering optimisation |
| `app_qa_specialist` | Independent final quality gate (never delegates, never rewrites production code) |

## Technology-aware activation

`plan_app_development_task` (Python) detects one stack before choosing specialists,
so a single-platform or cross-platform request never bills three client developers:

| Detected stack | Activated client developer |
| --- | --- |
| `native_android` | `app_android_developer` |
| `native_ios` | `app_ios_developer` |
| `react_native_expo` | `app_cross_platform_developer` |
| `flutter` | `app_cross_platform_developer` |
| `dual_native` | `app_android_developer` + `app_ios_developer` |
| `mobile_backend_only` | none (`app_backend_developer` only) |
| `unspecified` | `app_architect` + `app_cross_platform_developer` (architect decides the stack) |

Cross-platform signals win over individual platform mentions; only an explicit
dual-native request activates two native developers.

- **Tier 1** — up to 2 specialists, no meeting.
- **Tier 2** — 3–5 specialists, no meeting by default (cross-functional feature).
- **Tier 3** — 6+ specialists, one bounded meeting (full delivery).

Delegation is restricted to the activated plan. The only exception is the QA gate,
which always runs separately for tier 2 and above.

## Delegation graph

Delegation is a forward-only DAG following
PM → PjM → UI/UX → Architect → Backend → Platform developer → Security → Performance
→ QA → Release, plus the coordinator delegating to anyone. Cycles are impossible,
lateral consultation is relayed by the coordinator, and maximum depth is 2.

## Skills

External skills are vendored, pinned, and hash-verified. Never fetch skills at runtime.

| Pack | Skills | License |
| --- | --- | --- |
| `obra/superpowers` | 12 procedural skills (brainstorming, writing-plans, TDD, systematic-debugging, verification-before-completion, …) | MIT |
| `android/skills` | `navigation-3`, `jetpack-compose-performance`, `android-permissions-security`, `testing-setup`, `play-policy-insights` | Apache-2.0 |
| `expo/skills` | `expo-project-structure`, `expo-router`, `expo-native-ui`, `expo-data-fetching`, `eas-workflows`, `eas-app-stores`, `eas-update` | MIT |
| `AvdLee/SwiftUI-Agent-Skill` | `swiftui-expert-skill` | MIT |
| `callstackincubator/agent-skills` | `react-native-best-practices`, `react-navigation`, `github-actions` | MIT |
| `thienqo/flutter-skills` | `flutter-architecture`, `flutter-state-management`, `flutter-testing`, `flutter-performance`, `flutter-build-release` | BSD-3-Clause |
| builtin | `mobile_e2e_testing`, `mobile_security_masvs`, `mobile_release_engineering` | repository-owned |
| `nextlevelbuilder/ui-ux-pro-max-skill` | design catalogs including `stacks/{react-native,flutter,swiftui,jetpack-compose}.csv`, queried through `ui_ux_catalog_search` | MIT |

Deliberately **not** vendored: `dpearson2699/swift-ios-skills` (PolyForm Perimeter 1.0.0
is not OSI-permissive), MobSF (GPL-3.0, containerised scanner), and OWASP MASVS/MASTG
text (CC-BY-SA-4.0). Maestro, Detox, Appium, Fastlane and MobSF are referenced as tools
inside the builtin skills rather than installed into the Python engine.

Refresh the catalog with `python3 multi_agent_system/skills/vendor_sync.py`. It rewrites
`MANIFEST.json` with commit pins, SHA-256 hashes, licenses, and allowed agents.
`SkillManager` refuses any vendored file whose hash does not match.

## Execution discipline

- **Checkpoints:** the executor persists `TRIAGE`, `MEETING`, and `VERIFICATION` checkpoints
  through the HMAC-signed internal API. BullMQ retries and `POST /api/v1/tasks/:id/resume`
  reload the latest checkpoint; a resumed `MEETING` checkpoint is not re-run or re-billed.
- **Recovery:** a failed agent run retries up to twice with a diagnosis-first instruction
  that forbids blind repetition.
- **Verification:** tier 2+ tasks run `app_qa_specialist`; a `rejected` verdict fails the
  task with the defects and no completion claim.
- **Approval:** store submission, production OTA updates, signing-key operations,
  destructive file operations, and resource modification require human approval.

## Configuration

`APP_DEV_TEAM_V2_ENABLED` (default `false`) enables the thirteen-specialist plan,
technology triage, meetings, checkpoint resume, and QA gate for the app team. The web
department keeps its own `WEB_DEV_TEAM_V2_ENABLED` flag and the two toggle independently.

With the flag off the engine keeps the original topology and cost bounds
(`mobile_app_engineer` + `app_qa_specialist`, delegation depth 1, 2 agent calls,
32k tokens, 3 attempts).

## Database and API

No schema change was needed. The department reuses `task_checkpoints` and
`task_collaboration_records`:

- Internal: `POST/GET /internal/v1/tasks/:taskId/checkpoints`,
  `POST /internal/v1/tasks/:taskId/collaborations`.
- Public: `GET /api/v1/tasks/:taskId` returns `latestCheckpoint`, `collaborationRecords`,
  and `specialistPlan`; `POST /api/v1/tasks/:taskId/resume` requeues a failed task.
