import { Prisma, type Conversation, type Message, type PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { AppError } from "../../shared/errors.js";
import type { AuthContext } from "../auth/auth.guard.js";
import { resolveUserEntitlements } from "../billing/entitlements.service.js";
import {
  DEFAULT_TWIN_MESSAGE_RESERVE_UNITS,
  releaseUsageReservationByReference,
  reserveUsageBudget,
} from "../billing/usage.service.js";
import { requireOwnedProject } from "../projects/projects.service.js";
import type { ConversationDTO, MessageDTO } from "./conversations.schemas.js";

function serializeMessage(msg: Message): MessageDTO {
  return {
    id: msg.id,
    conversationId: msg.conversationId,
    role: msg.role,
    status: msg.status,
    content: msg.content,
    createdAt: msg.createdAt.toISOString(),
    completedAt: msg.completedAt ? msg.completedAt.toISOString() : null,
    errorCode: msg.errorCode,
    replyToId: msg.replyToId,
  };
}

function serializeConversation(
  conv: Conversation,
  lastMessagePreview: string | null = null
): ConversationDTO {
  return {
    id: conv.id,
    projectId: conv.projectId,
    title: conv.title,
    createdAt: conv.createdAt.toISOString(),
    lastMessageAt: conv.lastMessageAt ? conv.lastMessageAt.toISOString() : null,
    lastMessagePreview,
  };
}

export async function getOwnedConversation(
  prisma: PrismaClient,
  auth: AuthContext,
  conversationId: string
): Promise<Conversation> {
  const conv = await prisma.conversation.findFirst({
    where: {
      id: conversationId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      archivedAt: null,
    },
  });
  if (!conv) {
    throw new AppError(404, "conversation_not_found", "Conversation not found.");
  }
  return conv;
}

export async function listConversations(
  prisma: PrismaClient,
  auth: AuthContext,
  limit = 20,
  projectId?: string
): Promise<ConversationDTO[]> {
  if (projectId) {
    await requireOwnedProject(prisma, auth, projectId, { allowArchived: true });
  }
  const rows = await prisma.conversation.findMany({
    where: {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      archivedAt: null,
      ...(projectId ? { projectId } : {}),
    },
    orderBy: [
      { lastMessageAt: { sort: "desc", nulls: "last" } },
      { createdAt: "desc" },
    ],
    take: limit,
    include: {
      messages: {
        where: { status: { in: ["completed", "pending"] } },
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { content: true, status: true },
      },
    },
  });

  return rows.map((row) => {
    const latest = row.messages[0];
    const preview =
      latest && latest.content.trim()
        ? latest.content.trim().slice(0, 120)
        : null;
    return serializeConversation(row, preview);
  });
}

export async function createConversation(
  prisma: PrismaClient,
  auth: AuthContext,
  input: { title?: string; projectId?: string }
): Promise<ConversationDTO> {
  if (input.projectId) {
    await requireOwnedProject(prisma, auth, input.projectId);
  }
  const conv = await prisma.conversation.create({
    data: {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      title: input.title?.trim() || null,
      projectId: input.projectId ?? null,
    },
  });
  return serializeConversation(conv, null);
}

export async function getConversationDetail(
  prisma: PrismaClient,
  auth: AuthContext,
  conversationId: string
): Promise<ConversationDTO> {
  const conv = await getOwnedConversation(prisma, auth, conversationId);
  const latest = await prisma.message.findFirst({
    where: { conversationId: conv.id, status: "completed" },
    orderBy: { createdAt: "desc" },
    select: { content: true },
  });
  return serializeConversation(conv, latest?.content?.slice(0, 120) ?? null);
}

export async function listMessages(
  prisma: PrismaClient,
  auth: AuthContext,
  conversationId: string,
  query: { before?: string; limit: number }
): Promise<{ items: MessageDTO[]; hasMore: boolean }> {
  await getOwnedConversation(prisma, auth, conversationId);

  const beforeDate = query.before ? new Date(query.before) : undefined;
  const rows = await prisma.message.findMany({
    where: {
      conversationId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      ...(beforeDate ? { createdAt: { lt: beforeDate } } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: query.limit + 1,
  });

  const hasMore = rows.length > query.limit;
  const sliced = rows.slice(0, query.limit).reverse();
  return {
    items: sliced.map(serializeMessage),
    hasMore,
  };
}

export async function sendMessage(
  prisma: PrismaClient,
  auth: AuthContext,
  conversationId: string,
  input: { content: string; clientMessageId: string }
): Promise<{
  userMessage: MessageDTO;
  assistantMessage: MessageDTO;
  created: boolean;
  reservationId?: string;
}> {
  const conv = await getOwnedConversation(prisma, auth, conversationId);

  const existingUser = await prisma.message.findUnique({
    where: {
      conversationId_clientMessageId: {
        conversationId: conv.id,
        clientMessageId: input.clientMessageId,
      },
    },
  });

  if (existingUser) {
    const existingAssistant = await prisma.message.findFirst({
      where: {
        conversationId: conv.id,
        replyToId: existingUser.id,
        role: "assistant",
      },
    });
    if (existingAssistant) {
      return {
        userMessage: serializeMessage(existingUser),
        assistantMessage: serializeMessage(existingAssistant),
        created: false,
      };
    }
  }

  // Ensure billing catalog, account, and current allowance period exist before locking inside transaction
  await resolveUserEntitlements(prisma, auth.userId, auth.workspaceId);

  try {
    const result = await prisma.$transaction(async (tx) => {
      const now = new Date();
      const userMsg = await tx.message.create({
        data: {
          conversationId: conv.id,
          userId: auth.userId,
          workspaceId: auth.workspaceId,
          role: "user",
          status: "completed",
          content: input.content,
          clientMessageId: input.clientMessageId,
          completedAt: now,
        },
      });

      const assistantMsg = await tx.message.create({
        data: {
          conversationId: conv.id,
          userId: auth.userId,
          workspaceId: auth.workspaceId,
          role: "assistant",
          status: "pending",
          content: "",
          replyToId: userMsg.id,
        },
      });

      await tx.conversation.update({
        where: { id: conv.id },
        data: {
          lastMessageAt: now,
          ...(conv.title ? {} : { title: input.content.slice(0, 60) }),
        },
      });

      const { reservation } = await reserveUsageBudget(tx, {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        referenceType: "twin_message",
        referenceId: assistantMsg.id,
        idempotencyKey: `twin_msg_${assistantMsg.id}`,
        estimatedUnits: DEFAULT_TWIN_MESSAGE_RESERVE_UNITS,
        metadata: {
          conversationId: conv.id,
          userMessageId: userMsg.id,
        },
        now,
      });

      return { userMsg, assistantMsg, reservationId: reservation.id };
    });

    return {
      userMessage: serializeMessage(result.userMsg),
      assistantMessage: serializeMessage(result.assistantMsg),
      created: true,
      reservationId: result.reservationId,
    };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const dupUser = await prisma.message.findUnique({
        where: {
          conversationId_clientMessageId: {
            conversationId: conv.id,
            clientMessageId: input.clientMessageId,
          },
        },
      });
      if (dupUser) {
        const dupAssistant = await prisma.message.findFirst({
          where: {
            conversationId: conv.id,
            replyToId: dupUser.id,
            role: "assistant",
          },
        });
        if (dupAssistant) {
          return {
            userMessage: serializeMessage(dupUser),
            assistantMessage: serializeMessage(dupAssistant),
            created: false,
          };
        }
      }
    }
    throw err;
  }
}

export async function getMessage(
  prisma: PrismaClient,
  auth: AuthContext,
  conversationId: string,
  messageId: string
): Promise<MessageDTO> {
  await getOwnedConversation(prisma, auth, conversationId);

  const msg = await prisma.message.findFirst({
    where: {
      id: messageId,
      conversationId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
    },
  });
  if (!msg) {
    throw new AppError(404, "message_not_found", "Message not found.");
  }
  return serializeMessage(msg);
}

export async function markAssistantMessageFailed(
  prisma: PrismaClient,
  messageId: string,
  errorCode: string
): Promise<void> {
  await releaseUsageReservationByReference(
    prisma,
    "twin_message",
    messageId,
    errorCode
  ).catch(() => false);

  await prisma.message.update({
    where: { id: messageId },
    data: {
      status: "failed",
      errorCode,
      completedAt: new Date(),
    },
  });
}

export async function retryAssistantMessage(
  prisma: PrismaClient,
  auth: AuthContext,
  conversationId: string,
  messageId: string
): Promise<MessageDTO> {
  await getOwnedConversation(prisma, auth, conversationId);

  const msg = await prisma.message.findFirst({
    where: {
      id: messageId,
      conversationId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
    },
  });
  if (!msg) {
    throw new AppError(404, "message_not_found", "Message not found.");
  }
  if (msg.role !== "assistant" || msg.status !== "failed") {
    throw new AppError(409, "message_not_retryable", "Only failed assistant messages can be retried.");
  }

  await resolveUserEntitlements(prisma, auth.userId, auth.workspaceId);

  const updated = await prisma.$transaction(async (tx) => {
    await releaseUsageReservationByReference(
      tx,
      "twin_message",
      msg.id,
      "retry_superseded"
    );

    await reserveUsageBudget(tx, {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      referenceType: "twin_message",
      referenceId: msg.id,
      idempotencyKey: `twin_msg_retry_${msg.id}_${randomUUID()}`,
      estimatedUnits: DEFAULT_TWIN_MESSAGE_RESERVE_UNITS,
      metadata: {
        conversationId,
        retry: true,
      },
    });

    return tx.message.update({
      where: { id: msg.id },
      data: {
        status: "pending",
        errorCode: null,
        content: "",
        completedAt: null,
      },
    });
  });

  return serializeMessage(updated);
}

export async function moveConversationToProject(
  prisma: PrismaClient,
  auth: AuthContext,
  conversationId: string,
  projectId: string | null
): Promise<ConversationDTO> {
  const conv = await getOwnedConversation(prisma, auth, conversationId);
  if (projectId) {
    await requireOwnedProject(prisma, auth, projectId);
  }
  const updated = await prisma.conversation.update({
    where: { id: conv.id },
    data: { projectId },
  });
  return serializeConversation(updated, null);
}
