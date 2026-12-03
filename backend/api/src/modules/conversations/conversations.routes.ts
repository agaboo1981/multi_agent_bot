import type { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { AppError } from "../../shared/errors.js";
import type { TwinReplyJobData } from "../twin/twin.queue.js";
import {
  conversationIdParamSchema,
  createConversationSchema,
  listConversationsQuery,
  listMessagesQuery,
  messageIdParamSchema,
  moveProjectSchema,
  sendMessageSchema,
} from "./conversations.schemas.js";
import {
  createConversation,
  getConversationDetail,
  getMessage,
  listConversations,
  listMessages,
  markAssistantMessageFailed,
  moveConversationToProject,
  retryAssistantMessage,
  sendMessage,
} from "./conversations.service.js";

export function registerConversationRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  authenticate: preHandlerHookHandler,
  twinReplyQueue?: Queue<TwinReplyJobData>
): void {
  app.get("/api/v1/conversations", { preHandler: authenticate }, async (request) => {
    const { limit, projectId } = listConversationsQuery.parse(request.query);
    const items = await listConversations(prisma, request.authContext!, limit, projectId);
    return { items };
  });

  app.post("/api/v1/conversations", { preHandler: authenticate }, async (request, reply) => {
    const body = createConversationSchema.parse(request.body ?? {});
    const conversation = await createConversation(prisma, request.authContext!, body);
    return reply.code(201).send({ conversation });
  });

  app.get(
    "/api/v1/conversations/:conversationId",
    { preHandler: authenticate },
    async (request) => {
      const { conversationId } = conversationIdParamSchema.parse(request.params);
      const conversation = await getConversationDetail(
        prisma,
        request.authContext!,
        conversationId
      );
      return { conversation };
    }
  );

  app.patch(
    "/api/v1/conversations/:conversationId/project",
    { preHandler: authenticate },
    async (request) => {
      const { conversationId } = conversationIdParamSchema.parse(request.params);
      const body = moveProjectSchema.parse(request.body ?? {});
      const conversation = await moveConversationToProject(
        prisma,
        request.authContext!,
        conversationId,
        body.projectId
      );
      return { conversation };
    }
  );

  app.get(
    "/api/v1/conversations/:conversationId/messages",
    { preHandler: authenticate },
    async (request) => {
      const { conversationId } = conversationIdParamSchema.parse(request.params);
      const query = listMessagesQuery.parse(request.query);
      return listMessages(prisma, request.authContext!, conversationId, query);
    }
  );

  app.post(
    "/api/v1/conversations/:conversationId/messages",
    { preHandler: authenticate },
    async (request, reply) => {
      const { conversationId } = conversationIdParamSchema.parse(request.params);
      const body = sendMessageSchema.parse(request.body);
      const result = await sendMessage(
        prisma,
        request.authContext!,
        conversationId,
        body
      );

      if (!result.created) {
        return reply.code(200).send({
          userMessage: result.userMessage,
          assistantMessage: result.assistantMessage,
        });
      }

      if (!twinReplyQueue) {
        await markAssistantMessageFailed(
          prisma,
          result.assistantMessage.id,
          "queue_unavailable"
        );
        throw new AppError(
          503,
          "ai_queue_unavailable",
          "Background reply queue is not configured."
        );
      }

      try {
        await twinReplyQueue.add(
          "twin-reply",
          { assistantMessageId: result.assistantMessage.id },
          { jobId: result.assistantMessage.id }
        );
      } catch {
        await markAssistantMessageFailed(
          prisma,
          result.assistantMessage.id,
          "queue_enqueue_failed"
        );
        throw new AppError(
          503,
          "ai_queue_unavailable",
          "Failed enqueueing background reply job."
        );
      }

      return reply.code(202).send({
        userMessage: result.userMessage,
        assistantMessage: result.assistantMessage,
      });
    }
  );

  app.get(
    "/api/v1/conversations/:conversationId/messages/:messageId",
    { preHandler: authenticate },
    async (request) => {
      const { conversationId, messageId } = messageIdParamSchema.parse(request.params);
      const message = await getMessage(
        prisma,
        request.authContext!,
        conversationId,
        messageId
      );
      return { message };
    }
  );

  app.post(
    "/api/v1/conversations/:conversationId/messages/:messageId/retry",
    { preHandler: authenticate },
    async (request, reply) => {
      const { conversationId, messageId } = messageIdParamSchema.parse(request.params);
      const assistantMessage = await retryAssistantMessage(
        prisma,
        request.authContext!,
        conversationId,
        messageId
      );

      if (!twinReplyQueue) {
        await markAssistantMessageFailed(prisma, assistantMessage.id, "queue_unavailable");
        throw new AppError(
          503,
          "ai_queue_unavailable",
          "Background reply queue is not configured."
        );
      }

      const retryJobId = `${assistantMessage.id}_retry_${Date.now()}`;
      try {
        await twinReplyQueue.add(
          "twin-reply",
          { assistantMessageId: assistantMessage.id },
          { jobId: retryJobId }
        );
      } catch {
        await markAssistantMessageFailed(prisma, assistantMessage.id, "queue_enqueue_failed");
        throw new AppError(
          503,
          "ai_queue_unavailable",
          "Failed enqueueing background reply job."
        );
      }

      return reply.code(202).send({ assistantMessage });
    }
  );
}
