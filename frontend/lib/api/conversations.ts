import { apiFetch, ApiError, type TokenGetter } from "@/lib/api/client";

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

export async function listConversations(
  getToken: TokenGetter,
  limit = 20,
  workspaceId?: string
): Promise<ConversationDTO[]> {
  const res = await apiFetch<{ items: ConversationDTO[] }>(
    getToken,
    `/api/v1/conversations?limit=${limit}`,
    { workspaceId }
  );
  return res.items;
}

export async function createConversation(
  getToken: TokenGetter,
  title?: string,
  workspaceId?: string
): Promise<ConversationDTO> {
  const res = await apiFetch<{ conversation: ConversationDTO }>(
    getToken,
    "/api/v1/conversations",
    {
      method: "POST",
      body: JSON.stringify(title ? { title } : {}),
      workspaceId,
    }
  );
  return res.conversation;
}

export async function listMessages(
  getToken: TokenGetter,
  conversationId: string,
  options: { before?: string; limit?: number } = {},
  workspaceId?: string
): Promise<{ items: MessageDTO[]; hasMore: boolean }> {
  const params = new URLSearchParams();
  if (options.before) params.set("before", options.before);
  if (options.limit) params.set("limit", String(options.limit));
  const qs = params.toString();
  return apiFetch<{ items: MessageDTO[]; hasMore: boolean }>(
    getToken,
    `/api/v1/conversations/${conversationId}/messages${qs ? `?${qs}` : ""}`,
    { workspaceId }
  );
}

export async function sendMessage(
  getToken: TokenGetter,
  conversationId: string,
  content: string,
  clientMessageId: string,
  workspaceId?: string
): Promise<{ userMessage: MessageDTO; assistantMessage: MessageDTO }> {
  return apiFetch<{ userMessage: MessageDTO; assistantMessage: MessageDTO }>(
    getToken,
    `/api/v1/conversations/${conversationId}/messages`,
    {
      method: "POST",
      body: JSON.stringify({ content, clientMessageId }),
      workspaceId,
    }
  );
}

export async function getMessage(
  getToken: TokenGetter,
  conversationId: string,
  messageId: string,
  workspaceId?: string
): Promise<MessageDTO> {
  const res = await apiFetch<{ message: MessageDTO }>(
    getToken,
    `/api/v1/conversations/${conversationId}/messages/${messageId}`,
    { workspaceId }
  );
  return res.message;
}

export async function retryMessage(
  getToken: TokenGetter,
  conversationId: string,
  messageId: string,
  workspaceId?: string
): Promise<MessageDTO> {
  const res = await apiFetch<{ assistantMessage: MessageDTO }>(
    getToken,
    `/api/v1/conversations/${conversationId}/messages/${messageId}/retry`,
    { method: "POST", workspaceId }
  );
  return res.assistantMessage;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function pollMessage(
  getToken: TokenGetter,
  conversationId: string,
  messageId: string,
  options: {
    signal?: AbortSignal;
    onUpdate?: (msg: MessageDTO) => void;
    workspaceId?: string;
    maxDurationMs?: number;
  } = {}
): Promise<MessageDTO> {
  const maxDurationMs = options.maxDurationMs ?? 120_000;
  const startedAt = Date.now();
  let attempt = 0;

  while (Date.now() - startedAt < maxDurationMs) {
    const delayMs = attempt < 5 ? 1000 : attempt === 5 ? 2000 : 4000;
    attempt += 1;

    try {
      await sleepWithAbort(delayMs, options.signal);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw err;
      }
    }

    if (options.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    try {
      const msg = await getMessage(getToken, conversationId, messageId, options.workspaceId);
      options.onUpdate?.(msg);
      if (msg.status !== "pending") {
        return msg;
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === "network_error") {
        // Keep polling through transient network glitches
        continue;
      }
      throw err;
    }
  }

  const timedOut: MessageDTO = {
    id: messageId,
    conversationId,
    role: "assistant",
    status: "failed",
    content: "",
    createdAt: new Date(startedAt).toISOString(),
    completedAt: new Date().toISOString(),
    errorCode: "client_timeout",
    replyToId: null,
  };
  options.onUpdate?.(timedOut);
  return timedOut;
}
