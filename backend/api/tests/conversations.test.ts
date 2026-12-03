import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Queue } from "bullmq";
import { buildApp } from "../src/app.js";
import type { TwinReplyJobData } from "../src/modules/twin/twin.queue.js";
import {
  createTestClerkToken,
  createTestPrisma,
  registerTestUser,
  resetDatabase,
  TEST_INTERNAL_SECRET,
} from "./helpers/test-app.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PrismaClient } from "@prisma/client";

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

describe("Conversations API (Tasks 2 & 3)", () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;
  const addMock = vi.fn(async () => ({ id: "job-1" }));

  beforeAll(async () => {
    prisma = createTestPrisma();
    await prisma.$connect();
    await resetDatabase(prisma);

    const fakeQueue = {
      add: addMock,
      close: async () => {},
    } as unknown as Queue<TwinReplyJobData>;

    app = await buildApp({
      prisma,
      clerkAuthResolver: testClerkResolver,
      internalServiceSecret: TEST_INTERNAL_SECRET,
      twinReplyQueue: fakeQueue,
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

  it("rejects unauthenticated requests on every conversation route", async () => {
    const convId = "00000000-0000-4000-8000-000000000001";
    const msgId = "00000000-0000-4000-8000-000000000002";

    const calls = [
      { method: "GET" as const, url: "/api/v1/conversations" },
      { method: "POST" as const, url: "/api/v1/conversations", payload: {} },
      { method: "GET" as const, url: `/api/v1/conversations/${convId}` },
      { method: "GET" as const, url: `/api/v1/conversations/${convId}/messages` },
      {
        method: "POST" as const,
        url: `/api/v1/conversations/${convId}/messages`,
        payload: { content: "hi", clientMessageId: "client-id-123456" },
      },
      { method: "GET" as const, url: `/api/v1/conversations/${convId}/messages/${msgId}` },
      { method: "POST" as const, url: `/api/v1/conversations/${convId}/messages/${msgId}/retry` },
    ];

    for (const c of calls) {
      const res = await app.inject(c);
      expect(res.statusCode).toBe(401);
    }
  });

  it("creates and lists conversations for the caller only", async () => {
    const userA = await registerTestUser(app, "conv-a@example.com", "Alice");
    const userB = await registerTestUser(app, "conv-b@example.com", "Bob");

    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/conversations",
      headers: { authorization: `Bearer ${userA.token}` },
      payload: { title: "Roadmap chat" },
    });
    expect(createRes.statusCode).toBe(201);
    const conv = createRes.json().conversation;
    expect(conv.title).toBe("Roadmap chat");

    const listA = await app.inject({
      method: "GET",
      url: "/api/v1/conversations",
      headers: { authorization: `Bearer ${userA.token}` },
    });
    expect(listA.statusCode).toBe(200);
    expect(listA.json().items).toHaveLength(1);
    expect(listA.json().items[0].id).toBe(conv.id);

    const listB = await app.inject({
      method: "GET",
      url: "/api/v1/conversations",
      headers: { authorization: `Bearer ${userB.token}` },
    });
    expect(listB.statusCode).toBe(200);
    expect(listB.json().items).toEqual([]);
  });

  it("returns 404 conversation_not_found for another user's conversation", async () => {
    const userA = await registerTestUser(app, "own-a@example.com", "Alpha");
    const userB = await registerTestUser(app, "own-b@example.com", "Beta");

    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/conversations",
      headers: { authorization: `Bearer ${userA.token}` },
      payload: {},
    });
    const convId = createRes.json().conversation.id;

    for (const req of [
      { method: "GET" as const, url: `/api/v1/conversations/${convId}` },
      { method: "GET" as const, url: `/api/v1/conversations/${convId}/messages` },
      {
        method: "POST" as const,
        url: `/api/v1/conversations/${convId}/messages`,
        payload: { content: "hello", clientMessageId: "client-msg-12345" },
      },
    ]) {
      const res = await app.inject({
        ...req,
        headers: { authorization: `Bearer ${userB.token}` },
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe("conversation_not_found");
    }
  });

  it("persists user + pending assistant message, enqueues once, and deduplicates by clientMessageId", async () => {
    const user = await registerTestUser(app, "idem@example.com", "Idem");
    const convRes = await app.inject({
      method: "POST",
      url: "/api/v1/conversations",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {},
    });
    const convId = convRes.json().conversation.id;

    const payload = {
      content: "I prefer short bullet-point summaries when reviewing plans.",
      clientMessageId: "client-uuid-98765432",
    };

    const first = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages`,
      headers: { authorization: `Bearer ${user.token}` },
      payload,
    });
    expect(first.statusCode).toBe(202);
    const firstBody = first.json();
    expect(firstBody.userMessage.role).toBe("user");
    expect(firstBody.userMessage.status).toBe("completed");
    expect(firstBody.assistantMessage.role).toBe("assistant");
    expect(firstBody.assistantMessage.status).toBe("pending");
    expect(firstBody.assistantMessage.replyToId).toBe(firstBody.userMessage.id);

    expect(addMock).toHaveBeenCalledTimes(1);
    expect(addMock).toHaveBeenCalledWith(
      "twin-reply",
      { assistantMessageId: firstBody.assistantMessage.id },
      { jobId: firstBody.assistantMessage.id }
    );

    // Duplicate send with same clientMessageId returns 200 with original pair and does not re-enqueue
    const second = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages`,
      headers: { authorization: `Bearer ${user.token}` },
      payload,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().userMessage.id).toBe(firstBody.userMessage.id);
    expect(second.json().assistantMessage.id).toBe(firstBody.assistantMessage.id);
    expect(addMock).toHaveBeenCalledTimes(1);

    // Conversation title auto-populated from first 60 chars
    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/conversations/${convId}`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(detail.json().conversation.title).toBe(payload.content.slice(0, 60));
  });

  it("rejects empty content and content exceeding 8000 chars with 400 validation_error", async () => {
    const user = await registerTestUser(app, "val@example.com", "Val");
    const convRes = await app.inject({
      method: "POST",
      url: "/api/v1/conversations",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {},
    });
    const convId = convRes.json().conversation.id;

    const empty = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { content: "   ", clientMessageId: "client-id-123456" },
    });
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error).toBe("validation_error");

    const tooLong = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { content: "a".repeat(8001), clientMessageId: "client-id-123457" },
    });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json().error).toBe("validation_error");
  });

  it("allows retry only when assistant message is failed", async () => {
    const user = await registerTestUser(app, "retry@example.com", "Retry");
    const convRes = await app.inject({
      method: "POST",
      url: "/api/v1/conversations",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {},
    });
    const convId = convRes.json().conversation.id;

    const sendRes = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { content: "Hello Twin", clientMessageId: "client-retry-12345" },
    });
    const assistantId = sendRes.json().assistantMessage.id;

    const conflict = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages/${assistantId}/retry`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error).toBe("message_not_retryable");

    await prisma.message.update({
      where: { id: assistantId },
      data: { status: "failed", errorCode: "ai_engine_timeout" },
    });

    const retried = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages/${assistantId}/retry`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(retried.statusCode).toBe(202);
    expect(retried.json().assistantMessage.status).toBe("pending");
    expect(retried.json().assistantMessage.errorCode).toBeNull();
    expect(addMock).toHaveBeenCalledTimes(2);
  });
});
