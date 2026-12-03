import type { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import {
  processSpecialistTask,
  type SpecialistTaskJobData,
} from "../src/modules/tasks/task.queue.js";
import {
  redactJsonDetails,
  redactSensitiveText,
} from "../src/shared/secret-guard.js";
import {
  createTestPrisma,
  registerTestUser,
  resetDatabase,
  signTestInternalRequest,
  TEST_INTERNAL_SECRET,
} from "./helpers/test-app.js";

function testClerkResolver(request: FastifyRequest) {
  const header = request.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(header.slice("Bearer ".length).trim(), "base64url").toString("utf-8")
    );
    return parsed?.clerkUserId ? parsed : null;
  } catch {
    return null;
  }
}

describe("Milestone 6 — Specialist Tasks Security, Isolation & Redaction", () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;
  const addMock = vi.fn(async () => ({ id: "sec-job" }));

  beforeAll(async () => {
    prisma = createTestPrisma();
    await prisma.$connect();
    await resetDatabase(prisma);

    const fakeQueue = {
      add: addMock,
      close: async () => {},
    } as unknown as Queue<SpecialistTaskJobData>;

    app = await buildApp({
      prisma,
      clerkAuthResolver: testClerkResolver,
      internalServiceSecret: TEST_INTERNAL_SECRET,
      specialistTaskQueue: fakeQueue,
    });
  });

  beforeEach(async () => {
    addMock.mockClear();
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  it("rejects unauthenticated and malformed-token requests across all task, team, and approval endpoints", async () => {
    const uuid = "00000000-0000-4000-8000-000000000001";
    const routes: Array<{ method: "GET" | "POST"; url: string }> = [
      { method: "GET", url: "/api/v1/teams" },
      { method: "POST", url: "/api/v1/tasks" },
      { method: "GET", url: "/api/v1/tasks" },
      { method: "GET", url: `/api/v1/tasks/${uuid}` },
      { method: "GET", url: `/api/v1/tasks/${uuid}/result` },
      { method: "POST", url: `/api/v1/tasks/${uuid}/cancel` },
      { method: "GET", url: "/api/v1/approvals" },
      { method: "POST", url: `/api/v1/approvals/${uuid}/approve` },
      { method: "POST", url: `/api/v1/approvals/${uuid}/reject` },
      { method: "POST", url: `/api/v1/tasks/${uuid}/approvals/${uuid}/approve` },
      { method: "POST", url: `/api/v1/tasks/${uuid}/approvals/${uuid}/reject` },
    ];

    for (const r of routes) {
      const noAuth = await app.inject({ method: r.method, url: r.url });
      expect(noAuth.statusCode).toBe(401);

      const badAuth = await app.inject({
        method: r.method,
        url: r.url,
        headers: { authorization: "Bearer invalid-jwt" },
      });
      expect(badAuth.statusCode).toBe(401);
    }
  });

  it("prevents agents or internal callers from self-approving via internal HMAC headers (returns 401)", async () => {
    const user = await registerTestUser(app, "selfapp@example.com", "SelfApp");
    const task = await prisma.specialistTask.create({
      data: {
        userId: user.userId,
        workspaceId: user.workspaceId,
        teamKey: "marketing_strategy",
        assignedAgentRole: "marketing_strategist",
        objective: "Publish launch campaign",
        status: "waiting_for_approval",
        requiresApproval: true,
      },
    });
    const approval = await prisma.taskApproval.create({
      data: {
        taskId: task.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        actionType: "external_publication",
        requestedByAgent: "marketing_strategist",
        title: "Publish post",
        description: "Publish externally",
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });

    const paths = [
      `/api/v1/approvals/${approval.id}/approve`,
      `/api/v1/approvals/${approval.id}/reject`,
      `/api/v1/tasks/${task.id}/approvals/${approval.id}/approve`,
      `/api/v1/tasks/${task.id}/approvals/${approval.id}/reject`,
    ];

    for (const url of paths) {
      const res = await app.inject({
        method: "POST",
        url,
        headers: signTestInternalRequest("POST", url),
        payload: { note: "Agent trying to self-approve" },
      });
      expect(res.statusCode).toBe(401);
    }

    const stillPending = await prisma.taskApproval.findUniqueOrThrow({
      where: { id: approval.id },
    });
    expect(stillPending.status).toBe("pending");
    expect(stillPending.decidedByUserId).toBeNull();
  });

  it("strictly isolates tasks, results, approvals, conversations, and memories across users and workspaces", async () => {
    const userA = await registerTestUser(app, "iso-a@example.com", "UserA");
    const userB = await registerTestUser(app, "iso-b@example.com", "UserB");

    const convA = await prisma.conversation.create({
      data: { userId: userA.userId, workspaceId: userA.workspaceId, title: "Secret A" },
    });
    const safeMemA = await prisma.memoryItem.create({
      data: {
        userId: userA.userId,
        workspaceId: userA.workspaceId,
        category: "profile",
        title: "pref_a",
        content: "User A prefers concise TypeScript examples",
        source: "conversation",
        status: "confirmed",
      },
    });
    const unconfirmedHighMemA = await prisma.memoryItem.create({
      data: {
        userId: userA.userId,
        workspaceId: userA.workspaceId,
        category: "profile",
        title: "medical_a",
        content: "User A medical condition private note",
        source: "conversation",
        status: "inferred",
        sensitivity: "high",
      },
    });
    const memB = await prisma.memoryItem.create({
      data: {
        userId: userB.userId,
        workspaceId: userB.workspaceId,
        category: "profile",
        title: "secret_b",
        content: "User B confidential financial details",
        source: "conversation",
        status: "confirmed",
      },
    });

    // User B cannot attach User A's conversationId
    const foreignConvAttempt = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${userB.token}` },
      payload: {
        request:
          "Research enterprise caching strategies using Redis Cluster vs KeyDB",
        conversationId: convA.id,
      },
    });
    expect(foreignConvAttempt.statusCode).toBe(404);
    expect(foreignConvAttempt.json().error).toBe("conversation_not_found");

    // User B cannot access User A's workspace via x-workspace-id
    const foreignWorkspace = await app.inject({
      method: "GET",
      url: "/api/v1/tasks",
      headers: {
        authorization: `Bearer ${userB.token}`,
        "x-workspace-id": userA.workspaceId,
      },
    });
    expect(foreignWorkspace.statusCode).toBe(403);

    // User A submitting with foreign & unconfirmed high-sensitivity memoryIds filters them out
    const createA = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${userA.token}` },
      payload: {
        request:
          "Research React Server Components streaming patterns for dashboard apps",
        conversationId: convA.id,
        idempotencyKey: "ws-scoped-key",
        contextRefs: {
          memoryIds: [safeMemA.id, unconfirmedHighMemA.id, memB.id],
        },
      },
    });
    expect(createA.statusCode).toBe(202);
    const taskAId = createA.json().task.id as string;
    expect(createA.json().task.contextRefs.memoryIds).toEqual([safeMemA.id]);

    // If User A creates a second workspace and reuses same idempotencyKey -> 403 forbidden
    const secondWs = await prisma.workspace.create({
      data: {
        name: "Second Workspace",
        slug: `second-ws-${Date.now()}`,
        ownerUserId: userA.userId,
      },
    });
    await prisma.workspaceMembership.create({
      data: {
        workspaceId: secondWs.id,
        userId: userA.userId,
        role: "owner",
        status: "active",
      },
    });

    const crossWsIdem = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: {
        authorization: `Bearer ${userA.token}`,
        "x-workspace-id": secondWs.id,
      },
      payload: {
        request:
          "Research React Server Components streaming patterns for dashboard apps",
        idempotencyKey: "ws-scoped-key",
      },
    });
    expect(crossWsIdem.statusCode).toBe(403);

    // Worker only forwards safeMemA to AI engine
    const execSpy = vi.fn(async (req) => {
      expect(req.context.memories.map((m: { id: string }) => m.id)).toEqual([
        safeMemA.id,
      ]);
      return {
        status: "waiting_for_approval" as const,
        teamKey: "web_development",
        assignedAgentRole: "web_architect_engineer",
        approvalRequest: {
          actionType: "resource_modification" as const,
          title: "Modify cloud CDN cache config",
          description: "Update cache headers",
        },
      };
    });

    await processSpecialistTask(
      prisma,
      { executeSpecialistTask: execSpy },
      { taskId: taskAId, approvedActionTypes: [] }
    );
    const approvalA = await prisma.taskApproval.findFirstOrThrow({
      where: { taskId: taskAId },
    });

    // User B sees empty lists and 404 on every single-resource route for User A's task/approval
    const bTasks = await app.inject({
      method: "GET",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${userB.token}` },
    });
    expect(bTasks.statusCode).toBe(200);
    expect(bTasks.json().items).toEqual([]);

    const bApprovals = await app.inject({
      method: "GET",
      url: "/api/v1/approvals",
      headers: { authorization: `Bearer ${userB.token}` },
    });
    expect(bApprovals.statusCode).toBe(200);
    expect(bApprovals.json().items).toEqual([]);

    const crossUserCalls: Array<{ method: "GET" | "POST"; url: string }> = [
      { method: "GET", url: `/api/v1/tasks/${taskAId}` },
      { method: "GET", url: `/api/v1/tasks/${taskAId}/result` },
      { method: "POST", url: `/api/v1/tasks/${taskAId}/cancel` },
      { method: "POST", url: `/api/v1/approvals/${approvalA.id}/approve` },
      { method: "POST", url: `/api/v1/approvals/${approvalA.id}/reject` },
      {
        method: "POST",
        url: `/api/v1/tasks/${taskAId}/approvals/${approvalA.id}/approve`,
      },
      {
        method: "POST",
        url: `/api/v1/tasks/${taskAId}/approvals/${approvalA.id}/reject`,
      },
    ];

    for (const c of crossUserCalls) {
      const res = await app.inject({
        method: c.method,
        url: c.url,
        headers: { authorization: `Bearer ${userB.token}` },
      });
      expect(res.statusCode).toBe(404);
    }
  });

  it("redacts sensitive credentials in error messages, task events, and JSON details", async () => {
    const sample =
      "Failed calling OpenRouter sk-or-v1-secretkey1234567890, Anthropic sk-ant-secretkey12345678, GitHub ghp_1234567890abcdef and github_pat_1234567890abcdef, Google AIzaSyA1234567890, Stripe whsec_1234567890abcdef, Bearer my-jwt-token, postgres://user_twin:supersecretpw@127.0.0.1:5432/db, redis://:redispw@127.0.0.1:6379, password=hunter2 secret=topsecret api_key=abc12345 auth_token=tok999 token=xyz777 and -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK\n-----END RSA PRIVATE KEY-----";

    const redacted = redactSensitiveText(sample);
    expect(redacted).not.toContain("sk-or-v1-secretkey");
    expect(redacted).not.toContain("sk-ant-secretkey");
    expect(redacted).not.toContain("ghp_1234567890abcdef");
    expect(redacted).not.toContain("github_pat_1234567890abcdef");
    expect(redacted).not.toContain("AIzaSyA1234567890");
    expect(redacted).not.toContain("whsec_1234567890abcdef");
    expect(redacted).not.toContain("my-jwt-token");
    expect(redacted).not.toContain("supersecretpw");
    expect(redacted).not.toContain("redispw");
    expect(redacted).not.toContain("hunter2");
    expect(redacted).not.toContain("topsecret");
    expect(redacted).not.toContain("abc12345");
    expect(redacted).not.toContain("tok999");
    expect(redacted).not.toContain("xyz777");
    expect(redacted).not.toContain("MIIEowIBAAK");

    const objRedacted = redactJsonDetails({
      apiKey: "should-be-masked",
      nested: { url: "postgresql://app:mypassword@localhost:5432/prod" },
      maxTokenBudget: 32000,
    }) as { apiKey: string; nested: { url: string }; maxTokenBudget: number };
    expect(objRedacted.apiKey).toBe("[REDACTED]");
    expect(objRedacted.nested.url).toBe("postgresql://[REDACTED]@localhost:5432/prod");
    expect(objRedacted.maxTokenBudget).toBe(32000);

    // Verify worker failure redacts secrets before persisting SpecialistTask.errorMessage & TaskEvent.detailsJson
    const user = await registerTestUser(app, "redact@example.com", "RedactUser");
    const taskRes = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Research secure database credential rotation workflows for Kubernetes",
      },
    });
    const taskId = taskRes.json().task.id as string;

    const outcome = await processSpecialistTask(
      prisma,
      {
        executeSpecialistTask: async () => ({
          status: "failed",
          teamKey: "research",
          assignedAgentRole: "research_analyst",
          toolEvents: [
            {
              toolName: "web_search",
              status: "error",
              details: {
                header: "Bearer raw-secret-bearer-token-999",
                api_key: "sk-or-v1-leakedkey99999999",
              },
            },
          ],
          error: {
            code: "upstream_auth_failed",
            message:
              "Upstream error using sk-or-v1-leakedkey99999999 against postgres://dbuser:leakedpass@db:5432/twin",
            retryable: false,
          },
        }),
      },
      { taskId, approvedActionTypes: [] }
    );
    expect(outcome).toBe("failed");

    const detailRes = await app.inject({
      method: "GET",
      url: `/api/v1/tasks/${taskId}`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    const rawJson = detailRes.body;
    expect(rawJson).not.toContain("leakedkey99999999");
    expect(rawJson).not.toContain("leakedpass");
    expect(rawJson).not.toContain("raw-secret-bearer-token-999");
    expect(detailRes.json().task.errorMessage).toContain("[REDACTED]");
  });

  it("returns 400 validation_error on invalid task and approval payloads", async () => {
    const user = await registerTestUser(app, "val@example.com", "ValUser");

    const emptyReq = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { request: "   " },
    });
    expect(emptyReq.statusCode).toBe(400);
    expect(emptyReq.json().error).toBe("validation_error");

    const badTeam = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { request: "Build a website", teamKey: "dynamic_hacked_team" },
    });
    expect(badTeam.statusCode).toBe(400);
    expect(badTeam.json().error).toBe("validation_error");

    const badTimeout = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request: "Research zero-downtime PostgreSQL migrations",
        timeoutMs: 999999,
      },
    });
    expect(badTimeout.statusCode).toBe(400);
    expect(badTimeout.json().error).toBe("validation_error");

    const badUuid = await app.inject({
      method: "GET",
      url: "/api/v1/tasks/not-a-uuid",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(badUuid.statusCode).toBe(400);
    expect(badUuid.json().error).toBe("validation_error");
  });
});
