import type { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../shared/errors.js";
import type { ConversationMemoryJobData } from "./memory.queue.js";
import {
  deleteMemory,
  getMemorySettings,
  listMemories,
  updateMemory,
  updateMemorySettings,
} from "./memory.service.js";

const categoryEnum = z.enum(["profile", "episodic", "working_context"]);

const listQuerySchema = z.object({
  q: z.string().max(200).optional(),
  category: categoryEnum.optional(),
  projectSlug: z.string().max(120).optional(),
  includeSuperseded: z.enum(["true", "false"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const patchMemorySchema = z
  .object({
    content: z.string().trim().min(1).max(4000).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    status: z.enum(["confirmed", "disputed"]).optional(),
  })
  .refine(
    (v) => v.content !== undefined || v.title !== undefined || v.status !== undefined,
    { message: "Provide content, title, or status to update." }
  );

const patchSettingsSchema = z.object({
  automaticMemoryEnabled: z.boolean().optional(),
  askBeforeSensitive: z.boolean().optional(),
  checkInsEnabled: z.boolean().optional(),
  checkInFrequencyDays: z.number().int().min(1).max(90).optional(),
});

const postEventSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
  projectSlug: z.string().trim().max(120).optional(),
  userMessage: z.string().trim().min(1).max(16000),
  assistantMessage: z.string().max(16000).optional(),
});

const uuidParamSchema = z.object({
  memoryId: z.string().uuid(),
});

export function registerMemoryRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  authenticate: preHandlerHookHandler,
  memoryQueue?: Queue<ConversationMemoryJobData>
): void {
  app.get("/api/v1/memories", { preHandler: authenticate }, async (request) => {
    const query = listQuerySchema.parse(request.query);
    const items = await listMemories(prisma, request.authContext!, {
      q: query.q,
      category: query.category,
      projectSlug: query.projectSlug,
      includeSuperseded: query.includeSuperseded === "true",
      limit: query.limit,
    });
    return { items };
  });

  app.patch("/api/v1/memories/:memoryId", { preHandler: authenticate }, async (request) => {
    const { memoryId } = uuidParamSchema.parse(request.params);
    const body = patchMemorySchema.parse(request.body);
    const item = await updateMemory(prisma, request.authContext!, memoryId, body);
    return { item };
  });

  app.delete("/api/v1/memories/:memoryId", { preHandler: authenticate }, async (request) => {
    const { memoryId } = uuidParamSchema.parse(request.params);
    await deleteMemory(prisma, request.authContext!, memoryId);
    return { deleted: true, id: memoryId };
  });

  app.get("/api/v1/memories/settings", { preHandler: authenticate }, async (request) => {
    const settings = await getMemorySettings(prisma, request.authContext!);
    return { settings };
  });

  app.patch("/api/v1/memories/settings", { preHandler: authenticate }, async (request) => {
    const body = patchSettingsSchema.parse(request.body);
    const settings = await updateMemorySettings(prisma, request.authContext!, body);
    return { settings };
  });

  app.post("/api/v1/memories/events", { preHandler: authenticate }, async (request, reply) => {
    if (!memoryQueue) {
      throw new AppError(
        503,
        "memory_queue_unavailable",
        "Background memory queue is not configured."
      );
    }

    const auth = request.authContext!;
    const body = postEventSchema.parse(request.body);
    const idempotencyKey = body.idempotencyKey ?? `evt_${randomUUID()}`;
    const jobId = `${auth.userId}__${idempotencyKey}`;

    await memoryQueue.add(
      "extract-conversation-memory",
      {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        idempotencyKey,
        projectSlug: body.projectSlug ?? null,
        userMessage: body.userMessage,
        assistantMessage: body.assistantMessage,
      },
      { jobId }
    );

    return reply.code(202).send({
      queued: true,
      jobId,
      idempotencyKey,
    });
  });
}
