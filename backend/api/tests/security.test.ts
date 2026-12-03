import type { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import {
  createMemoryQueue,
  defaultMemoryExtractor,
  type ConversationMemoryJobData,
} from "../src/modules/memory/memory.queue.js";
import { persistExtractedMemories } from "../src/modules/memory/memory.service.js";
import { processTwinReply } from "../src/modules/twin/twin.queue.js";
import {
  createTestPrisma,
  registerTestUser,
  resetDatabase,
  signTestInternalRequest,
  TEST_INTERNAL_SECRET,
} from "./helpers/test-app.js";
import type { FastifyInstance, FastifyRequest } from "fastify";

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

const validEnv = {
  DATABASE_URL: "postgresql://user_twin:pw@127.0.0.1:5432/user_twin",
  REDIS_URL: "redis://127.0.0.1:6379",
  CLERK_PUBLISHABLE_KEY: "pk_test_abc",
  CLERK_SECRET_KEY: "sk_test_xyz",
  INTERNAL_SERVICE_SECRET: "a-very-long-internal-secret-with-at-least-32-chars",
  AI_ENGINE_URL: "http://127.0.0.1:8100",
  CORS_ORIGINS: "http://localhost:3000",
};

describe("Security, Env & Tenant Isolation Suite (Tasks 1 & 11)", () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;

  beforeAll(async () => {
    prisma = createTestPrisma();
    await prisma.$connect();
    await resetDatabase(prisma);
    app = await buildApp({
      prisma,
      clerkAuthResolver: testClerkResolver,
      internalServiceSecret: TEST_INTERNAL_SECRET,
      corsOrigins: ["http://localhost:3000"],
      clerkUserLookup: async (clerkId) =>
        clerkId === "user_fallback_lookup"
          ? { email: "fallback@example.com", displayName: "Fallback Name" }
          : null,
    });
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  it("rejects a disallowed CORS origin and allows the configured frontend origin", async () => {
    const evil = await app.inject({
      method: "OPTIONS",
      url: "/api/v1/auth/me",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": "GET",
      },
    });
    expect(evil.headers["access-control-allow-origin"]).toBeUndefined();

    const allowed = await app.inject({
      method: "OPTIONS",
      url: "/api/v1/auth/me",
      headers: {
        origin: "http://localhost:3000",
        "access-control-request-method": "GET",
      },
    });
    expect(allowed.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
  });

  it("loadEnv throws when INTERNAL_SERVICE_SECRET is shorter than 32 chars", () => {
    expect(() =>
      loadEnv({ ...validEnv, INTERNAL_SERVICE_SECRET: "short" })
    ).toThrow(/INTERNAL_SERVICE_SECRET/);
  });

  it("reports db and redis status on /healthz", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: "ok",
      db: "ok",
      redis: process.env.REDIS_URL ? "ok" : "down",
    });
  });

  it("uses Clerk user lookup fallback only on initial provisioning when claims lack email", async () => {
    const token = Buffer.from(
      JSON.stringify({ clerkUserId: "user_fallback_lookup", email: null, displayName: null }),
      "utf-8"
    ).toString("base64url");

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.email).toBe("fallback@example.com");
    expect(res.json().user.displayName).toBe("Fallback Name");
  });

  it("returns 401 on every /api/v1 route without a token or with malformed bearer token", async () => {
    const uuid = "00000000-0000-4000-8000-000000000001";
    const routes: Array<{ method: "GET" | "POST" | "PATCH" | "DELETE"; url: string }> = [
      { method: "GET", url: "/api/v1/auth/me" },
      { method: "GET", url: "/api/v1/onboarding" },
      { method: "POST", url: "/api/v1/onboarding/answers" },
      { method: "GET", url: "/api/v1/onboarding/progress" },
      { method: "POST", url: "/api/v1/onboarding/complete" },
      { method: "GET", url: "/api/v1/profile" },
      { method: "PATCH", url: "/api/v1/profile" },
      { method: "GET", url: "/api/v1/memories" },
      { method: "PATCH", url: `/api/v1/memories/${uuid}` },
      { method: "DELETE", url: `/api/v1/memories/${uuid}` },
      { method: "GET", url: "/api/v1/memories/settings" },
      { method: "PATCH", url: "/api/v1/memories/settings" },
      { method: "POST", url: "/api/v1/memories/events" },
      { method: "POST", url: "/api/v1/learning/natural" },
      { method: "GET", url: "/api/v1/learning/check-ins" },
      { method: "POST", url: "/api/v1/learning/check-ins/respond" },
      { method: "GET", url: "/api/v1/conversations" },
      { method: "POST", url: "/api/v1/conversations" },
      { method: "GET", url: `/api/v1/conversations/${uuid}` },
      { method: "GET", url: `/api/v1/conversations/${uuid}/messages` },
      { method: "POST", url: `/api/v1/conversations/${uuid}/messages` },
      { method: "GET", url: `/api/v1/conversations/${uuid}/messages/${uuid}` },
      { method: "POST", url: `/api/v1/conversations/${uuid}/messages/${uuid}/retry` },
    ];

    for (const r of routes) {
      const noToken = await app.inject({ method: r.method, url: r.url });
      expect(noToken.statusCode).toBe(401);

      const badToken = await app.inject({
        method: r.method,
        url: r.url,
        headers: { authorization: "Bearer not-a-valid-token" },
      });
      expect(badToken.statusCode).toBe(401);
    }
  });

  it("returns 403 for foreign or non-uuid x-workspace-id", async () => {
    const userA = await registerTestUser(app, "ws-a@example.com", "WSA");
    const userB = await registerTestUser(app, "ws-b@example.com", "WSB");

    const foreign = await app.inject({
      method: "GET",
      url: "/api/v1/profile",
      headers: {
        authorization: `Bearer ${userB.token}`,
        "x-workspace-id": userA.workspaceId,
      },
    });
    expect(foreign.statusCode).toBe(403);

    const nonUuid = await app.inject({
      method: "GET",
      url: "/api/v1/profile",
      headers: {
        authorization: `Bearer ${userB.token}`,
        "x-workspace-id": "not-a-uuid",
      },
    });
    expect(nonUuid.statusCode).toBe(403);
  });

  it("isolates memories across users (404 on read/patch/delete and empty on filtered list)", async () => {
    const userA = await registerTestUser(app, "mem-iso-a@example.com", "MemA");
    const userB = await registerTestUser(app, "mem-iso-b@example.com", "MemB");

    const mem = await prisma.memoryItem.create({
      data: {
        userId: userA.userId,
        workspaceId: userA.workspaceId,
        category: "profile",
        title: "secret_pref",
        content: "Alice prefers tea over coffee",
        source: "conversation",
        status: "confirmed",
      },
    });

    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/memories/${mem.id}`,
      headers: { authorization: `Bearer ${userB.token}` },
      payload: { content: "Hacked" },
    });
    expect(patchRes.statusCode).toBe(404);

    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/memories/${mem.id}`,
      headers: { authorization: `Bearer ${userB.token}` },
    });
    expect(delRes.statusCode).toBe(404);

    const listB = await app.inject({
      method: "GET",
      url: "/api/v1/memories?q=tea&category=profile",
      headers: { authorization: `Bearer ${userB.token}` },
    });
    expect(listB.statusCode).toBe(200);
    expect(listB.json().items).toEqual([]);
  });

  it("rejects unsigned, replayed (>60s), and tampered-path internal requests and excludes high-sensitivity inferred memories", async () => {
    const user = await registerTestUser(app, "int-sec@example.com", "IntSec");
    const url = `/internal/v1/users/${user.userId}/twin-context?workspaceId=${user.workspaceId}`;

    // Unsigned
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);

    // Replayed >60s
    const oldTs = Math.floor(Date.now() / 1000) - 90;
    expect(
      (
        await app.inject({
          method: "GET",
          url,
          headers: signTestInternalRequest("GET", url, oldTs),
        })
      ).statusCode
    ).toBe(401);

    // Tampered path
    const headersForOtherPath = signTestInternalRequest(
      "GET",
      `/internal/v1/users/${user.userId}/twin-context?workspaceId=00000000-0000-4000-8000-000000000000`
    );
    expect(
      (await app.inject({ method: "GET", url, headers: headersForOtherPath })).statusCode
    ).toBe(401);

    // High-sensitivity inferred memory excluded from twin-context
    await prisma.memoryItem.create({
      data: {
        userId: user.userId,
        workspaceId: user.workspaceId,
        category: "profile",
        title: "health_note",
        content: "My doctor prescribed medication X.",
        source: "conversation",
        status: "inferred",
        sensitivity: "high",
      },
    });
    const ok = await app.inject({
      method: "GET",
      url,
      headers: signTestInternalRequest("GET", url),
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().memories).toEqual([]);
  });

  it("skips memory extraction for opt-out messages, credentials, and when automaticMemoryEnabled=false", async () => {
    const user = await registerTestUser(app, "mem-guard@example.com", "MemGuard");
    const conv = await prisma.conversation.create({
      data: { userId: user.userId, workspaceId: user.workspaceId },
    });

    const queuedJobs: ConversationMemoryJobData[] = [];
    const fakeMemQueue = {
      add: async (_name: string, data: ConversationMemoryJobData) => {
        queuedJobs.push(data);
        const candidates = await defaultMemoryExtractor(data);
        if (candidates.length > 0) {
          await persistExtractedMemories(prisma, {
            userId: data.userId,
            workspaceId: data.workspaceId,
            idempotencyKey: data.idempotencyKey,
            candidates,
          });
        }
        return { id: "job" };
      },
    } as unknown as Queue<ConversationMemoryJobData>;

    const runMessage = async (content: string, idx: number) => {
      const u = await prisma.message.create({
        data: {
          conversationId: conv.id,
          userId: user.userId,
          workspaceId: user.workspaceId,
          role: "user",
          status: "completed",
          content,
          clientMessageId: `guard-msg-${idx}`,
        },
      });
      const a = await prisma.message.create({
        data: {
          conversationId: conv.id,
          userId: user.userId,
          workspaceId: user.workspaceId,
          role: "assistant",
          status: "pending",
          content: "",
          replyToId: u.id,
        },
      });
      await processTwinReply(
        prisma,
        { respond: async () => ({ content: "Acknowledged." }) },
        fakeMemQueue,
        { assistantMessageId: a.id }
      );
    };

    await runMessage("Don't remember this: I prefer dark roast coffee.", 1);
    await runMessage("I prefer using sk-or-v1-secretkey1234567890abcdef for testing.", 2);

    await prisma.userMemorySettings.update({
      where: { userId: user.userId },
      data: { automaticMemoryEnabled: false },
    });
    await runMessage("I prefer concise bullet-point summaries when reviewing plans.", 3);

    expect(queuedJobs).toHaveLength(3);
    const items = await prisma.memoryItem.findMany({ where: { userId: user.userId } });
    expect(items).toEqual([]);
  });

  it("returns no check-ins when checkInsEnabled=false", async () => {
    const user = await registerTestUser(app, "ci@example.com", "CheckIn");
    await prisma.userMemorySettings.update({
      where: { userId: user.userId },
      data: { checkInsEnabled: false },
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/learning/check-ins",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().due).toBe(false);
    expect(res.json().reason).toBe("check_ins_disabled");
    expect(res.json().prompts).toEqual([]);
  });

  it("returns 400 validation_error with issues for invalid payloads", async () => {
    const user = await registerTestUser(app, "invalid@example.com", "Invalid");

    const tooManyAnswers = await app.inject({
      method: "POST",
      url: "/api/v1/onboarding/answers",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        answers: Array.from({ length: 21 }, (_, i) => ({
          questionKey: `q_${i}`,
          text: "x",
        })),
      },
    });
    expect(tooManyAnswers.statusCode).toBe(400);
    expect(tooManyAnswers.json().error).toBe("validation_error");
    expect(Array.isArray(tooManyAnswers.json().issues)).toBe(true);

    const unknownKey = await app.inject({
      method: "POST",
      url: "/api/v1/onboarding/answers",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { answers: [{ questionKey: "does_not_exist", text: "hi" }] },
    });
    expect(unknownKey.statusCode).toBe(400);

    const emptyPatch = await app.inject({
      method: "PATCH",
      url: "/api/v1/profile",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {},
    });
    expect(emptyPatch.statusCode).toBe(400);
    expect(emptyPatch.json().error).toBe("validation_error");

    const convRes = await app.inject({
      method: "POST",
      url: "/api/v1/conversations",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {},
    });
    const convId = convRes.json().conversation.id;
    const emptyMsg = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { content: "", clientMessageId: "client-id-123456" },
    });
    expect(emptyMsg.statusCode).toBe(400);
    expect(emptyMsg.json().error).toBe("validation_error");
    expect(Array.isArray(emptyMsg.json().issues)).toBe(true);
  });
});
