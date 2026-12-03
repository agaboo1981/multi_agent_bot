import { Reveal } from "@/components/visuals/Reveal";
import { SectionBackdrop } from "@/components/visuals/SectionBackdrop";
import { INTERACTION_MODES } from "@/lib/site";

export function NaturalInteractionSection() {
  return (
    <section id="interaction" className="relative overflow-hidden bg-aurora-surface px-[var(--gutter)] py-[var(--section-y)]">
      <SectionBackdrop src="/assets/moss-macro.jpg" />
      <div className="relative z-10 mx-auto w-full max-w-[var(--max-width)]">
        <Reveal as="h2" className="max-w-2xl text-[clamp(1.9rem,1.4rem+1.8vw,3rem)] text-aurora-ink">
          Voice, chat, or hybrid
        </Reveal>
        <Reveal as="p" delay={0.06} className="mt-5 max-w-2xl text-[1.0625rem] leading-8 text-aurora-muted">
          Work with your Twin the way that fits the moment — speak, type, or do both at once.
        </Reveal>

        <div className="mt-12 grid gap-8 lg:grid-cols-3">
          {INTERACTION_MODES.map((mode, index) => (
            <Reveal key={mode.id} delay={index * 0.08} className="border-l-4 border-aurora-forest pl-5">
              <h3 className="text-[1.25rem] font-medium text-aurora-ink">{mode.title}</h3>
              <p className="mt-2 text-[0.98rem] leading-7 text-aurora-muted">{mode.body}</p>
              <p className="mt-3 text-[0.9rem] leading-6 text-aurora-muted/80">{mode.detail}</p>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}
