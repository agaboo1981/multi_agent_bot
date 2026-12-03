"use client";

import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { MessageSquarePlus } from "lucide-react";
import { useSession } from "@/components/app/SessionProvider";
import { Composer } from "@/components/twin/Composer";
import { MessageList } from "@/components/twin/MessageList";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api/client";
import {
  createConversation,
  listConversations,
  listMessages,
  pollMessage,
  retryMessage,
  sendMessage,
  type ConversationDTO,
  type MessageDTO,
} from "@/lib/api/conversations";
import { api, type OnboardingStatus } from "@/lib/api/milestone";

export default function TwinChatPage() {
  const { session, getToken } = useSession();

  const [onboardingStatus, setOnboardingStatus] = useState<OnboardingStatus | null>(null);
  const [conversations, setConversations] = useState<ConversationDTO[]>([]);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageDTO[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingPage, setLoadingPage] = useState(true);
  const [loadingEarlier, setLoadingEarlier] = useState(false);

  const [draft, setDraft] = useState("");
  const [pendingClientMsgId, setPendingClientMsgId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);

  const pollControllers = useRef<Map<string, AbortController>>(new Map());
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const cancelAllPolls = useCallback(() => {
    for (const ctrl of pollControllers.current.values()) {
      ctrl.abort();
    }
    pollControllers.current.clear();
  }, []);

  useEffect(() => cancelAllPolls, [cancelAllPolls]);

  const startPollingAssistant = useCallback(
    (conversationId: string, assistantId: string) => {
      if (!session) return;
      if (pollControllers.current.has(assistantId)) return;

      const controller = new AbortController();
      pollControllers.current.set(assistantId, controller);

      void pollMessage(getToken, conversationId, assistantId, {
        signal: controller.signal,
        workspaceId: session.workspace.id,
        onUpdate: (updated) => {
          setMessages((prev) =>
            prev.map((m) => (m.id === updated.id ? updated : m))
          );
        },
      })
        .catch(() => {})
        .finally(() => {
          pollControllers.current.delete(assistantId);
        });
    },
    [getToken, session]
  );

  const loadConversationMessages = useCallback(
    async (convId: string) => {
      if (!session) return;
      cancelAllPolls();
      const res = await listMessages(
        getToken,
        convId,
        { limit: 50 },
        session.workspace.id
      );
      setMessages(res.items);
      setHasMore(res.hasMore);
      for (const msg of res.items) {
        if (msg.role === "assistant" && msg.status === "pending") {
          startPollingAssistant(convId, msg.id);
        }
      }
    },
    [cancelAllPolls, getToken, session, startPollingAssistant]
  );

  useEffect(() => {
    if (!session) return;
    let cancelled = false;

    async function init() {
      if (!session) return;
      setLoadingPage(true);
      try {
        const [prog, convList] = await Promise.all([
          api.getOnboardingProgress(getToken, session.workspace.id),
          listConversations(getToken, 20, session.workspace.id),
        ]);
        if (cancelled) return;

        setOnboardingStatus(prog.onboardingStatus);
        setConversations(convList);

        const requested =
          typeof window !== "undefined"
            ? new URLSearchParams(window.location.search).get("c")
            : null;
        const target =
          (requested && convList.find((c) => c.id === requested)?.id) ||
          convList[0]?.id ||
          null;

        setActiveConvId(target);
        if (target && prog.onboardingStatus === "completed") {
          await loadConversationMessages(target);
        }
      } finally {
        if (!cancelled) setLoadingPage(false);
      }
    }

    void init();
    return () => {
      cancelled = true;
    };
  }, [session, getToken, loadConversationMessages]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);

  async function selectConversation(convId: string) {
    setActiveConvId(convId);
    setSendError(null);
    await loadConversationMessages(convId);
  }

  async function handleNewConversation() {
    if (!session) return;
    cancelAllPolls();
    const conv = await createConversation(getToken, undefined, session.workspace.id);
    setConversations((prev) => [conv, ...prev]);
    setActiveConvId(conv.id);
    setMessages([]);
    setHasMore(false);
    setSendError(null);
  }

  async function handleLoadEarlier() {
    if (!session || !activeConvId || messages.length === 0 || loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      const oldest = messages[0];
      const res = await listMessages(
        getToken,
        activeConvId,
        { before: oldest.createdAt, limit: 50 },
        session.workspace.id
      );
      setMessages((prev) => [...res.items, ...prev]);
      setHasMore(res.hasMore);
    } finally {
      setLoadingEarlier(false);
    }
  }

  async function handleSend(reuseIdempotency = false) {
    if (!session) return;
    const text = draft.trim();
    if (!text || sending) return;

    const clientMessageId =
      reuseIdempotency && pendingClientMsgId
        ? pendingClientMsgId
        : crypto.randomUUID();
    setPendingClientMsgId(clientMessageId);
    setSending(true);
    setSendError(null);

    try {
      let convId = activeConvId;
      if (!convId) {
        const created = await createConversation(getToken, undefined, session.workspace.id);
        convId = created.id;
        setActiveConvId(convId);
        setConversations((prev) => [created, ...prev]);
      }

      const { userMessage, assistantMessage } = await sendMessage(
        getToken,
        convId,
        text,
        clientMessageId,
        session.workspace.id
      );

      setDraft("");
      setPendingClientMsgId(null);
      setMessages((prev) => {
        const withoutDup = prev.filter(
          (m) => m.id !== userMessage.id && m.id !== assistantMessage.id
        );
        return [...withoutDup, userMessage, assistantMessage];
      });

      setConversations((prev) =>
        prev.map((c) =>
          c.id === convId
            ? {
                ...c,
                title: c.title || text.slice(0, 60),
                lastMessageAt: userMessage.createdAt,
                lastMessagePreview: text.slice(0, 120),
              }
            : c
        )
      );

      if (assistantMessage.status === "pending") {
        startPollingAssistant(convId, assistantMessage.id);
      }
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : "Unable to send message. Your draft has been kept.";
      setSendError(msg);
    } finally {
      setSending(false);
    }
  }

  async function handleRetryAssistant(assistantId: string) {
    if (!session || !activeConvId) return;
    setRetryingId(assistantId);
    try {
      const updated = await retryMessage(
        getToken,
        activeConvId,
        assistantId,
        session.workspace.id
      );
      setMessages((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
      startPollingAssistant(activeConvId, updated.id);
    } finally {
      setRetryingId(null);
    }
  }

  if (loadingPage) {
    return (
      <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] py-24 text-[0.9375rem] text-muted-foreground">
        Loading your Twin conversation…
      </div>
    );
  }

  if (onboardingStatus !== "completed") {
    return (
      <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] py-14">
        <div className="mx-auto max-w-xl rounded-2xl border border-border-strong bg-surface-2 p-7 text-center">
          <div className="studio-stage mx-auto flex size-16 items-center justify-center overflow-hidden rounded-2xl p-1.5">
            <Image
              src="/assets/brand/noa-front.png"
              alt="Noa"
              width={64}
              height={64}
              className="size-full scale-110 object-contain"
            />
          </div>
          <p className="mt-4 font-mono text-xs uppercase tracking-wider text-aurora-sage">
            ONBOARDING REQUIRED
          </p>
          <h1 className="mt-2 font-display text-2xl font-semibold text-foreground">
            Introduce your Twin before chatting
          </h1>
          <p className="mt-2 text-[0.95rem] leading-relaxed text-muted-foreground">
            Finish your ten onboarding questions so Noa understands your goals, working style, and guardrails before your first conversation.
          </p>
          <Button asChild size="lg" className="mt-6 px-6">
            <Link href="/app/onboarding">
              {onboardingStatus === "in_progress" ? "Resume onboarding" : "Start onboarding"}
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex h-[calc(100svh-4rem)] w-full max-w-[var(--max-width)] flex-col px-[var(--gutter)] pb-6 pt-5 lg:h-svh lg:pt-8">
      {/* Header & Conversation Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
        <div className="flex items-center gap-3">
          <div className="studio-stage relative size-10 shrink-0 overflow-hidden rounded-xl p-1">
            <Image
              src="/assets/brand/noa-front.png"
              alt="Noa"
              width={40}
              height={40}
              className="size-full scale-110 object-contain"
            />
          </div>
          <div>
            <h1 className="font-display text-lg font-semibold tracking-tight text-foreground">
              Talk to your Twin
            </h1>
            <p className="font-mono text-[0.7rem] uppercase tracking-wider text-aurora-sage">
              CONTEXT-AWARE · MEMORY SYNCED
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {conversations.length > 0 && (
            <label className="sr-only" htmlFor="conv-select">
              Conversation
            </label>
          )}
          {conversations.length > 0 && (
            <select
              id="conv-select"
              value={activeConvId ?? ""}
              onChange={(e) => void selectConversation(e.target.value)}
              className="h-10 max-w-[14rem] rounded-xl border border-border bg-surface-2 px-3 text-sm text-foreground outline-none focus-visible:border-aurora-sage"
            >
              {conversations.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title || "Untitled conversation"}
                </option>
              ))}
            </select>
          )}
          <Button type="button" variant="outline" size="sm" onClick={() => void handleNewConversation()}>
            <MessageSquarePlus className="size-4" aria-hidden="true" />
            New chat
          </Button>
        </div>
      </div>

      {/* Messages Area */}
      <div className="flex-1 overflow-y-auto py-6">
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <div className="studio-stage relative flex size-16 items-center justify-center overflow-hidden rounded-2xl p-1.5">
              <Image
                src="/assets/brand/noa-hero.png"
                alt="Noa"
                width={64}
                height={64}
                className="size-full scale-110 object-contain"
              />
            </div>
            <h2 className="mt-4 font-display text-xl font-semibold text-foreground">
              Start a conversation with your Twin
            </h2>
            <p className="mt-2 max-w-md text-sm text-muted-foreground">
              Ask for help with a plan, decision, or research question — your Twin already knows your onboarding profile and memories.
            </p>
          </div>
        ) : (
          <MessageList
            messages={messages}
            hasMore={hasMore}
            loadingEarlier={loadingEarlier}
            onLoadEarlier={() => void handleLoadEarlier()}
            onRetry={(id) => void handleRetryAssistant(id)}
            retryingId={retryingId}
          />
        )}
        <div ref={bottomRef} />
      </div>

      {/* Composer */}
      <div className="pt-3">
        <Composer
          value={draft}
          onChange={setDraft}
          onSend={() => void handleSend(false)}
          sending={sending}
          error={sendError}
          onRetrySend={() => void handleSend(true)}
        />
      </div>
    </div>
  );
}
