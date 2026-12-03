import { z } from "zod";

export const createConversationSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
});

export const sendMessageSchema = z.object({
  content: z.string().trim().min(1).max(8000),
  clientMessageId: z.string().trim().min(8).max(80),
});

export const listMessagesQuery = z.object({
  before: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const listConversationsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const conversationIdParamSchema = z.object({
  conversationId: z.string().uuid(),
});

export const messageIdParamSchema = z.object({
  conversationId: z.string().uuid(),
  messageId: z.string().uuid(),
});

export type MessageDTO = {
  id: string;
  conversationId: string;
  role: "user" | "assistant";
  status: "pending" | "completed" | "failed";
  content: string;
  createdAt: string;
  completedAt: string | null;
  errorCode: string | null;
  replyToId: string | null;
};

export type ConversationDTO = {
  id: string;
  title: string | null;
  createdAt: string;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
};
