"use client";

import Image from "next/image";
import { AlertCircle, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { MessageDTO } from "@/lib/api/conversations";

type MessageListProps = {
  messages: MessageDTO[];
  hasMore: boolean;
  loadingEarlier: boolean;
  onLoadEarlier: () => void;
  onRetry: (assistantMessageId: string) => void;
  retryingId: string | null;
};

export function MessageList({
  messages,
  hasMore,
  loadingEarlier,
  onLoadEarlier,
  onRetry,
  retryingId,
}: MessageListProps) {
  return (
    <div className="space-y-5">
      {hasMore && (
        <div className="flex justify-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onLoadEarlier}
            disabled={loadingEarlier}
          >
            {loadingEarlier ? "Loading earlier…" : "Load earlier"}
          </Button>
        </div>
      )}

      {messages.map((msg) => {
        const isUser = msg.role === "user";

        if (isUser) {
          return (
            <div key={msg.id} className="flex justify-end">
              <div className="max-w-[82%] rounded-2xl border border-aurora-sage/30 bg-surface-brand px-4 py-3 text-[0.96rem] leading-relaxed text-white sm:max-w-[70%]">
                <p className="whitespace-pre-wrap break-words">{msg.content}</p>
              </div>
            </div>
          );
        }

        return (
          <div key={msg.id} className="flex items-start gap-3">
            <div className="studio-stage relative mt-0.5 size-9 shrink-0 overflow-hidden rounded-xl p-1">
              <Image
                src="/assets/brand/noa-front.png"
                alt="Noa"
                width={36}
                height={36}
                className="size-full scale-110 object-contain"
              />
            </div>

            <div className="min-w-0 max-w-[88%] flex-1 sm:max-w-[78%]">
              {msg.status === "pending" ? (
                <div
                  role="status"
                  aria-live="polite"
                  className="inline-flex items-center gap-2.5 rounded-2xl border border-border bg-surface-2 px-4 py-3 text-sm text-muted-foreground"
                >
                  <span className="size-2 animate-pulse rounded-full bg-aurora-sage" aria-hidden="true" />
                  <span className="font-mono text-xs uppercase tracking-wider text-aurora-sage">
                    Thinking…
                  </span>
                </div>
              ) : msg.status === "failed" ? (
                <div
                  role="alert"
                  className="rounded-2xl border border-destructive/40 bg-destructive/10 px-4 py-3"
                >
                  <div className="flex items-center gap-2 text-sm font-medium text-destructive">
                    <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
                    <span>Noa could not finish this reply</span>
                  </div>
                  <p className="mt-1 font-mono text-xs text-muted-foreground">
                    {msg.errorCode || "ai_engine_error"}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onRetry(msg.id)}
                    disabled={retryingId === msg.id}
                    className="mt-3"
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    {retryingId === msg.id ? "Retrying…" : "Try again"}
                  </Button>
                </div>
              ) : (
                <div className="rounded-2xl border border-border bg-surface-2 px-4 py-3 text-[0.96rem] leading-relaxed text-foreground">
                  <p className="whitespace-pre-wrap break-words">{msg.content}</p>
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
