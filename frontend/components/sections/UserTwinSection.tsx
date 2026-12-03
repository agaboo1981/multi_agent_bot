import Image from "next/image";
import { CheckCircle2 } from "lucide-react";
import { Reveal } from "@/components/visuals/Reveal";
import { USER_TWIN_STORY } from "@/lib/site";

const TWIN_PREVIEW_FACTS = [
  {
    domain: "WORKING STYLE",
    value: "Direct, structured updates with concrete next steps",
    status: "confirmed",
  },
  {
    domain: "ACTIVE GOALS",
    value: "Ship Q4 multi-agent workspace and launch landing flow",
    status: "confirmed",
  },
  {
    domain: "PREFERENCES",
    value: "Dark obsidian surfaces, TypeScript, concise weekly briefs",
    status: "confirmed",
  },
] as const;

export function UserTwinSection() {
  return (
    <section
      id="product"
      className="relative overflow-hidden border-t border-border bg-surface-1/60 px-[var(--gutter)] py-[var(--section-y)]"
    >
      <div className="mx-auto grid w-full max-w-[var(--max-width)] gap-12 lg:grid-cols-[1.1fr_0.9fr] lg:items-center">
        <div>
          <Reveal>
            <span className="font-mono text-[0.75rem] uppercase tracking-[0.14em] text-aurora-sage">
              01 / Persistent Context
            </span>
          </Reveal>
          <Reveal
            as="h2"
            delay={0.04}
            className="mt-3 font-display text-[clamp(1.9rem,1.4rem+1.8vw,3rem)] text-foreground"
          >
            Meet your User Twin
          </Reveal>

          <div className="mt-7 max-w-[58ch]">
            <Reveal
              as="p"
              delay={0.08}
              className="font-display text-[clamp(1.25rem,1.05rem+0.9vw,1.65rem)] font-medium leading-[1.3] tracking-[-0.02em] text-foreground"
            >
              {USER_TWIN_STORY.lead}
            </Reveal>

            <div className="mt-5 space-y-5 text-[1.0625rem] leading-8 text-muted-foreground">
              {USER_TWIN_STORY.paragraphs.map((paragraph, index) => (
                <Reveal as="p" key={paragraph} delay={0.1 + index * 0.05}>
                  {paragraph}
                </Reveal>
              ))}
            </div>

            <Reveal
              as="p"
              delay={0.2}
              className="mt-8 border-l-2 border-aurora-forest pl-5 text-[1.0625rem] font-medium leading-8 text-foreground"
            >
              {USER_TWIN_STORY.closing}
            </Reveal>
          </div>
        </div>

        {/* Live Twin Memory Card Mockup */}
        <Reveal delay={0.12}>
          <div className="rounded-2xl border border-border-strong bg-surface-2 p-6 shadow-[0_24px_64px_-28px_rgba(15,39,26,0.9)]">
            <div className="flex items-center justify-between gap-3 border-b border-border pb-4">
              <div className="flex items-center gap-3">
                <span className="inline-flex size-9 items-center justify-center rounded-xl border border-border bg-surface-brand">
                  <Image src="/assets/noa-logo.png" alt="" width={24} height={24} className="size-6 object-contain" />
                </span>
                <div>
                  <p className="font-display text-sm font-semibold text-foreground">User Twin Memory</p>
                  <p className="font-mono text-[0.7rem] uppercase tracking-wider text-subtle-foreground">
                    Live Dossier · Workspace Sync
                  </p>
                </div>
              </div>
              <span className="rounded-full border border-aurora-forest/40 bg-surface-brand px-2.5 py-1 font-mono text-[0.6875rem] text-aurora-sage">
                8 DOMAINS
              </span>
            </div>

            <ul className="mt-5 space-y-3.5">
              {TWIN_PREVIEW_FACTS.map((item) => (
                <li
                  key={item.domain}
                  className="rounded-xl border border-border bg-surface-1/90 p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[0.7rem] tracking-wider text-aurora-sage">
                      {item.domain}
                    </span>
                    <span className="inline-flex items-center gap-1 font-mono text-[0.6875rem] text-subtle-foreground">
                      <CheckCircle2 className="size-3.5 text-aurora-sage" aria-hidden="true" />
                      {item.status}
                    </span>
                  </div>
                  <p className="mt-1.5 text-[0.9375rem] leading-snug text-foreground">
                    {item.value}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        </Reveal>
      </div>
    </section>
  );
}
