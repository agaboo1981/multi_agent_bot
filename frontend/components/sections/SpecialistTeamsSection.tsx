"use client";

import Image from "next/image";
import { Tabs as TabsPrimitive } from "radix-ui";
import { ArrowUpRight, Check } from "lucide-react";
import { ReducedMotionVideo } from "@/components/visuals/ReducedMotionVideo";
import { Reveal } from "@/components/visuals/Reveal";
import { PRODUCT_NAME, SPECIALIST_TEAMS } from "@/lib/site";

export function SpecialistTeamsSection() {
  return (
    <section
      id="features"
      className="border-t border-border bg-background px-[var(--gutter)] py-[var(--section-y)]"
    >
      <div className="mx-auto w-full max-w-[var(--max-width)]">
        <Reveal>
          <span className="font-mono text-[0.75rem] uppercase tracking-[0.14em] text-aurora-sage">
            02 / Specialist Fleet
          </span>
        </Reveal>
        <Reveal
          as="h2"
          delay={0.04}
          className="mt-3 max-w-2xl font-display text-[clamp(1.9rem,1.4rem+1.8vw,3rem)] text-foreground"
        >
          Specialist AI teams, working as one
        </Reveal>
        <Reveal as="p" delay={0.08} className="mt-4 max-w-2xl text-[1.0625rem] leading-8 text-muted-foreground">
          Your Twin coordinates organised professional teams — not disconnected chatbot personalities. Each team has
          specialised responsibilities and collaborates with the others under {PRODUCT_NAME} to complete real work.
        </Reveal>

        <Reveal delay={0.12} className="mt-10">
          <TabsPrimitive.Root defaultValue={SPECIALIST_TEAMS[0].id}>
            <TabsPrimitive.List
              aria-label="Specialist AI teams"
              className="flex w-full items-center gap-2 overflow-x-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {SPECIALIST_TEAMS.map((team) => (
                <TabsPrimitive.Trigger
                  key={team.id}
                  value={team.id}
                  className="inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-2.5 whitespace-nowrap rounded-full border border-border bg-surface-1 px-4 py-2 text-[0.9375rem] font-medium text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground data-[state=active]:border-border-strong data-[state=active]:bg-surface-2 data-[state=active]:text-foreground"
                >
                  <span
                    className="size-2.5 rounded-full"
                    style={{ backgroundColor: team.accentHex }}
                    aria-hidden="true"
                  />
                  {team.name}
                </TabsPrimitive.Trigger>
              ))}
            </TabsPrimitive.List>

            {SPECIALIST_TEAMS.map((team) => (
              <TabsPrimitive.Content
                key={team.id}
                value={team.id}
                className="mt-6 grid gap-5 focus-visible:outline-none lg:grid-cols-[0.95fr_1.05fr]"
              >
                {/* OpenBot Plush Drone Showcase Card */}
                <div
                  className="relative flex flex-col justify-between overflow-hidden rounded-2xl border border-border-strong bg-surface-2 p-6 sm:p-8"
                  style={{
                    backgroundImage: `radial-gradient(circle at 50% 28%, ${team.accentHex}1F 0%, transparent 65%)`,
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 rounded-full border border-border bg-surface-1/90 px-3 py-1 font-mono text-[0.6875rem] uppercase tracking-wider text-foreground">
                      <span
                        className="size-2 rounded-full"
                        style={{ backgroundColor: team.accentHex }}
                        aria-hidden="true"
                      />
                      {team.shapeLabel} UNIT
                    </span>
                    <span className="font-mono text-[0.7rem] text-subtle-foreground">
                      {team.accentHex}
                    </span>
                  </div>

                  <div className="my-8 flex justify-center">
                    <div
                      className="studio-stage relative flex size-44 items-center justify-center overflow-hidden rounded-3xl p-4 sm:size-52"
                      style={{
                        boxShadow: `0 20px 56px -14px ${team.accentHex}55, inset 0 0 0 1px ${team.accentHex}33`,
                      }}
                    >
                      <Image
                        src={team.imageSrc}
                        alt={`${team.name} OpenBot specialist character`}
                        width={220}
                        height={220}
                        className="size-full object-contain"
                      />
                    </div>
                  </div>

                  <div>
                    <h3 className="font-display text-[1.5rem] font-semibold text-foreground">{team.name}</h3>
                    <p className="mt-2 text-[0.98rem] leading-7 text-muted-foreground">{team.summary}</p>
                  </div>
                </div>

                {/* Responsibilities + Deliverables Stack */}
                <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-1">
                  <div className="rounded-2xl border border-border bg-surface-2 p-6">
                    <div className="flex items-center justify-between">
                      <h4 className="font-mono text-[0.75rem] uppercase tracking-[0.12em] text-aurora-sage">
                        Responsibilities
                      </h4>
                      <span className="font-mono text-[0.7rem] text-subtle-foreground">
                        {team.responsibilities.length} CAPABILITIES
                      </span>
                    </div>
                    <ul className="mt-4 grid gap-3 sm:grid-cols-2">
                      {team.responsibilities.map((responsibility) => (
                        <li
                          key={responsibility}
                          className="flex items-start gap-2.5 rounded-xl border border-border bg-surface-1/80 px-3.5 py-3 text-[0.9375rem] text-foreground"
                        >
                          <Check className="mt-0.5 size-4 shrink-0 text-aurora-sage" aria-hidden="true" />
                          <span>{responsibility}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="rounded-2xl border border-border bg-surface-2 p-6">
                    <div className="flex items-center justify-between">
                      <h4 className="font-mono text-[0.75rem] uppercase tracking-[0.12em] text-aurora-sage">
                        Collaboration output
                      </h4>
                      <span className="font-mono text-[0.7rem] text-subtle-foreground">DELIVERABLES</span>
                    </div>
                    <ul className="mt-4 grid gap-3 sm:grid-cols-2">
                      {team.deliverables.map((deliverable) => (
                        <li
                          key={deliverable}
                          className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface-1/80 px-3.5 py-3 text-[0.9375rem] text-muted-foreground"
                        >
                          <span className="text-foreground">{deliverable}</span>
                          <ArrowUpRight className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              </TabsPrimitive.Content>
            ))}
          </TabsPrimitive.Root>

          {/* Morph Showcase Strip */}
          <div className="mt-6 flex flex-col items-center justify-between gap-5 rounded-2xl border border-border bg-surface-1/90 p-5 sm:flex-row sm:px-6">
            <div className="flex items-center gap-4">
              <div className="studio-stage relative size-16 shrink-0 overflow-hidden rounded-2xl sm:size-20">
                <ReducedMotionVideo
                  src="/assets/specialists/morph-showcase.mp4"
                  poster="/assets/specialists/web-development.png"
                  alt="Specialist drone morphing across all five team forms"
                  width={80}
                  height={80}
                  className="size-full object-cover"
                />
              </div>
              <div>
                <p className="font-display text-base font-medium text-foreground">
                  One adaptive architecture — five dedicated teams
                </p>
                <p className="mt-1 text-[0.9375rem] text-muted-foreground">
                  Your Twin shifts smoothly between Web, App, Research, Marketing, and Video specialists as the work evolves.
                </p>
              </div>
            </div>
            <span className="shrink-0 rounded-full border border-border bg-surface-2 px-3 py-1 font-mono text-[0.6875rem] uppercase tracking-wider text-aurora-sage">
              5 PRESETS ACTIVE
            </span>
          </div>
        </Reveal>
      </div>
    </section>
  );
}
