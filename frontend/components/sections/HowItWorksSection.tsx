import { MessageSquare, Sparkles, Users } from "lucide-react";
import { Reveal } from "@/components/visuals/Reveal";
import { WORK_STAGES } from "@/lib/site";

const STAGE_ICONS = [MessageSquare, Users, Sparkles] as const;

export function HowItWorksSection() {
  return (
    <section
      id="how-it-works"
      className="relative overflow-hidden border-t border-border bg-surface-1/50 px-[var(--gutter)] py-[var(--section-y)]"
    >
      <div className="relative z-10 mx-auto w-full max-w-[var(--max-width)]">
        <Reveal>
          <span className="font-mono text-[0.75rem] uppercase tracking-[0.14em] text-aurora-sage">
            03 / Workflow
          </span>
        </Reveal>
        <Reveal
          as="h2"
          delay={0.04}
          className="mt-3 max-w-2xl font-display text-[clamp(1.9rem,1.4rem+1.8vw,3rem)] text-foreground"
        >
          From idea to finished work
        </Reveal>

        <ol className="relative mt-12 grid gap-6 md:grid-cols-3">
          {WORK_STAGES.map((stage, index) => {
            const Icon = STAGE_ICONS[index] ?? Sparkles;
            return (
              <Reveal
                as="li"
                key={stage.title}
                delay={index * 0.08}
                className="group relative rounded-2xl border border-border bg-surface-2 p-6 transition-colors hover:border-border-strong sm:p-7"
              >
                <div className="flex items-center justify-between">
                  <span className="inline-flex size-11 items-center justify-center rounded-xl border border-border bg-surface-brand text-aurora-sage">
                    <Icon className="size-5" aria-hidden="true" />
                  </span>
                  <span className="font-mono text-sm text-subtle-foreground">{stage.step}</span>
                </div>
                <h3 className="mt-6 font-display text-[1.25rem] font-semibold text-foreground">{stage.title}</h3>
                <p className="mt-2.5 text-[0.98rem] leading-7 text-muted-foreground">{stage.body}</p>
              </Reveal>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
