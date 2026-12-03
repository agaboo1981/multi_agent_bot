"use client";

import { useState } from "react";
import { MessageSquareText, Mic, SplitSquareHorizontal } from "lucide-react";
import { Reveal } from "@/components/visuals/Reveal";
import { INTERACTION_MODES, type InteractionMode } from "@/lib/site";

const MODE_ICONS: Record<InteractionMode["id"], typeof Mic> = {
  voice: Mic,
  chat: MessageSquareText,
  hybrid: SplitSquareHorizontal,
};

export function NaturalInteractionSection() {
  const [activeId, setActiveId] = useState<InteractionMode["id"]>("hybrid");
  const activeMode = INTERACTION_MODES.find((m) => m.id === activeId) ?? INTERACTION_MODES[0];

  return (
    <section
      id="interaction"
      className="relative overflow-hidden border-t border-border bg-background px-[var(--gutter)] py-[var(--section-y)]"
    >
      <div className="relative z-10 mx-auto w-full max-w-[var(--max-width)]">
        <Reveal>
          <span className="font-mono text-[0.75rem] uppercase tracking-[0.14em] text-aurora-sage">
            04 / Interaction Modes
          </span>
        </Reveal>
        <Reveal
          as="h2"
          delay={0.04}
          className="mt-3 max-w-2xl font-display text-[clamp(1.9rem,1.4rem+1.8vw,3rem)] text-foreground"
        >
          Voice, chat, or hybrid
        </Reveal>
        <Reveal as="p" delay={0.08} className="mt-4 max-w-2xl text-[1.0625rem] leading-8 text-muted-foreground">
          Work with your Twin the way that fits the moment — speak, type, or do both at once.
        </Reveal>

        <div className="mt-10 grid gap-5 lg:grid-cols-3">
          {INTERACTION_MODES.map((mode, index) => {
            const Icon = MODE_ICONS[mode.id];
            const active = mode.id === activeMode.id;
            return (
              <Reveal key={mode.id} delay={index * 0.06}>
                <button
                  type="button"
                  aria-pressed={active}
                  onClick={() => setActiveId(mode.id)}
                  className={`flex h-full w-full cursor-pointer flex-col rounded-2xl border p-6 text-left transition-colors ${
                    active
                      ? "border-aurora-sage/50 bg-surface-2 shadow-[0_0_32px_-16px_rgba(155,199,159,0.5)]"
                      : "border-border bg-surface-1/80 hover:border-border-strong hover:bg-surface-2/60"
                  }`}
                >
                  <div className="flex w-full items-center justify-between">
                    <span
                      className={`inline-flex size-10 items-center justify-center rounded-xl border ${
                        active
                          ? "border-aurora-sage/40 bg-surface-brand text-aurora-sage"
                          : "border-border bg-surface-2 text-muted-foreground"
                      }`}
                    >
                      <Icon className="size-4.5" aria-hidden="true" />
                    </span>
                    <span className="font-mono text-[0.6875rem] uppercase tracking-wider text-subtle-foreground">
                      {active ? "SELECTED" : "MODE"}
                    </span>
                  </div>
                  <h3 className="mt-5 font-display text-[1.25rem] font-semibold text-foreground">{mode.title}</h3>
                  <p className="mt-2 text-[0.98rem] leading-7 text-foreground/90">{mode.body}</p>
                  <p className="mt-3 text-[0.9rem] leading-6 text-muted-foreground">{mode.detail}</p>
                </button>
              </Reveal>
            );
          })}
        </div>

        {/* Live Mode Preview Bar */}
        <div
          aria-live="polite"
          className="mt-5 flex flex-col justify-between gap-3 rounded-2xl border border-border bg-surface-2 px-5 py-4 sm:flex-row sm:items-center"
        >
          <p className="text-[0.95rem] text-foreground">{activeMode.previewLine}</p>
          <span className="shrink-0 self-start rounded-full border border-aurora-forest/40 bg-surface-brand px-3 py-1 font-mono text-[0.6875rem] tracking-wider text-aurora-sage sm:self-auto">
            {activeMode.previewStatus}
          </span>
        </div>
      </div>
    </section>
  );
}
