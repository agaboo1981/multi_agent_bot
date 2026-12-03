"use client";

import Image from "next/image";
import Link from "next/link";
import { useState } from "react";
import { ArrowUp, CornerDownLeft } from "lucide-react";
import { SPECIALIST_TEAMS, SITE } from "@/lib/site";

export function HeroCommandPreview() {
  const [selectedId, setSelectedId] = useState<string>(SPECIALIST_TEAMS[0].id);
  const activeTeam = SPECIALIST_TEAMS.find((t) => t.id === selectedId) ?? SPECIALIST_TEAMS[0];

  return (
    <div className="mx-auto mt-10 w-full max-w-2xl text-left">
      {/* Grok-style Obsidian Command Bar */}
      <div className="rounded-2xl border border-border-strong bg-surface-2/95 p-3.5 shadow-[0_24px_80px_-24px_rgba(72,127,72,0.35)] backdrop-blur-md sm:p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-border bg-surface-brand">
                <Image src="/assets/noa-logo.png" alt="" width={16} height={16} className="size-3.5 object-contain" />
              </span>
              <span className="font-mono text-[0.6875rem] uppercase tracking-wider text-aurora-sage">
                Ask Noa
              </span>
            </div>
            <p className="mt-2 text-[0.98rem] leading-relaxed text-foreground sm:text-base">
              {activeTeam.samplePrompt}
            </p>
          </div>

          <Link
            href={SITE.signUpHref}
            aria-label="Try this prompt in Noa"
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-transform hover:scale-[1.03] hover:bg-primary/90 active:translate-y-px"
          >
            <ArrowUp className="size-4" aria-hidden="true" />
          </Link>
        </div>

        {/* Clickable Prompt Chips */}
        <div
          role="group"
          aria-label="Example specialist tasks"
          className="mt-4 flex flex-wrap items-center gap-2 border-t border-border pt-3.5"
        >
          {SPECIALIST_TEAMS.map((team) => {
            const active = team.id === activeTeam.id;
            return (
              <button
                key={team.id}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedId(team.id)}
                className={`inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors sm:min-h-9 ${
                  active
                    ? "border-border-strong bg-surface-3 text-foreground"
                    : "border-border bg-surface-1/80 text-muted-foreground hover:border-border-strong hover:text-foreground"
                }`}
              >
                <span
                  className="size-2 rounded-full"
                  style={{ backgroundColor: team.accentHex }}
                  aria-hidden="true"
                />
                <span>{team.shortName}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Live Routing Strip showing Noa -> OpenBot Specialist Drone */}
      <div
        aria-live="polite"
        className="mt-3 flex items-center justify-between gap-3 rounded-2xl border border-border bg-surface-1/90 px-4 py-3"
      >
        <div className="flex min-w-0 items-center gap-3">
          <div
            className="studio-stage relative size-11 shrink-0 overflow-hidden rounded-full p-1"
            style={{
              boxShadow: `0 0 24px -4px ${activeTeam.accentHex}66, inset 0 0 0 1px ${activeTeam.accentHex}44`,
            }}
          >
            <Image
              src={activeTeam.imageSrc}
              alt={`${activeTeam.name} specialist drone`}
              width={44}
              height={44}
              className="size-full scale-110 object-contain"
            />
          </div>
          <div className="min-w-0">
            <p className="truncate font-mono text-[0.75rem] tracking-wide text-aurora-sage">
              {activeTeam.routeStatus}
            </p>
            <p className="truncate text-[0.875rem] text-muted-foreground">
              {activeTeam.summary}
            </p>
          </div>
        </div>
        <span className="hidden shrink-0 items-center gap-1 rounded-full border border-border bg-surface-2 px-2.5 py-1 font-mono text-[0.6875rem] text-subtle-foreground sm:inline-flex">
          <CornerDownLeft className="size-3" aria-hidden="true" />
          READY
        </span>
      </div>
    </div>
  );
}
