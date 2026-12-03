"use client";

import type { FormEvent, KeyboardEvent } from "react";
import { ArrowUp, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

type ComposerProps = {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  sending: boolean;
  error?: string | null;
  onRetrySend?: () => void;
};

export function Composer({
  value,
  onChange,
  onSend,
  sending,
  error,
  onRetrySend,
}: ComposerProps) {
  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!sending && value.trim()) {
      onSend();
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      // Respect IME composition (ui-ux-pro-max ime-composition-enter)
      if (e.nativeEvent.isComposing || e.keyCode === 229) {
        return;
      }
      e.preventDefault();
      if (!sending && value.trim()) {
        onSend();
      }
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-2.5">
      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2 text-sm text-destructive"
        >
          <span>{error}</span>
          {onRetrySend && (
            <Button type="button" variant="outline" size="xs" onClick={onRetrySend}>
              <RotateCcw className="size-3" aria-hidden="true" />
              Retry send
            </Button>
          )}
        </div>
      )}

      <div className="flex items-end gap-2.5 rounded-2xl border border-border-strong bg-surface-2 p-2.5 shadow-[0_12px_40px_-18px_rgba(72,127,72,0.35)]">
        <label htmlFor="twin-composer" className="sr-only">
          Message your Twin
        </label>
        <Textarea
          id="twin-composer"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Message your Twin… (Enter to send, Shift+Enter for new line)"
          rows={2}
          className="min-h-[3.25rem] max-h-44 flex-1 resize-none border-0 bg-transparent px-2 py-1.5 text-base shadow-none focus-visible:ring-0"
        />
        <Button
          type="submit"
          size="icon-lg"
          disabled={sending || !value.trim()}
          aria-label={sending ? "Sending message" : "Send message"}
          className="shrink-0"
        >
          <ArrowUp className="size-4.5" aria-hidden="true" />
        </Button>
      </div>
    </form>
  );
}
