"use client";

import { Tabs as TabsPrimitive } from "radix-ui";
import { Reveal } from "@/components/visuals/Reveal";
import { SPECIALIST_TEAMS, PRODUCT_NAME } from "@/lib/site";

export function SpecialistTeamsSection() {
  return (
    <section id="features" className="bg-aurora-bg px-[var(--gutter)] py-[var(--section-y)]">
      <div className="mx-auto w-full max-w-[var(--max-width)]">
        <Reveal as="h2" className="max-w-2xl text-[clamp(1.9rem,1.4rem+1.8vw,3rem)] text-aurora-ink">
          Specialist AI teams, working as one
        </Reveal>
        <Reveal as="p" delay={0.06} className="mt-5 max-w-2xl text-[1.0625rem] leading-8 text-aurora-muted">
          Your Twin coordinates organised professional teams — not disconnected chatbot personalities. Each team has
          specialised responsibilities and collaborates with the others under {PRODUCT_NAME} to complete real work.
        </Reveal>

        <Reveal delay={0.1} className="mt-10">
          <TabsPrimitive.Root defaultValue={SPECIALIST_TEAMS[0].id}>
            <TabsPrimitive.List
              aria-label="Specialist AI teams"
              className="flex w-max min-w-full items-center gap-2 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {SPECIALIST_TEAMS.map((team) => (
                <TabsPrimitive.Trigger
                  key={team.id}
                  value={team.id}
                  className="shrink-0 whitespace-nowrap rounded-lg border border-aurora-ink/10 px-4 py-2 text-[0.95rem] font-medium text-aurora-muted transition-colors hover:border-aurora-ink/20 hover:text-aurora-ink data-[state=active]:border-aurora-forest/50 data-[state=active]:bg-aurora-surface-2 data-[state=active]:text-aurora-ink"
                >
                  {team.name}
                </TabsPrimitive.Trigger>
              ))}
            </TabsPrimitive.List>

            {SPECIALIST_TEAMS.map((team) => (
              <TabsPrimitive.Content
                key={team.id}
                value={team.id}
                className="mt-8 grid gap-4 focus-visible:outline-none md:grid-cols-3"
              >
                <div className="rounded-xl border border-aurora-ink/10 bg-aurora-surface/30 p-5">
                  <h3 className="text-[1.25rem] font-medium text-aurora-ink">{team.name}</h3>
                  <p className="mt-2 text-[0.98rem] leading-7 text-aurora-muted">{team.summary}</p>
                </div>
                <div className="rounded-xl border border-aurora-ink/10 bg-aurora-surface/30 p-5">
                  <h4 className="text-[0.95rem] font-medium text-aurora-ink">Responsibilities</h4>
                  <ul className="mt-3 space-y-1.5 text-[0.95rem] leading-6 text-aurora-muted">
                    {team.responsibilities.map((responsibility) => (
                      <li key={responsibility}>{responsibility}</li>
                    ))}
                  </ul>
                </div>
                <div className="rounded-xl border border-aurora-ink/10 bg-aurora-surface/30 p-5">
                  <h4 className="text-[0.95rem] font-medium text-aurora-ink">Collaboration output</h4>
                  <ul className="mt-3 space-y-1.5 text-[0.95rem] leading-6 text-aurora-muted">
                    {team.deliverables.map((deliverable) => (
                      <li key={deliverable}>{deliverable}</li>
                    ))}
                  </ul>
                </div>
              </TabsPrimitive.Content>
            ))}
          </TabsPrimitive.Root>
        </Reveal>
      </div>
    </section>
  );
}
