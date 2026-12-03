import type { PrismaClient } from "@prisma/client";
import { Queue, Worker, type ConnectionOptions } from "bullmq";
import type { ConversationMemoryJobData } from "../memory/memory.queue.js";
import { AiEngineError, type AiEngineClient } from "./ai-engine.client.js";

export const TWIN_REPLY_QUEUE_NAME = "user-twin-replies";

export interface TwinReplyJobData {
  assistantMessageId: string;
}

function parseRedisConnection(redisUrl: string): ConnectionOptions {
  const parsed = new URL(redisUrl);
  return {
    host: parsed.hostname || "127.0.0.1",
    port: Number(parsed.port || 6379),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    maxRetriesPerRequest: null,
  };
}

export function createTwinReplyQueue(
  redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379",
  queueName = TWIN_REPLY_QUEUE_NAME
): Queue<TwinReplyJobData> {
  return new Queue<TwinReplyJobData>(queueName, {
    connection: parseRedisConnection(redisUrl),
    defaultJobOptions: {
      attempts: 2,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: 500,
      removeOnFail: 500,
    },
  });
}

export async function processTwinReply(
  prisma: PrismaClient,
  aiClient: AiEngineClient,
  memoryQueue: Queue<ConversationMemoryJobData> | undefined,
  data: TwinReplyJobData,
  options: { isFinalAttempt?: boolean } = {}
): Promise<"completed" | "skipped" | "failed"> {
  const isFinalAttempt = options.isFinalAttempt ?? true;

  const assistantMsg = await prisma.message.findUnique({
    where: { id: data.assistantMessageId },
  });
  if (!assistantMsg || assistantMsg.role !== "assistant" || assistantMsg.status !== "pending") {
    return "skipped";
  }

  if (!assistantMsg.replyToId) {
    await prisma.message.update({
      where: { id: assistantMsg.id },
      data: {
        status: "failed",
        errorCode: "missing_user_message",
        content: "",
        completedAt: new Date(),
      },
    });
    return "failed";
  }

  const userMsg = await prisma.message.findUnique({
    where: { id: assistantMsg.replyToId },
  });
  if (!userMsg) {
    await prisma.message.update({
      where: { id: assistantMsg.id },
      data: {
        status: "failed",
        errorCode: "missing_user_message",
        content: "",
        completedAt: new Date(),
      },
    });
    return "failed";
  }

  const recentCompleted = await prisma.message.findMany({
    where: {
      conversationId: assistantMsg.conversationId,
      status: "completed",
      id: { notIn: [assistantMsg.id, userMsg.id] },
      createdAt: { lt: userMsg.createdAt },
    },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: {
      role: true,
      content: true,
    },
  });

  const history = recentCompleted.reverse().map((m) => ({
    role: m.role,
    content: m.content,
  }));

  try {
    const reply = await aiClient.respond({
      userId: assistantMsg.userId,
      workspaceId: assistantMsg.workspaceId,
      conversationId: assistantMsg.conversationId,
      messageId: assistantMsg.id,
      message: userMsg.content,
      history,
    });

    const now = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.message.update({
        where: { id: assistantMsg.id },
        data: {
          content: reply.content,
          status: "completed",
          errorCode: null,
          completedAt: now,
        },
      });
      await tx.conversation.update({
        where: { id: assistantMsg.conversationId },
        data: { lastMessageAt: now },
      });
    });

    if (memoryQueue) {
      const idempotencyKey = `msg_${userMsg.id}`;
      await memoryQueue.add(
        "extract-conversation-memory",
        {
          userId: assistantMsg.userId,
          workspaceId: assistantMsg.workspaceId,
          idempotencyKey,
          projectSlug: null,
          userMessage: userMsg.content,
          assistantMessage: reply.content,
        },
        { jobId: `${assistantMsg.userId}__${idempotencyKey}` }
      );
    }

    return "completed";
  } catch (err) {
    const engineErr =
      err instanceof AiEngineError
        ? err
        : new AiEngineError("ai_engine_error", "AI engine failed.", false);

    if (engineErr.retryable && !isFinalAttempt) {
      throw engineErr;
    }

    await prisma.message.update({
      where: { id: assistantMsg.id },
      data: {
        status: "failed",
        errorCode: engineErr.code,
        content: "",
        completedAt: new Date(),
      },
    });
    return "failed";
  }
}

export function createTwinReplyWorker(
  prisma: PrismaClient,
  aiClient: AiEngineClient,
  memoryQueue: Queue<ConversationMemoryJobData> | undefined,
  redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379",
  queueName = TWIN_REPLY_QUEUE_NAME
): Worker<TwinReplyJobData> {
  return new Worker<TwinReplyJobData>(
    queueName,
    async (job) => {
      const maxAttempts = job.opts.attempts ?? 1;
      const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;
      return processTwinReply(prisma, aiClient, memoryQueue, job.data, {
        isFinalAttempt,
      });
    },
    {
      connection: parseRedisConnection(redisUrl),
      concurrency: 4,
    }
  );
}
