# User Twin Frontend–Backend Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the frontend's local mocks with the real Fastify backend, Clerk authentication and the Python AI engine so that onboarding, profile, Twin conversations and memory work end to end for real, isolated users.

**Architecture:** The Next.js app authenticates with Clerk and calls the Fastify API with a Clerk bearer token. Fastify owns all persistence (Prisma/PostgreSQL) and access control. A Twin message is stored immediately, a BullMQ job asks the Python engine for a reply over an HMAC‑signed internal HTTP call, the reply is stored, and the existing memory‑extraction queue runs afterwards. The frontend polls the pending reply, so nothing blocks the UI. Python never touches PostgreSQL; it keeps pulling user context from the existing `GET /internal/v1/users/:userId/twin-context` endpoint.

**Tech Stack:** Next.js 16.5 / React 19.3 / TypeScript, `@clerk/nextjs`; Fastify 5, `@clerk/fastify`, Prisma 6, BullMQ 6 / ioredis, Zod 3, Vitest 3; Python 3 (`multi_agent_system`), httpx, pydantic, pytest; PostgreSQL and Redis (existing WSL installs); Playwright + `@clerk/testing` for journeys.

**Spec:** The integration brief "FRONTEND–BACKEND INTEGRATION: USER TWIN PLATFORM" (sections 1–13), plus the code as of commit `fa039f5`.

## Global Constraints

- Preserve the stack: Next.js + TS frontend, Fastify + TS backend, Python AI engine, PostgreSQL + Prisma, Redis + BullMQ, Clerk, S3-compatible storage. No new microservices, no rewrites.
- The TypeScript backend owns persistence and access control. Python must not access the application database.
- User identity comes only from the verified Clerk session (`getAuth(request)`); never from client-supplied user IDs. Workspace selection via `x-workspace-id` is only honoured after a membership check (already implemented in `auth.guard.ts`).
- Do not store Twin memories or profile data in Clerk metadata.
- Preserve the 10 onboarding questions, their keys and order (`identity_intro` … `consider_or_avoid`), which already match between `frontend/lib/onboarding/questions.ts` and `backend/api/src/modules/onboarding/questions.v1.ts`.
- Preserve the landing page, dashboard/workspace layout, Aurora Field identity and existing components. New UI uses only existing primitives in `frontend/components/ui/*` and existing design tokens.
- No streaming in this milestone (backend has no streaming path); non-streaming with a pending state.
- Never commit `.env` files; never expose server secrets via `NEXT_PUBLIC_*`.
- Reuse the PostgreSQL and Redis already installed in WSL; do not install duplicates.
- No billing, no specialist-team features, no new product features beyond what the brief lists.
- Next.js 16 has breaking changes: before writing frontend code, read the relevant guide in `frontend/node_modules/next/dist/docs/` (per `frontend/AGENTS.md`), in particular the middleware → `proxy.ts` rename.

## Review Focus

1. **Double send / double click on "Send"** → exactly one user message and one reply. Pinned by `clientMessageId` uniqueness test in Task 3.
2. **Python engine slow, down or erroring** → assistant message ends `failed` with a retry affordance, the UI never hangs. Pinned by worker failure test in Task 4 and the UI test in Task 9.
3. **Clerk token expires while a reply is pending** → the poller refreshes the token via `getToken()`; a hard 401 sends the user to `/sign-in?redirect_url=…` without losing the draft. Pinned in Task 7.
4. **User says "don't remember this" or shares health/financial details** → no memory saved, or saved only as unconfirmed/high-sensitivity and never fed back to the Twin. Pinned in Task 4 (memory-after-reply test) and Task 11.
5. **Guessing another user's conversation/memory UUID** → 404 (not 403, no existence leak). Pinned in Tasks 3 and 11.

---

## Findings That Drive This Plan

| Area | Current state | Consequence |
|---|---|---|
| Frontend auth | `frontend/lib/api/session.ts` is a localStorage mock; `@clerk/nextjs` is not installed. | Task 6 wires Clerk and deletes the mock session. |
| Frontend data | `frontend/lib/api/milestone.ts` exports `MockMilestoneApi`; a commented `FetchMilestoneApi` exists. Its `completeOnboarding` posts to `/api/v1/profile` — wrong; backend route is `POST /api/v1/onboarding/complete`. | Task 7 enables the real client and fixes the route. |
| API methods take a `MockSession` | Pages call `api.x(session, …)`. | Task 7 changes the first parameter to a token getter. |
| Backend endpoints present | `GET /api/v1/auth/me`, onboarding (`GET /`, `POST /answers`, `GET /progress`, `POST /complete`), profile (`GET`, `PATCH`), memories (`GET`, `PATCH/DELETE /:id`, `GET/PATCH /settings`, `POST /events`), learning (`POST /natural`, `GET /check-ins`, `POST /check-ins/respond`), internal twin-context, `/healthz`. | Source of truth; consumed as-is. |
| Conversations | **No** Conversation/Message models or routes in the backend; **no** chat UI in the frontend (`/app/twin` is a profile page). | Tasks 2–4 add the backend; Task 9 adds a minimal chat surface (see Decision D1). |
| Python engine | No HTTP server. Entry is Telegram (`main.py`). `Orchestrator.execute_task(instruction, agent_name, session_id, twin_user_id, workspace_id, …)` already fetches Twin context through `UserTwinContextClient`. History is kept in Python's own SQLite keyed by `session_id`. | Task 5 adds a small HMAC-authenticated internal HTTP entrypoint in the existing package (not a new service). |
| Tool exposure | The `manager` agent can reach `shell_exec`, `python_exec`, `file_write`, MCP etc. | Architectural blocker for web users: Task 5 enforces a web-channel tool allowlist via `core/permissions.py`. |
| Memory extraction | TS worker (`memory.queue.ts`) already extracts, respects `automaticMemoryEnabled` and `askBeforeSensitive`, and is started in `server.ts`. Nothing enqueues it yet from conversations. | Task 4 enqueues after each persisted reply. No second pipeline. |
| Memory UI | None in the frontend. | Decision D2. |
| CORS | `origin: true` (reflects any origin). | Task 1 restricts to an allowlist. |
| Clerk claims | `defaultClerkAuthResolver` reads `email`/`full_name` from session claims, which Clerk does not include by default. | Task 0 configures a session-token template; Task 1 adds a fallback fetch. |
| Clerk webhooks | Not implemented; user rows are provisioned lazily on first request (works). | Task 10 adds `user.updated`/`user.deleted` sync only. |
| Dependencies | `node_modules` not installed in either app. | Task 0 baseline. |

### Decisions taken (change before execution if you disagree)

- **D1 – Chat surface.** The brief requires the Twin conversation flow but no chat UI exists. Plan: add one route, `/app/twin/chat`, built from existing `Textarea`, `Button`, `AppSidebar` and Aurora tokens, plus one sidebar link. No other new UI. Alternative: embed the thread inside `/app/twin` (same components, different file).
- **D2 – Memory UI.** Backend memory endpoints exist; no frontend exists. Plan: add `/app/twin/memory` with list, edit, delete and the four settings toggles, using existing primitives. Alternative: verify memory only through API tests (Journey D still passes) and skip the page.
- **D3 – Python transport.** Add a FastAPI app served by uvicorn inside `multi_agent_system` (pydantic is already a dependency), started with `python -m multi_agent_system.main --mode internal-api`. Backend → Python is called from a BullMQ worker, not from the request handler.
- **D4 – Auth UI.** Keep the existing custom forms in `AuthShell` and drive them with Clerk's `useSignIn`/`useSignUp` hooks (adds an email-code verification step and `/sso-callback`). Alternative with less code: mount Clerk `<SignIn/>`/`<SignUp/>` inside `AuthShell` with an `appearance` theme — faster but visually less faithful.
- **D5 – Mocks.** Delete `MockMilestoneApi` and the mock session from runtime code. No mock path remains in production builds.

---

## File Structure

**Backend (`backend/api`)**
- Modify `src/app.ts` — CORS allowlist, register conversation and webhook routes, accept injected `twinReplyQueue`.
- Modify `src/server.ts` — start the twin-reply worker beside the memory worker.
- Create `src/config/env.ts` — Zod-validated env (`loadEnv(): AppEnv`).
- Modify `src/modules/auth/auth.guard.ts` — fallback to Clerk Backend API for email/name when claims lack them (only on first provisioning).
- Create `src/modules/conversations/conversations.routes.ts` — HTTP layer.
- Create `src/modules/conversations/conversations.service.ts` — Prisma access, ownership checks.
- Create `src/modules/conversations/conversations.schemas.ts` — Zod schemas + exported TS types (shared contract).
- Create `src/modules/twin/twin.queue.ts` — BullMQ queue + worker for replies.
- Create `src/modules/twin/ai-engine.client.ts` — HMAC-signed call to Python.
- Create `src/shared/internal-signature.ts` — `signInternalRequest` (extracted from the guard's canonical string so both directions use one implementation).
- Create `src/modules/webhooks/clerk.webhook.ts` — Svix-verified Clerk webhook.
- Modify `prisma/schema.prisma` + new migration `prisma/migrations/<ts>_conversations/`.
- Modify `.env.example`.
- Tests: `tests/conversations.test.ts`, `tests/twin-queue.test.ts`, `tests/security.test.ts`, `tests/clerk-webhook.test.ts`; modify `tests/helpers/test-app.ts` (truncate new tables, inject fake queue).

**Python (`multi_agent_system`)**
- Create `integrations/internal_api.py` — FastAPI app with `POST /internal/v1/twin/respond` and `GET /internal/healthz`.
- Modify `core/user_twin_context.py` — add `verify_internal_request(...)`.
- Modify `core/permissions.py` — `WEB_TWIN_TOOL_ALLOWLIST` and channel-aware check.
- Modify `main.py` — `--mode internal-api`.
- Modify `requirements.txt` — `fastapi`, `uvicorn`.
- Tests: `tests/test_internal_api.py`.

**Frontend (`frontend`)**
- Modify `package.json` — `@clerk/nextjs`; dev: `@playwright/test`, `@clerk/testing`.
- Create `proxy.ts` (Next 16 name for middleware; confirm in local docs) — `clerkMiddleware` protecting `/app(.*)`.
- Modify `app/layout.tsx` — `<ClerkProvider>`.
- Modify `app/sign-in/page.tsx`, `app/sign-up/page.tsx`; create `app/sso-callback/page.tsx`.
- Modify `components/app/SessionProvider.tsx`, `components/app/RequireSession.tsx`.
- Delete `lib/api/session.ts`; remove `MockMilestoneApi`/`DEMO_ACCOUNT_EMAIL` from `lib/api/milestone.ts`.
- Create `lib/api/client.ts` — `apiFetch`, `ApiError`, retry policy.
- Modify `lib/api/milestone.ts` — real `FetchMilestoneApi`.
- Create `lib/api/conversations.ts`, `lib/api/memories.ts`.
- Modify `app/app/page.tsx`, `app/app/onboarding/page.tsx`, `app/app/twin/page.tsx` — new call signature only.
- Create `app/app/twin/chat/page.tsx`, `components/twin/MessageList.tsx`, `components/twin/Composer.tsx` (D1).
- Create `app/app/twin/memory/page.tsx` (D2).
- Modify `components/app/AppSidebar.tsx` — two links.
- Create `.env.example`.
- E2E: `e2e/journeys.spec.ts`, `playwright.config.ts`.

**Docs / scripts**
- Create `docs/LOCAL_INTEGRATION.md` — exact run commands and env matrix.
- Modify root `.env.example` — Python internal-API vars.

**Parallelisation (subagents, disjoint write sets):** after Task 2 lands the contract, run three streams in parallel — **Backend** (Tasks 1, 3, 4, 10, 11 backend tests), **Python** (Task 5), **Frontend** (Tasks 6–9). Task 12 (E2E) runs after all three merge. The coordinator reviews each task diff before the next starts.

---

### Task 0: Baseline environment and Clerk configuration

**Files:** none committed except `docs/LOCAL_INTEGRATION.md` (started here, finished in Task 13).

- [ ] **Step 1: Verify existing WSL services, do not install new ones**

Run: `pg_isready -h 127.0.0.1 -p 5432 && redis-cli -h 127.0.0.1 ping && psql --version && redis-server --version`
Expected: `accepting connections`, `PONG`, versions printed. If either fails, inspect `sudo service postgresql status` / `sudo service redis-server status` and config (`/etc/postgresql/*/main/postgresql.conf` `listen_addresses`, `pg_hba.conf`; `/etc/redis/redis.conf` `bind`, `requirepass`) — start or fix, do not reinstall.

- [ ] **Step 2: Create app and test databases in the existing cluster**

Run: `sudo -u postgres psql -c "CREATE ROLE user_twin LOGIN PASSWORD '<local-password>';" -c "CREATE DATABASE user_twin OWNER user_twin;" -c "CREATE DATABASE user_twin_test OWNER user_twin;"`
Expected: `CREATE ROLE`, `CREATE DATABASE` ×2 (skip any that already exist).

- [ ] **Step 3: Install dependencies and record the baseline**

Run: `cd backend/api && npm ci && npx prisma generate && npx prisma migrate deploy && npm run typecheck && npm test`
Run: `cd frontend && npm ci && npm run typecheck && npm run lint && npm run build`
Run: `python -m pip install -r requirements.txt && pytest multi_agent_system/tests -q`
Expected: record pass/fail counts in `docs/LOCAL_INTEGRATION.md` under "Baseline". Pre-existing failures are noted, not silently fixed, unless they block integration.

- [ ] **Step 4: Configure Clerk (dashboard, development instance)**

Enable Email + password, Google and GitHub social connections. Under **Sessions → Customize session token** add claims:
```json
{ "email": "{{user.primary_email_address}}", "full_name": "{{user.full_name}}" }
```
Create a webhook endpoint `https://<tunnel-or-host>/api/webhooks/clerk` subscribed to `user.updated`, `user.deleted`; copy its signing secret. Record which social providers are actually configured — Journey A only tests those.

---

### Task 1: Backend configuration hardening (env, CORS, health)

**Files:**
- Create: `backend/api/src/config/env.ts`
- Modify: `backend/api/src/app.ts:37` (CORS), `backend/api/src/app.ts:77-80` (health)
- Modify: `backend/api/.env.example`
- Test: `backend/api/tests/security.test.ts` (created here, extended in Task 11)

**Interfaces:**
- Produces: `loadEnv(source?: NodeJS.ProcessEnv): AppEnv` where `AppEnv = { DATABASE_URL: string; REDIS_URL: string; CLERK_PUBLISHABLE_KEY: string; CLERK_SECRET_KEY: string; CLERK_WEBHOOK_SIGNING_SECRET?: string; INTERNAL_SERVICE_SECRET: string /* min 32 */; AI_ENGINE_URL: string /* url */; AI_ENGINE_TIMEOUT_MS: number /* default 90000 */; CORS_ORIGINS: string[] /* comma-split */; PORT: number; HOST: string; NODE_ENV: "development"|"test"|"production" }`.
- Produces: `BuildAppOptions.corsOrigins?: string[]`.

- [ ] **Step 1: Write failing tests**

```ts
it("rejects a disallowed CORS origin", async () => {
  const res = await ctx.app.inject({ method: "OPTIONS", url: "/api/v1/auth/me",
    headers: { origin: "https://evil.example", "access-control-request-method": "GET" } });
  expect(res.headers["access-control-allow-origin"]).toBeUndefined();
});
it("allows the configured frontend origin", async () => { /* origin http://localhost:3000 → header equals it */ });
it("loadEnv throws when INTERNAL_SERVICE_SECRET is shorter than 32 chars", () => {
  expect(() => loadEnv({ ...validEnv, INTERNAL_SERVICE_SECRET: "short" })).toThrow(/INTERNAL_SERVICE_SECRET/);
});
```

- [ ] **Step 2: Run** `npm test -- security` → FAIL.
- [ ] **Step 3: Implement** `loadEnv` with Zod; `cors` registered with `origin: options.corsOrigins ?? loadEnv().CORS_ORIGINS`, `credentials: false` (bearer tokens, no cookies cross-origin), `allowedHeaders: ["authorization","content-type","x-workspace-id"]`. `/healthz` returns `{ status, db: "ok", redis: "ok"|"down" }` (Redis via `queue.client.ping()` when a queue exists). Add to `.env.example`: `AI_ENGINE_URL=http://127.0.0.1:8100`, `AI_ENGINE_TIMEOUT_MS=90000`, `CORS_ORIGINS=http://localhost:3000`, `CLERK_WEBHOOK_SIGNING_SECRET=whsec_CHANGE_ME`.
- [ ] **Step 4: Run** `npm test && npm run typecheck` → PASS.
- [ ] **Step 5: Add identity fallback in `auth.guard.ts`.** In `provisionLocalUserAndWorkspace` only (first sight of a user), if `identity.email` is null and a real Clerk client is configured, call `clerkClient.users.getUser(clerkUserId)` for primary email and full name. Never on every request. Test via the injected resolver path (resolver returns no email → user still provisioned with displayName "User"; fallback is unit-tested with a stubbed client).
- [ ] **Step 6: Commit** `feat(api): validated env, CORS allowlist, health detail`.

---

### Task 2: Conversation data model and shared contract

**Files:**
- Modify: `backend/api/prisma/schema.prisma`
- Create: migration `backend/api/prisma/migrations/<timestamp>_conversations/migration.sql` (via `npx prisma migrate dev --name conversations`)
- Create: `backend/api/src/modules/conversations/conversations.schemas.ts`
- Modify: `backend/api/tests/helpers/test-app.ts` (add `messages, conversations` to the TRUNCATE list, first)

**Interfaces — Produces (the contract every other stream codes against):**

Prisma:
```prisma
enum MessageRole   { user assistant }
enum MessageStatus { pending completed failed }

model Conversation {
  id            String   @id @default(uuid()) @db.Uuid
  userId        String   @map("user_id") @db.Uuid
  workspaceId   String   @map("workspace_id") @db.Uuid
  title         String?  @db.VarChar(200)
  lastMessageAt DateTime? @map("last_message_at")
  createdAt     DateTime @default(now()) @map("created_at")
  updatedAt     DateTime @updatedAt @map("updated_at")
  archivedAt    DateTime? @map("archived_at")
  // relations to User, Workspace (onDelete: Cascade), messages
  @@index([userId, workspaceId, lastMessageAt])
  @@map("conversations")
}

model Message {
  id              String        @id @default(uuid()) @db.Uuid
  conversationId  String        @map("conversation_id") @db.Uuid
  userId          String        @map("user_id") @db.Uuid
  workspaceId     String        @map("workspace_id") @db.Uuid
  role            MessageRole
  status          MessageStatus @default(completed)
  content         String        @db.Text
  clientMessageId String?       @map("client_message_id") @db.VarChar(80)
  replyToId       String?       @map("reply_to_id") @db.Uuid
  errorCode       String?       @map("error_code") @db.VarChar(80)
  createdAt       DateTime      @default(now()) @map("created_at")
  completedAt     DateTime?     @map("completed_at")
  @@unique([conversationId, clientMessageId])
  @@index([conversationId, createdAt])
  @@map("messages")
}
```

Zod + TS (`conversations.schemas.ts`), the frontend mirrors these types in `frontend/lib/api/conversations.ts`:
```ts
export const createConversationSchema = z.object({ title: z.string().trim().min(1).max(200).optional() });
export const sendMessageSchema = z.object({
  content: z.string().trim().min(1).max(8000),
  clientMessageId: z.string().trim().min(8).max(80),
});
export const listMessagesQuery = z.object({
  before: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type MessageDTO = { id: string; conversationId: string; role: "user"|"assistant";
  status: "pending"|"completed"|"failed"; content: string; createdAt: string;
  completedAt: string|null; errorCode: string|null; replyToId: string|null };
export type ConversationDTO = { id: string; title: string|null; createdAt: string;
  lastMessageAt: string|null; lastMessagePreview: string|null };
```

- [ ] **Step 1:** Add models + back-relations on `User`/`Workspace`; run `npx prisma migrate dev --name conversations` → migration created, `prisma generate` succeeds.
- [ ] **Step 2:** Add schemas file; run `npm run typecheck` → PASS.
- [ ] **Step 3: Commit** `feat(api): conversation and message models`.

---

### Task 3: Conversation routes with ownership enforcement

**Files:**
- Create: `backend/api/src/modules/conversations/conversations.service.ts`, `conversations.routes.ts`
- Modify: `backend/api/src/app.ts` (register; add `twinReplyQueue?: Queue<TwinReplyJobData>` to `BuildAppOptions`)
- Test: `backend/api/tests/conversations.test.ts`

**Interfaces:**
- Consumes: Task 2 types; `AuthContext` from `auth.guard.ts`; `TwinReplyJobData` from Task 4 (`{ assistantMessageId: string }`) — import type only.
- Produces (HTTP, all behind `authenticate`, all scoped `where: { userId: auth.userId, workspaceId: auth.workspaceId }`; foreign IDs → 404 `conversation_not_found`):

| Method & path | Body / query | Response |
|---|---|---|
| `GET /api/v1/conversations` | `?limit=20` | `200 { items: ConversationDTO[] }` ordered `lastMessageAt desc nulls last` |
| `POST /api/v1/conversations` | `createConversationSchema` | `201 { conversation: ConversationDTO }` |
| `GET /api/v1/conversations/:conversationId` | — | `200 { conversation }` |
| `GET /api/v1/conversations/:conversationId/messages` | `listMessagesQuery` | `200 { items: MessageDTO[] /* ascending */, hasMore: boolean }` |
| `POST /api/v1/conversations/:conversationId/messages` | `sendMessageSchema` | `202 { userMessage: MessageDTO, assistantMessage: MessageDTO /* status pending */ }`; same `clientMessageId` again → `200` with the original pair |
| `GET /api/v1/conversations/:conversationId/messages/:messageId` | — | `200 { message: MessageDTO }` (poll target) |
| `POST /api/v1/conversations/:conversationId/messages/:messageId/retry` | — | `202 { assistantMessage }` only when that assistant message is `failed`; else `409 message_not_retryable` |

Service functions: `listConversations(prisma, auth, limit)`, `createConversation(prisma, auth, input)`, `getOwnedConversation(prisma, auth, id): Promise<Conversation>` (throws `AppError(404,"conversation_not_found")`), `listMessages(prisma, auth, conversationId, query)`, `sendMessage(prisma, auth, conversationId, input): Promise<{ userMessage; assistantMessage; created: boolean }>` (single transaction: insert user msg, insert pending assistant msg with `replyToId`, bump `lastMessageAt`, set title from first 60 chars if null), `retryAssistantMessage(prisma, auth, conversationId, messageId)`. Route enqueues `twinReplyQueue.add("twin-reply", { assistantMessageId }, { jobId: assistantMessageId })` only when `created` is true; if the queue is absent → `503 ai_queue_unavailable` and the pending message is marked `failed` with `errorCode: "queue_unavailable"`.

- [ ] **Step 1: Write failing tests** (use `createTestClerkToken` and an in-memory fake queue `{ add: vi.fn() }`):
  - `creates and lists a conversation for the caller only` — user A creates; user B `GET /conversations` → `items: []`.
  - `returns 404 for another user's conversation` — B `GET /conversations/:idOfA` and `/messages` and `POST /messages` → 404 `conversation_not_found`.
  - `sendMessage persists user + pending assistant and enqueues once` — `202`, `assistantMessage.status === "pending"`, `queue.add` called once with `jobId === assistantMessage.id`.
  - `same clientMessageId is idempotent` — second POST → `200`, same IDs, `queue.add` still called once.
  - `rejects empty content and >8000 chars` → 400 `validation_error`.
  - `retry only allowed on failed` → 409 on pending; 202 after setting status failed.
  - `unauthenticated` → 401 on every route.
- [ ] **Step 2: Run** `npm test -- conversations` → FAIL.
- [ ] **Step 3: Implement** service and routes as specified.
- [ ] **Step 4: Run** `npm test && npm run typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(api): conversation endpoints with tenant scoping`.

---

### Task 4: Twin reply worker and AI-engine client

**Files:**
- Create: `backend/api/src/shared/internal-signature.ts`
- Modify: `backend/api/src/modules/internal/internal-auth.guard.ts` (use the shared canonical builder; behaviour unchanged)
- Create: `backend/api/src/modules/twin/ai-engine.client.ts`, `backend/api/src/modules/twin/twin.queue.ts`
- Modify: `backend/api/src/server.ts`
- Test: `backend/api/tests/twin-queue.test.ts`

**Interfaces:**
- Produces: `buildCanonical(timestamp: number, method: string, pathAndQuery: string): string` → `` `${timestamp}.${METHOD}.${pathAndQuery}` `` (identical to the existing guard and Python `sign_internal_request`).
- Produces: `signInternalRequest(secret: string, method: string, pathAndQuery: string, now?: number): { "x-internal-timestamp": string; "x-internal-signature": string }`.
- Produces: `interface AiEngineClient { respond(req: TwinRespondRequest): Promise<TwinRespondResponse> }`, `createAiEngineClient(env: { AI_ENGINE_URL; INTERNAL_SERVICE_SECRET; AI_ENGINE_TIMEOUT_MS }): AiEngineClient`.
  - `TwinRespondRequest = { userId: string; workspaceId: string; conversationId: string; messageId: string; message: string; history: { role: "user"|"assistant"; content: string }[] /* last 20 completed, oldest first */ }`
  - `TwinRespondResponse = { content: string; engineTaskId?: string }`
  - Errors: `AiEngineError` with `code: "ai_engine_timeout" | "ai_engine_unavailable" | "ai_engine_error"` and `retryable: boolean`.
- Produces: `TWIN_REPLY_QUEUE_NAME = "user-twin-replies"`, `interface TwinReplyJobData { assistantMessageId: string }`, `createTwinReplyQueue(redisUrl): Queue<TwinReplyJobData>` (attempts 2, exponential backoff 2000 ms), `createTwinReplyWorker(prisma, aiClient, memoryQueue | undefined, redisUrl): Worker` (concurrency 4), and the pure handler `processTwinReply(prisma, aiClient, memoryQueue, data): Promise<"completed"|"skipped"|"failed">` for tests.
- Consumes: `ConversationMemoryJobData`, `createMemoryQueue` from `memory.queue.ts`.

Handler behaviour: load assistant message + its `replyToId` user message; if status ≠ pending → `"skipped"`. Build history, call `aiClient.respond`. On success: in one transaction set `content`, `status: completed`, `completedAt`; bump conversation `lastMessageAt`. Then `memoryQueue.add("extract-conversation-memory", { userId, workspaceId, idempotencyKey: \`msg_${userMessage.id}\`, projectSlug: null, userMessage: userMessage.content, assistantMessage: content }, { jobId: \`${userId}__msg_${userMessage.id}\` })`. Settings gating stays in `persistExtractedMemories` (already checks `automaticMemoryEnabled`/`askBeforeSensitive`). On a non-retryable error, or on the final attempt: `status: failed`, `errorCode`, generic `content: ""`; never store engine stack traces.

- [ ] **Step 1: Write failing tests** with a stub `AiEngineClient` and fake memory queue:
  - `completes a pending reply and enqueues memory extraction` — status completed, content stored, memory `add` called with `idempotencyKey: "msg_<userMsgId>"`.
  - `marks failed with ai_engine_timeout on timeout` — stub throws `AiEngineError("ai_engine_timeout", retryable=false)` → status failed, `errorCode` set, memory queue not called.
  - `skips non-pending messages` → `"skipped"`, client not called.
  - `sends only this conversation's history` — seed two conversations; assert `history` excludes the other conversation and the pending message itself.
  - `signInternalRequest output is accepted by createInternalAuthGuard` — round-trip against `GET /internal/v1/users/:id/twin-context`.
- [ ] **Step 2: Run** `npm test -- twin-queue` → FAIL.
- [ ] **Step 3: Implement.** Client uses global `fetch` with `AbortSignal.timeout(AI_ENGINE_TIMEOUT_MS)`, `POST ${AI_ENGINE_URL}/internal/v1/twin/respond`, JSON body, signed headers over path `/internal/v1/twin/respond`. 5xx/network → retryable; 4xx → non-retryable. `server.ts` starts `createTwinReplyWorker` when `REDIS_URL` is set and passes `createTwinReplyQueue` into `buildApp`; shutdown closes both workers.
- [ ] **Step 4: Run** `npm test && npm run typecheck && npm run build` → PASS.
- [ ] **Step 5: Commit** `feat(api): async twin reply pipeline via BullMQ and Python engine`.

---

### Task 5: Python internal API entrypoint (no rewrite of the engine)

**Files:**
- Create: `multi_agent_system/integrations/internal_api.py`
- Modify: `multi_agent_system/core/user_twin_context.py` (add verifier next to `sign_internal_request`)
- Modify: `multi_agent_system/core/permissions.py`
- Modify: `multi_agent_system/main.py` (add `--mode internal-api`, reuse `startup_system` without starting Telegram)
- Modify: `requirements.txt` (`fastapi>=0.115`, `uvicorn>=0.30`)
- Modify: root `.env.example` (`INTERNAL_API_BASE_URL=http://127.0.0.1:4000`, `INTERNAL_SERVICE_SECRET=`, `AI_ENGINE_HOST=127.0.0.1`, `AI_ENGINE_PORT=8100`)
- Test: `multi_agent_system/tests/test_internal_api.py`

**Interfaces:**
- Consumes: `TwinRespondRequest`/`TwinRespondResponse` JSON from Task 4 (camelCase on the wire; pydantic models with `alias`).
- Produces: `verify_internal_request(secret: str, method: str, path_and_query: str, timestamp: str, signature: str, now: int | None = None, max_skew: int = 60) -> bool` (constant-time compare via `hmac.compare_digest`).
- Produces: `create_internal_app(orchestrator: Orchestrator, secret: str) -> FastAPI`.
- Produces: `POST /internal/v1/twin/respond` → calls
  `orchestrator.execute_task(instruction=req.message, agent_name="manager", session_id=f"web:{req.workspace_id}:{req.conversation_id}", twin_user_id=req.user_id, workspace_id=req.workspace_id, channel="web")` and returns `{"content": result.summary, "engineTaskId": task.task_id}`; `result.success is False` → HTTP 502 `{"error":"ai_engine_error"}`. `GET /internal/healthz` → `{"status":"ok"}` (signed too).
- Produces: `WEB_TWIN_TOOL_ALLOWLIST: frozenset[str]` in `permissions.py`, and an `ExecutionContext.channel: Literal["telegram","web"] = "telegram"` field honoured by the tool dispatcher: for `"web"` only allow-listed tools run. Initial allowlist: `memory_search`, `web_search`, `fetch_page`, `load_skill`. Explicitly excluded: `shell_exec`, `python_exec`, `file_write`, `file_read`, `file_list`, all `mcp_*`, `connector_*`, `box_*`, agent creation/management, `request_approval`.
- Unchanged: Twin context is still fetched by `UserTwinContextClient` (`INTERNAL_API_BASE_URL`, `INTERNAL_SERVICE_SECRET`) — Python still never touches PostgreSQL.

Note on history: Python's own SQLite history is keyed by `session_id`; namespacing by `web:{workspaceId}:{conversationId}` keeps users isolated. PostgreSQL remains the source of truth; the `history` field is accepted for future use but not required by the engine in this milestone (YAGNI) — only log its length.

- [ ] **Step 1: Write failing tests** (FastAPI `TestClient`, orchestrator replaced by a stub with an async `execute_task`):
  - `test_rejects_missing_signature` → 401.
  - `test_rejects_stale_timestamp` (now − 120 s) → 401.
  - `test_accepts_signature_from_node_format` — sign with `sign_internal_request` → 200, body `content` equals stub summary.
  - `test_session_id_is_namespaced_per_conversation` — stub records `session_id == "web:<ws>:<conv>"` and `twin_user_id`, `channel == "web"`.
  - `test_engine_failure_returns_502`.
  - `test_web_channel_blocks_shell_exec` — dispatcher with `channel="web"` refuses `shell_exec` with a permission error; `channel="telegram"` unchanged.
- [ ] **Step 2: Run** `pytest multi_agent_system/tests/test_internal_api.py -q` → FAIL.
- [ ] **Step 3: Implement.** Bind uvicorn to `AI_ENGINE_HOST` (default `127.0.0.1`, never `0.0.0.0` by default). Refuse to start if `INTERNAL_SERVICE_SECRET` < 32 chars.
- [ ] **Step 4: Run** `pytest multi_agent_system/tests -q` → PASS (no regressions in existing suites).
- [ ] **Step 5: Commit** `feat(engine): signed internal HTTP entrypoint with web tool allowlist`.

---

### Task 6: Clerk authentication in the frontend

**Files:**
- Modify: `frontend/package.json` (add `@clerk/nextjs` — pick the newest version whose peer deps accept `next@16.5` / `react@19.3`; check with `npm view @clerk/nextjs peerDependencies`)
- Create: `frontend/proxy.ts` (or `middleware.ts` if the local Next docs say so)
- Modify: `frontend/app/layout.tsx`, `frontend/app/sign-in/page.tsx`, `frontend/app/sign-up/page.tsx`
- Create: `frontend/app/sso-callback/page.tsx`
- Modify: `frontend/components/app/SessionProvider.tsx`, `frontend/components/app/RequireSession.tsx`
- Delete: `frontend/lib/api/session.ts`
- Create: `frontend/.env.example`

**Interfaces:**
- Produces (`SessionProvider.tsx`):
  ```ts
  type AppSession = { user: { id: string; clerkUserId: string; email: string|null; displayName: string };
                      workspace: { id: string; slug?: string; name?: string }; role: string };
  type SessionContextValue = { session: AppSession | null; loading: boolean; error: ApiError | null;
                               getToken: () => Promise<string | null>; signOut: () => Promise<void>;
                               refresh: () => Promise<void> };
  export function useSession(): SessionContextValue;
  ```
  `session` is the `GET /api/v1/auth/me` response once Clerk `isSignedIn`; `getToken` is Clerk's `useAuth().getToken`; `signOut` calls Clerk `signOut({ redirectUrl: "/sign-in" })`.
- Env: `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` (server only, used by `proxy.ts`), `NEXT_PUBLIC_API_URL=http://localhost:4000`, `NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in`, `NEXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up`.

- [ ] **Step 1:** Read `frontend/node_modules/next/dist/docs/` sections on proxy/middleware and on client components; note any API differences in the PR description.
- [ ] **Step 2:** `proxy.ts`: `clerkMiddleware` with `createRouteMatcher(["/app(.*)"])` → `auth.protect()`. Landing, `/sign-in`, `/sign-up`, `/sso-callback` stay public.
- [ ] **Step 3:** Sign-in/up per **D4**: existing form fields and `AuthShell` markup kept; submit handlers call `signIn.create({ identifier, password })` / `signUp.create({ emailAddress, password, firstName })` → `prepareEmailAddressVerification({ strategy: "email_code" })` → a code input rendered in the same `AuthShell` → `attemptEmailAddressVerification` → `setActive` → `router.replace("/app")`. Social buttons call `authenticateWithRedirect({ strategy: "oauth_google" | "oauth_github", redirectUrl: "/sso-callback", redirectUrlComplete: "/app" })`; render the GitHub button only if it is enabled (Clerk `useClerk().__unstable__environment` is unstable — instead gate it with `NEXT_PUBLIC_AUTH_GITHUB_ENABLED=true`). Map Clerk error codes to the existing `AuthFieldErrors` shape (`form_password_incorrect`→password, `form_identifier_not_found`→email, `form_password_pwned`→password, default→form).
- [ ] **Step 4:** Remove demo sign-in shortcuts from `RequireSession.tsx`; it shows the existing "Checking your session…" state while `loading`, and redirects to `/sign-in?redirect_url=<current>` if signed out (defence in depth; the proxy already blocks).
- [ ] **Step 5: Verify** `npm run typecheck && npm run lint && npm run build` → PASS; manual: sign-up with email code, sign-in, Google, (GitHub if enabled), sign-out → `/sign-in`; visiting `/app` signed out redirects.
- [ ] **Step 6: Commit** `feat(web): Clerk authentication replacing mock session`.

---

### Task 7: Real API client for onboarding and profile

**Files:**
- Create: `frontend/lib/api/client.ts`
- Modify: `frontend/lib/api/milestone.ts` (delete `MockMilestoneApi`, seed data and `DEMO_ACCOUNT_EMAIL`; enable `FetchMilestoneApi`)
- Modify: `frontend/app/app/page.tsx`, `frontend/app/app/onboarding/page.tsx`, `frontend/app/app/twin/page.tsx`, `frontend/components/onboarding/TwinDossier.tsx` (types only), `frontend/app/sign-in/page.tsx` (drop demo import)

**Interfaces:**
- Produces (`client.ts`):
  ```ts
  export type TokenGetter = () => Promise<string | null>;
  export class ApiError extends Error { statusCode: number; code: string; retryable: boolean; issues?: unknown }
  export async function apiFetch<T>(getToken: TokenGetter, path: string,
    init?: RequestInit & { workspaceId?: string; retries?: number }): Promise<T>;
  ```
  Behaviour: `Authorization: Bearer <token>`; `x-workspace-id` when given; parses backend `{ error, message, issues? }`; network `TypeError` → `ApiError(0,"network_error", retryable=true)`; 502/503/504 → retryable; GETs auto-retry `retries` (default 2) with 500 ms·2ⁿ backoff; POST/PATCH/DELETE never auto-retry. On 401 call `getToken({ skipCache: true })` once and retry; second 401 → `ApiError(401,"unauthorized")`, which `SessionProvider` turns into `signOut()` + redirect with `redirect_url`.
- Produces: `MilestoneApi` methods now take `getToken: TokenGetter` as the first argument instead of `MockSession`. Routes: `GET /api/v1/onboarding`, `POST /api/v1/onboarding/answers`, `GET /api/v1/onboarding/progress`, **`POST /api/v1/onboarding/complete`** (fix), `GET /api/v1/profile?includeHistory=`, `PATCH /api/v1/profile`. Response types stay as already declared in `milestone.ts`; diff them against `onboarding.service.ts`/`profile.service.ts` return values and fix the frontend type where they differ (backend wins).

- [ ] **Step 1:** Write `client.ts` and a small Node test runnable without a framework, or — since the frontend has no test runner — cover these behaviours in Task 12 E2E and in a typed contract check: `npm run typecheck` must pass with the backend-mirrored types.
- [ ] **Step 2:** Swap pages to `const { getToken } = useSession(); api.getOnboardingState(getToken)`. Onboarding already saves per question (progressive) and resumes at the first unanswered question — do not change that logic.
- [ ] **Step 3: Verify** against the running backend: new user → `not_started`; answer Q1–Q3; hard refresh → resumes at Q4; finish → `POST /complete` returns structured profile and `/app/twin` renders facts.
- [ ] **Step 4:** `npm run typecheck && npm run lint && npm run build` → PASS. `grep -R "Mock\|DEMO_ACCOUNT" frontend/app frontend/components frontend/lib` → no runtime hits.
- [ ] **Step 5: Commit** `feat(web): connect onboarding and profile to the API`.

---

### Task 8: Conversation and memory API modules (frontend)

**Files:**
- Create: `frontend/lib/api/conversations.ts`, `frontend/lib/api/memories.ts`

**Interfaces:**
- Consumes: Task 2 DTOs (mirrored verbatim), Task 3 routes, `apiFetch`.
- Produces (`conversations.ts`): `listConversations(getToken)`, `createConversation(getToken, title?)`, `listMessages(getToken, conversationId, { before?, limit? })`, `sendMessage(getToken, conversationId, content, clientMessageId)`, `getMessage(getToken, conversationId, messageId)`, `retryMessage(getToken, conversationId, messageId)`, and `pollMessage(getToken, conversationId, messageId, { signal, onUpdate }): Promise<MessageDTO>` — intervals 1 s ×5, then 2 s, then 4 s, capped at 120 s total → resolves with a synthetic `failed` (`errorCode: "client_timeout"`), honours `AbortSignal`, keeps polling through transient `network_error`.
- Produces (`memories.ts`): `listMemories(getToken, { q?, category?, limit? })`, `updateMemory(getToken, id, { content?, title?, status? })`, `deleteMemory(getToken, id)`, `getMemorySettings(getToken)`, `updateMemorySettings(getToken, patch)` — routes exactly as in `memory.routes.ts`.

- [ ] **Step 1:** Implement; **Step 2:** `npm run typecheck` → PASS; **Step 3: Commit** `feat(web): conversation and memory API modules`.

---

### Task 9: Twin chat surface (D1) and memory page (D2)

**Files:**
- Create: `frontend/app/app/twin/chat/page.tsx`, `frontend/components/twin/MessageList.tsx`, `frontend/components/twin/Composer.tsx`
- Create: `frontend/app/app/twin/memory/page.tsx`
- Modify: `frontend/components/app/AppSidebar.tsx` (links "Talk to your Twin" → `/app/twin/chat`, "Memory" → `/app/twin/memory`)
- Modify: `frontend/app/app/page.tsx` (only: when onboarding is `completed`, the existing next-step card links to `/app/twin/chat`)

**Interfaces:** Consumes Task 8 modules and `useSession`.

Behaviour (chat):
- On load: `listConversations`; select `?c=<id>` or most recent; if none, empty state "Start a conversation with your Twin" with the composer enabled (first send creates the conversation).
- Send: `clientMessageId = crypto.randomUUID()`; optimistic user bubble; disable the send button only while the POST is in flight (input stays editable); insert pending assistant bubble with the existing loading treatment; `pollMessage` updates it. Navigating away aborts polling; reopening the conversation resumes polling any `pending` messages found in history.
- Failure: failed bubble with "Try again" → `retryMessage`. `network_error` on send → keep the draft, inline error with retry (same `clientMessageId`, so idempotent).
- History: initial 50, "Load earlier" with `before=<oldest.createdAt>`.
- Guard: if onboarding status ≠ `completed`, show a link to resume onboarding instead of the composer (matches existing hub logic).

Behaviour (memory, D2): list with category filter; inline edit content; mark disputed; delete with confirm; settings form with the four fields from `memory.routes.ts` (`checkInFrequencyDays` 1–90); loading/empty/error states using existing styles.

- [ ] **Step 1:** Build chat; manual check against running stack: send → pending → reply; refresh → history intact; kill Python → message fails → restart Python → "Try again" succeeds.
- [ ] **Step 2:** Build memory page; manual check: edit, dispute, delete reflect after refresh; toggling "automatic memory" off → next chat message creates no memory (verify via list after worker runs).
- [ ] **Step 3:** `npm run typecheck && npm run lint && npm run build` → PASS. Screenshot each new screen and the unchanged landing/dashboard for visual review.
- [ ] **Step 4: Commit** `feat(web): Twin chat and memory views on the real API`.

---

### Task 10: Clerk webhook (identity sync only)

**Files:**
- Create: `backend/api/src/modules/webhooks/clerk.webhook.ts`
- Modify: `backend/api/src/app.ts` (register with raw-body parsing for this route only), `backend/api/package.json` (`svix` — or `verifyWebhook` from `@clerk/fastify/webhooks` if the installed version exports it; prefer that, no new dep)
- Test: `backend/api/tests/clerk-webhook.test.ts`

**Interfaces:** Produces `POST /api/webhooks/clerk` (no Clerk session auth; Svix signature with `CLERK_WEBHOOK_SIGNING_SECRET`). `user.updated` → update `users.email` and `user_profiles.displayName` **only if the profile displayName still equals the old Clerk-derived name** (don't clobber user edits). `user.deleted` → `users.status = "inactive"` (auth guard already returns 403 for inactive). Unknown events → 204. Never writes Twin data to Clerk.

- [ ] **Step 1: Failing tests:** bad signature → 400; `user.deleted` → subsequent authenticated call returns 403; `user.updated` for unknown user → 204 no row created.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS.
- [ ] **Step 5: Commit** `feat(api): Clerk webhook for user updates and deletion`.

---

### Task 11: Backend security and isolation suite

**Files:** Modify `backend/api/tests/security.test.ts` (extends Task 1).

- [ ] **Step 1: Write tests** (each named for what it pins):
  - `every /api/v1 route returns 401 without a token` — iterate `app.printRoutes()`-derived list or an explicit table of all routes.
  - `malformed bearer token returns 401`.
  - `x-workspace-id for a workspace the user is not a member of returns 403`; `non-uuid x-workspace-id returns 403`.
  - `user B cannot read, patch or delete user A's memory` → 404 (check `memory.service.ts`; if it returns 403 today, keep the current code and assert it — do not change semantics without reason).
  - `user B cannot list A's memories via q/category filters` → empty.
  - `internal twin-context rejects unsigned, replayed (>60 s), and tampered-path requests` → 401.
  - `internal twin-context excludes high-sensitivity inferred memories` (already implemented; pin it).
  - `memory extraction skips "don't remember" messages and credential-like strings` — run `processTwinReply` then the memory worker handler; assert no `memory_items`.
  - `automaticMemoryEnabled=false ⇒ no memory items after a completed reply`.
  - `check-ins return none when checkInsEnabled=false`.
  - `invalid payloads return 400 validation_error with issues` for onboarding answers (21 answers, unknown key), profile patch (empty), conversation send (empty).
- [ ] **Step 2: Run** `npm test` → all PASS (fix real bugs found; record each in the final report).
- [ ] **Step 3: Commit** `test(api): security and tenant isolation coverage`.

---

### Task 12: End-to-end journeys (real stack)

**Files:** Create `frontend/playwright.config.ts`, `frontend/e2e/journeys.spec.ts`; add `"test:e2e": "playwright test"` to `frontend/package.json`.

Prerequisites: backend (`npm run dev`), Python (`python -m multi_agent_system.main --mode internal-api`), frontend (`npm run dev`), WSL PostgreSQL + Redis, Clerk dev keys, a working LLM provider key for the Python engine, `@clerk/testing` `setupClerkTestingToken` so test sign-ups bypass bot protection. Test users use `+clerk_test` emails (`user+clerk_test@example.com`, code `424242`).

- [ ] **Journey A — New user:** sign up → lands on `/app` → onboarding `not_started` → answer Q1–Q4 → `page.reload()` → resumes at Q5 with Q1–Q4 restored → finish → `/app/twin` shows facts.
- [ ] **Journey B — Returning user:** sign out → sign in → hub shows `completed`, profile facts, and the conversation list from Journey C's earlier run (order the spec so C runs before B, or seed via API).
- [ ] **Journey C — User Twin:** open chat → send "I prefer short bullet-point summaries when I'm reviewing plans." → pending bubble → assistant reply with non-empty text within 120 s → reload → both messages present; DB check via `GET /messages`.
- [ ] **Journey D — Memory:** after C, poll `GET /api/v1/memories` (≤30 s) until an item with `title: "communication_preference"` exists → visible on `/app/twin/memory` → second user (fresh sign-up) sees none and gets 404 on its ID via `request.fetch` with their token.
- [ ] **Journey E — Security:** unauthenticated `page.goto("/app")` → redirected to `/sign-in`; direct `fetch` to API without token → 401; user B fetches A's conversation → 404; invalid payload → 400; expired session simulated by `clerk.signOut()` in another tab → next action redirects to sign-in with draft preserved.
- [ ] **Run** `npm run test:e2e` → all PASS. Capture the Playwright HTML report and traces.
- [ ] **Commit** `test(e2e): user journeys A–E against the real stack`.

---

### Task 13: Local run documentation and final verification

**Files:** Complete `docs/LOCAL_INTEGRATION.md`.

Content (exact):
```bash
# 0. services (existing WSL installs)
sudo service postgresql start && sudo service redis-server start
pg_isready -h 127.0.0.1 && redis-cli ping

# 1. backend
cd backend/api && cp .env.example .env   # fill values; never commit
npm ci && npx prisma migrate deploy && npm run dev        # :4000 (API + memory & twin-reply workers)

# 2. AI engine
cp .env.example .env                       # INTERNAL_SERVICE_SECRET must equal backend's
pip install -r requirements.txt
python -m multi_agent_system.main --mode internal-api     # :8100, bound to 127.0.0.1

# 3. frontend
cd frontend && cp .env.example .env.local
npm ci && npm run dev                                     # :3000
```
Env matrix table: variable → owner (frontend public / frontend server / backend / Python) → local value example → production note (e.g. `CORS_ORIGINS` = production web origin; `AI_ENGINE_URL` = private network address; Clerk production instance keys; webhook URL on the public API host).

- [ ] **Final verification (superpowers:verification-before-completion):**
  - `cd backend/api && npm run typecheck && npm test && npm run build`
  - `cd frontend && npm run typecheck && npm run lint && npm run build && npm run test:e2e`
  - `pytest multi_agent_system/tests -q`
  - `git status --porcelain | grep -E '\.env($|\.)' ` → no output.
  - `grep -RE "CLERK_SECRET_KEY|INTERNAL_SERVICE_SECRET" frontend/.next/static` → no output.
- [ ] **Write the final report** with the 11 sections the brief requires, using only observed command output.
- [ ] **Commit** `docs: local integration runbook`.

---

## Inputs needed before execution

1. Clerk development instance keys (publishable + secret), webhook signing secret, and which of Google/GitHub are enabled.
2. At least one working LLM provider key for the Python engine (Journey C needs a real response).
3. Local PostgreSQL role/password you want to use (or permission to create `user_twin`).
4. Confirmation of decisions **D1–D5** (defaults above are what the plan implements).
5. Execution happens on your WSL machine (where PostgreSQL/Redis live) or in a sandbox with equivalent services; this plan was written without running anything.

## Self-review notes

- Spec coverage: §3 contract → Findings + Tasks 2–3, 7–8; §4 auth → Tasks 1, 6, 10, 11; §5 Twin flow → Tasks 3–5, 7, 9; §6 memory → Tasks 4, 9, 11; §7 states/errors → Tasks 7–9; §8 config → Tasks 0, 1, 5, 6, 13; §9 journeys → Task 12; §10 preserve UI → Global Constraints + D1/D2/D4; §11 scope → Global Constraints; §12/§13 → Task 13.
- Streaming deliberately excluded (no reliable backend support). File storage (S3) is not implemented anywhere in the codebase; nothing to connect — reported, not built.
- Check-ins have backend endpoints but no existing UI; verified through API tests only (no new UI invented).
