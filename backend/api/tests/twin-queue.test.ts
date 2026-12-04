import type { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import type { ConversationMemoryJobData } from "../src/modules/memory/memory.queue.js";
import {
  AiEngineError,
  type AiEngineClient,
} from "../src/modules/twin/ai-engine.client.js";
import { processTwinReply } from "../src/modules/twin/twin.queue.js";
import { signInternalRequest } from "../src/shared/internal-signature.js";
import {
  createTestPrisma,
  registerTestUser,
  resetDatabase,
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

describe("Twin Reply Worker & Internal Signing (Task 4)", () => {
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
    });
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  it("completes a pending reply and enqueues memory extraction", async () => {
    const user = await registerTestUser(app, "tq1@example.com", "TQ1");
    const conv = await prisma.conversation.create({
      data: { userId: user.userId, workspaceId: user.workspaceId, title: "Test" },
    });
    const userMsg = await prisma.message.create({
      data: {
        conversationId: conv.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        role: "user",
        status: "completed",
        content: "I prefer concise bullet-point updates.",
        clientMessageId: "cmsg-11111111",
      },
    });
    const assistantMsg = await prisma.message.create({
      data: {
        conversationId: conv.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        role: "assistant",
        status: "pending",
        content: "",
        replyToId: userMsg.id,
      },
    });

    const aiClient: AiEngineClient = {
      respond: vi.fn(async () => ({
        content: "Noted — I will keep updates in concise bullet points.",
        engineTaskId: "task_123",
      })),
    };
    const memoryAdd = vi.fn(async () => ({ id: "mem-job" }));
    const memoryQueue = { add: memoryAdd } as unknown as Queue<ConversationMemoryJobData>;

    const outcome = await processTwinReply(prisma, aiClient, memoryQueue, {
      assistantMessageId: assistantMsg.id,
    });

    expect(outcome).toBe("completed");
    const updated = await prisma.message.findUnique({ where: { id: assistantMsg.id } });
    expect(updated?.status).toBe("completed");
    expect(updated?.content).toBe("Noted — I will keep updates in concise bullet points.");
    expect(updated?.completedAt).toBeTruthy();

    expect(memoryAdd).toHaveBeenCalledTimes(1);
    expect(memoryAdd).toHaveBeenCalledWith(
      "extract-conversation-memory",
      expect.objectContaining({
        userId: user.userId,
        workspaceId: user.workspaceId,
        idempotencyKey: `msg_${userMsg.id}`,
        userMessage: userMsg.content,
        assistantMessage: "Noted — I will keep updates in concise bullet points.",
      }),
      { jobId: `${user.userId}__msg_${userMsg.id}` }
    );
  });

  it("marks failed with ai_engine_timeout on timeout and skips memory extraction", async () => {
    const user = await registerTestUser(app, "tq2@example.com", "TQ2");
    const conv = await prisma.conversation.create({
      data: { userId: user.userId, workspaceId: user.workspaceId },
    });
    const userMsg = await prisma.message.create({
      data: {
        conversationId: conv.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        role: "user",
        status: "completed",
        content: "Hello?",
        clientMessageId: "cmsg-22222222",
      },
    });
    const assistantMsg = await prisma.message.create({
      data: {
        conversationId: conv.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        role: "assistant",
        status: "pending",
        content: "",
        replyToId: userMsg.id,
      },
    });

    const aiClient: AiEngineClient = {
      respond: vi.fn(async () => {
        throw new AiEngineError("ai_engine_timeout", "Timed out", false);
      }),
    };
    const memoryAdd = vi.fn();
    const memoryQueue = { add: memoryAdd } as unknown as Queue<ConversationMemoryJobData>;

    const outcome = await processTwinReply(prisma, aiClient, memoryQueue, {
      assistantMessageId: assistantMsg.id,
    });

    expect(outcome).toBe("failed");
    const updated = await prisma.message.findUnique({ where: { id: assistantMsg.id } });
    expect(updated?.status).toBe("failed");
    expect(updated?.errorCode).toBe("ai_engine_timeout");
    expect(updated?.content).toBe("");
    expect(memoryAdd).not.toHaveBeenCalled();
  });

  it("skips non-pending messages without calling AI engine", async () => {
    const user = await registerTestUser(app, "tq3@example.com", "TQ3");
    const conv = await prisma.conversation.create({
      data: { userId: user.userId, workspaceId: user.workspaceId },
    });
    const completedMsg = await prisma.message.create({
      data: {
        conversationId: conv.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        role: "assistant",
        status: "completed",
        content: "Already answered.",
      },
    });

    const respond = vi.fn();
    const outcome = await processTwinReply(
      prisma,
      { respond },
      undefined,
      { assistantMessageId: completedMsg.id }
    );
    expect(outcome).toBe("skipped");
    expect(respond).not.toHaveBeenCalled();
  });

  it("sends only this conversation's completed history in chronological order", async () => {
    const user = await registerTestUser(app, "tq4@example.com", "TQ4");
    const convA = await prisma.conversation.create({
      data: { userId: user.userId, workspaceId: user.workspaceId, title: "A" },
    });
    const convB = await prisma.conversation.create({
      data: { userId: user.userId, workspaceId: user.workspaceId, title: "B" },
    });

    const t0 = new Date("2026-12-03T10:00:00Z");
    const t1 = new Date("2026-12-03T10:01:00Z");
    const t2 = new Date("2026-12-03T10:02:00Z");

    await prisma.message.create({
      data: {
        conversationId: convB.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        role: "user",
        status: "completed",
        content: "Other conversation secret",
        createdAt: t0,
      },
    });

    await prisma.message.create({
      data: {
        conversationId: convA.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        role: "user",
        status: "completed",
        content: "First question",
        createdAt: t0,
      },
    });
    await prisma.message.create({
      data: {
        conversationId: convA.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        role: "assistant",
        status: "completed",
        content: "First answer",
        createdAt: t1,
      },
    });
    const currentUserMsg = await prisma.message.create({
      data: {
        conversationId: convA.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        role: "user",
        status: "completed",
        content: "Follow-up question",
        createdAt: t2,
      },
    });
    const pendingAssistant = await prisma.message.create({
      data: {
        conversationId: convA.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        role: "assistant",
        status: "pending",
        content: "",
        replyToId: currentUserMsg.id,
        createdAt: t2,
      },
    });

    const respond = vi.fn(async () => ({ content: "Follow-up answer" }));
    await processTwinReply(prisma, { respond }, undefined, {
      assistantMessageId: pendingAssistant.id,
    });

    expect(respond).toHaveBeenCalledWith(
      expect.objectContaining({
        history: [
          { role: "user", content: "First question" },
          { role: "assistant", content: "First answer" },
        ],
      })
    );
  });

  it("signInternalRequest output is accepted by createInternalAuthGuard", async () => {
    const user = await registerTestUser(app, "sign@example.com", "Signer");
    const url = `/internal/v1/users/${user.userId}/twin-context?workspaceId=${user.workspaceId}`;
    const headers = signInternalRequest(TEST_INTERNAL_SECRET, "GET", url);

    const res = await app.inject({
      method: "GET",
      url,
      headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.id).toBe(user.userId);
  });

  it("forwards projectId to aiClient and tags extracted memory job with projectSlug", async () => {
    const user = await registerTestUser(app, "tqproj@example.com", "TQProj");
    const project = await prisma.project.create({
      data: {
        workspaceId: user.workspaceId,
        ownerUserId: user.userId,
        slug: "apollo-launch",
        name: "Apollo Launch",
      },
    });
    const conv = await prisma.conversation.create({
      data: {
        userId: user.userId,
        workspaceId: user.workspaceId,
        projectId: project.id,
        title: "Apollo Planning",
      },
    });
    const userMsg = await prisma.message.create({
      data: {
        conversationId: conv.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        role: "user",
        status: "completed",
        content: "Keep the Apollo launch checklist concise.",
        clientMessageId: "cmsg-proj-1",
      },
    });
    const assistantMsg = await prisma.message.create({
      data: {
        conversationId: conv.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        role: "assistant",
        status: "pending",
        content: "",
        replyToId: userMsg.id,
      },
    });

    const respond = vi.fn(async () => ({
      content: "Got it, concise Apollo launch updates.",
    }));
    const memoryAdd = vi.fn(async () => ({ id: "mem-proj-job" }));
    const memoryQueue = { add: memoryAdd } as unknown as Queue<ConversationMemoryJobData>;

    const outcome = await processTwinReply(prisma, { respond }, memoryQueue, {
      assistantMessageId: assistantMsg.id,
    });

    expect(outcome).toBe("completed");
    expect(respond).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: project.id,
      })
    );
    expect(memoryAdd).toHaveBeenCalledWith(
      "extract-conversation-memory",
      expect.objectContaining({
        userId: user.userId,
        workspaceId: user.workspaceId,
        projectSlug: project.slug,
      }),
      { jobId: `${user.userId}__msg_${userMsg.id}` }
    );
  });
});

