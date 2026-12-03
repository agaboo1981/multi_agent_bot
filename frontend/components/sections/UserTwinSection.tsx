import { Reveal } from "@/components/visuals/Reveal";
import { SectionBackdrop } from "@/components/visuals/SectionBackdrop";
import { USER_TWIN_STORY } from "@/lib/site";

export function UserTwinSection() {
  return (
    <section id="product" className="relative overflow-hidden bg-aurora-surface px-[var(--gutter)] py-[var(--section-y)]">
      <SectionBackdrop src="/assets/misty-forest-on-a-green-slope.jpg" />
      <div className="relative z-10 mx-auto w-full max-w-4xl">
        <Reveal as="h2" className="text-[clamp(1.9rem,1.4rem+1.8vw,3rem)] text-aurora-ink">
          Meet your User Twin
        </Reveal>

        <div className="mt-8 max-w-3xl">
          <Reveal
            as="p"
            className="text-[clamp(1.35rem,1.1rem+1vw,1.9rem)] font-medium leading-[1.3] tracking-[-0.02em] text-aurora-ink"
          >
            {USER_TWIN_STORY.lead}
          </Reveal>

          <div className="mt-6 space-y-5 text-[1.0625rem] leading-8 text-aurora-muted">
            {USER_TWIN_STORY.paragraphs.map((paragraph, index) => (
              <Reveal as="p" key={paragraph} delay={0.06 + index * 0.05}>
                {paragraph}
              </Reveal>
            ))}
          </div>

          <Reveal
            as="p"
            delay={0.2}
            className="mt-9 border-l-2 border-aurora-forest pl-5 text-[1.0625rem] font-medium leading-8 text-aurora-ink"
          >
            {USER_TWIN_STORY.closing}
          </Reveal>
        </div>
      </div>
    </section>
  );
}
