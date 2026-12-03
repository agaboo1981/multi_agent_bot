import { AuroraBackdrop } from "@/components/visuals/AuroraBackdrop";
import { Reveal } from "@/components/visuals/Reveal";
import { EarlyAccessForm } from "@/components/sections/EarlyAccessForm";
import { EARLY_ACCESS, FINAL_CTA } from "@/lib/site";

export function FinalCtaSection() {
  return (
    <section
      id="early-access"
      className="relative overflow-hidden border-t border-border bg-background px-[var(--gutter)] py-[var(--section-y)]"
    >
      <AuroraBackdrop variant="center" />
      <div className="relative z-10 mx-auto grid w-full max-w-[var(--max-width)] gap-12 lg:grid-cols-[1fr_1fr] lg:items-center">
        <div>
          <Reveal>
            <span className="font-mono text-[0.75rem] uppercase tracking-[0.14em] text-aurora-sage">
              05 / Early Access
            </span>
          </Reveal>
          <Reveal
            as="h2"
            delay={0.04}
            className="mt-3 font-display text-[clamp(1.9rem,1.4rem+1.8vw,3rem)] text-foreground"
          >
            {FINAL_CTA.heading}
          </Reveal>
          <Reveal as="p" delay={0.08} className="mt-5 max-w-xl text-[1.0625rem] leading-8 text-muted-foreground">
            {FINAL_CTA.body}
          </Reveal>
        </div>

        <Reveal
          delay={0.1}
          className="rounded-2xl border border-border-strong bg-surface-2 p-6 shadow-[0_24px_80px_-28px_rgba(72,127,72,0.45)] sm:p-8"
        >
          <h3 className="font-display text-[1.25rem] font-semibold text-foreground">{EARLY_ACCESS.heading}</h3>
          <p className="mt-2 text-[0.95rem] leading-6 text-muted-foreground">{EARLY_ACCESS.body}</p>
          <div className="mt-6">
            <EarlyAccessForm />
          </div>
        </Reveal>
      </div>
    </section>
  );
}
