import type { PrismaClient } from "@prisma/client";
import type { Worker } from "bullmq";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import {
  createMemoryQueue,
  createMemoryWorker,
  defaultMemoryExtractor,
  type MemoryExtractorFn,
} from "../src/modules/memory/memory.queue.js";
import {
  createTestPrisma,
  registerTestUser,
  resetDatabase,
  signTestInternalRequest,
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

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 6000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null) return val;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("Timed out waiting for asynchronous BullMQ memory job.");
}

describe("Milestone 3 — Automatic Conversation Memory (BullMQ + PostgreSQL FTS)", () => {
  const queueName = `memory-events-test-${Date.now()}`;
  const redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379";

  let prisma: PrismaClient;
  let app: FastifyInstance;
  let worker: Worker;
  let shouldFailOnce = false;

  const flakyExtractor: MemoryExtractorFn = async (jobData) => {
    if (shouldFailOnce) {
      shouldFailOnce = false;
      throw new Error("Transient extractor failure");
    }
    return defaultMemoryExtractor(jobData);
  };

  beforeAll(async () => {
    prisma = createTestPrisma();
    await prisma.$connect();
    await resetDatabase(prisma);

    const queue = createMemoryQueue(redisUrl, queueName);
    worker = createMemoryWorker(prisma, flakyExtractor, redisUrl, queueName);
    await worker.waitUntilReady();

    app = await buildApp({
      prisma,
      clerkAuthResolver: testClerkResolver,
      internalServiceSecret: "test-internal-s2s-secret-must-be-32-chars-minimum",
      memoryQueue: queue,
    });
  });

  beforeEach(async () => {
    shouldFailOnce = false;
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await worker.close();
    await app.close();
    await prisma.$disconnect();
  });

  it("rejects unauthenticated requests to memory endpoints", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/memories" });
    expect(res.statusCode).toBe(401);

    const ev = await app.inject({
      method: "POST",
      url: "/api/v1/memories/events",
      payload: { userMessage: "hello" },
    });
    expect(ev.statusCode).toBe(401);
  });

  it("processes conversation events asynchronously via BullMQ, enforces idempotency, and retries transient failures", async () => {
    const user = await registerTestUser(app, "mem@example.com", "Mina");
    shouldFailOnce = true;

    const payload = {
      idempotencyKey: "turn-001",
      projectSlug: "payments-api",
      userMessage:
        "I prefer concise executive bullet points. We decided to use PostgreSQL with Prisma for payments-api. Right now the deadline is Friday.",
      assistantMessage: "Noted.",
    };

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/memories/events",
      headers: { authorization: `Bearer ${user.token}` },
      payload,
    });

    expect(res.statusCode).toBe(202);
    expect(res.json().queued).toBe(true);

    // Worker fails attempt 1, retries automatically, and persists on attempt 2
    const items = await waitFor(async () => {
      const rows = await prisma.memoryItem.findMany({
        where: { userId: user.userId },
      });
      return rows.length >= 3 ? rows : null;
    });

    expect(items.map((m) => m.category).sort()).toEqual([
      "episodic",
      "profile",
      "working_context",
    ]);

    // Re-submit exact same idempotencyKey -> must NOT create duplicates
    const dup = await app.inject({
      method: "POST",
      url: "/api/v1/memories/events",
      headers: { authorization: `Bearer ${user.token}` },
      payload,
    });
    expect(dup.statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 300));

    const afterDup = await prisma.memoryItem.findMany({
      where: { userId: user.userId },
    });
    expect(afterDup).toHaveLength(items.length);

    // Search via PostgreSQL Full-Text Search
    const search = await app.inject({
      method: "GET",
      url: "/api/v1/memories?q=PostgreSQL",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().items.length).toBeGreaterThanOrEqual(1);
    expect(search.json().items[0].content).toContain("PostgreSQL");
  });

  it("handles conflicts by superseding old memories and supports inspect, update, and soft-delete", async () => {
    const user = await registerTestUser(app, "conflict@example.com", "Kemi");

    await app.inject({
      method: "POST",
      url: "/api/v1/memories/events",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        idempotencyKey: "turn-a",
        userMessage: "I prefer detailed step-by-step explanations.",
      },
    });

    const first = await waitFor(async () => {
      const rows = await prisma.memoryItem.findMany({ where: { userId: user.userId } });
      return rows.length >= 1 ? rows[0] : null;
    });

    // Submit a conflicting preference
    await app.inject({
      method: "POST",
      url: "/api/v1/memories/events",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        idempotencyKey: "turn-b",
        userMessage: "I prefer short executive summaries instead.",
      },
    });

    const updatedList = await waitFor(async () => {
      const rows = await prisma.memoryItem.findMany({ where: { userId: user.userId } });
      return rows.length >= 2 ? rows : null;
    });

    const oldItem = updatedList.find((m) => m.id === first.id);
    const newItem = updatedList.find((m) => m.id !== first.id);
    expect(oldItem?.status).toBe("superseded");
    expect(oldItem?.supersededById).toBe(newItem?.id);

    // Update/confirm memory via PATCH
    const patched = await app.inject({
      method: "PATCH",
      url: `/api/v1/memories/${newItem!.id}`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        content: "User strongly prefers ultra-concise executive summaries.",
        status: "confirmed",
      },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().item.status).toBe("confirmed");

    // Soft-delete memory via DELETE
    const del = await app.inject({
      method: "DELETE",
      url: `/api/v1/memories/${patched.json().item.id}`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(del.statusCode).toBe(200);

    const listed = await app.inject({
      method: "GET",
      url: "/api/v1/memories",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(listed.json().items).toEqual([]);
  });

  it("enforces privacy rules: automatic memory toggle, opt-out, credential rejection, and high-sensitivity confirmation", async () => {
    const user = await registerTestUser(app, "priv@example.com", "Priv");

    // 1. High-sensitivity info stays unconfirmed & excluded from internal Twin context until confirmed
    await app.inject({
      method: "POST",
      url: "/api/v1/memories/events",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        idempotencyKey: "sens-1",
        userMessage: "I have a medical appointment for my chronic knee condition next week.",
      },
    });

    const sensItem = await waitFor(async () => {
      const rows = await prisma.memoryItem.findMany({ where: { userId: user.userId } });
      return rows.length >= 1 ? rows[0] : null;
    });
    expect(sensItem.sensitivity).toBe("high");
    expect(sensItem.status).toBe("inferred");
    expect((sensItem.metadataJson as { requiresConfirmation?: boolean }).requiresConfirmation).toBe(true);

    // Internal Twin context excludes unconfirmed high-sensitivity memories
    const intUrl = `/internal/v1/users/${user.userId}/twin-context?workspaceId=${user.workspaceId}`;
    const intRes = await app.inject({
      method: "GET",
      url: intUrl,
      headers: signTestInternalRequest("GET", intUrl),
    });
    expect(intRes.statusCode).toBe(200);
    expect(intRes.json().memories).toEqual([]);

    // 2. Reject raw credentials on PATCH
    const badPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/memories/${sensItem.id}`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { content: "My secret token is sk-or-v1-1234567890abcdef" },
    });
    expect(badPatch.statusCode).toBe(400);

    // 3. Disable automatic memory
    const toggle = await app.inject({
      method: "PATCH",
      url: "/api/v1/memories/settings",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { automaticMemoryEnabled: false },
    });
    expect(toggle.statusCode).toBe(200);
    expect(toggle.json().settings.automaticMemoryEnabled).toBe(false);

    await app.inject({
      method: "POST",
      url: "/api/v1/memories/events",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        idempotencyKey: "disabled-1",
        userMessage: "I prefer morning standups.",
      },
    });
    await new Promise((r) => setTimeout(r, 350));

    const finalRows = await prisma.memoryItem.findMany({ where: { userId: user.userId } });
    expect(finalRows).toHaveLength(1); // Only sens-1 exists
  });

  it("strictly isolates memories across users and workspaces", async () => {
    const userA = await registerTestUser(app, "mema@example.com", "User A");
    const userB = await registerTestUser(app, "memb@example.com", "User B");

    await app.inject({
      method: "POST",
      url: "/api/v1/memories/events",
      headers: { authorization: `Bearer ${userA.token}` },
      payload: {
        idempotencyKey: "iso-1",
        userMessage: "We decided to keep User A private roadmap confidential.",
      },
    });

    const aItem = await waitFor(async () => {
      const rows = await prisma.memoryItem.findMany({ where: { userId: userA.userId } });
      return rows.length >= 1 ? rows[0] : null;
    });

    const bList = await app.inject({
      method: "GET",
      url: "/api/v1/memories?q=roadmap",
      headers: { authorization: `Bearer ${userB.token}` },
    });
    expect(bList.statusCode).toBe(200);
    expect(bList.json().items).toEqual([]);

    const bPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/memories/${aItem.id}`,
      headers: { authorization: `Bearer ${userB.token}` },
      payload: { content: "Tampered by B" },
    });
    expect(bPatch.statusCode).toBe(404);

    const bDelete = await app.inject({
      method: "DELETE",
      url: `/api/v1/memories/${aItem.id}`,
      headers: { authorization: `Bearer ${userB.token}` },
    });
    expect(bDelete.statusCode).toBe(404);
  });
});
