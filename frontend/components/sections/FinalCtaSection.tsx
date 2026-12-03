import { Reveal } from "@/components/visuals/Reveal";
import { SectionBackdrop } from "@/components/visuals/SectionBackdrop";
import { EarlyAccessForm } from "@/components/sections/EarlyAccessForm";
import { EARLY_ACCESS, FINAL_CTA } from "@/lib/site";

export function FinalCtaSection() {
  return (
    <section id="early-access" className="relative overflow-hidden bg-aurora-bg px-[var(--gutter)] py-[var(--section-y)]">
      <SectionBackdrop src="/assets/aurora.jpg" overlayClassName="bg-white/88 dark:bg-aurora-obsidian/85" />
      <div className="relative z-10 mx-auto grid w-full max-w-[var(--max-width)] gap-12 lg:grid-cols-[1fr_1fr] lg:items-center">
        <div>
          <Reveal as="h2" className="text-[clamp(1.9rem,1.4rem+1.8vw,3rem)] text-aurora-ink">
            {FINAL_CTA.heading}
          </Reveal>
          <Reveal as="p" delay={0.06} className="mt-5 max-w-xl text-[1.0625rem] leading-8 text-aurora-muted">
            {FINAL_CTA.body}
          </Reveal>
        </div>

        <Reveal delay={0.1} className="rounded-xl bg-aurora-surface p-6 sm:p-8">
          <h3 className="text-[1.25rem] font-medium text-aurora-ink">{EARLY_ACCESS.heading}</h3>
          <p className="mt-2 text-[0.95rem] leading-6 text-aurora-muted">{EARLY_ACCESS.body}</p>
          <div className="mt-6">
            <EarlyAccessForm />
          </div>
        </Reveal>
      </div>
    </section>
  );
}
