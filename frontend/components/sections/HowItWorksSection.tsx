import { Reveal } from "@/components/visuals/Reveal";
import { SectionBackdrop } from "@/components/visuals/SectionBackdrop";
import { WORK_STAGES } from "@/lib/site";

export function HowItWorksSection() {
  return (
    <section id="how-it-works" className="relative overflow-hidden bg-aurora-deep px-[var(--gutter)] py-[var(--section-y)] text-white">
      <SectionBackdrop src="/assets/misty-forest.jpg" overlayClassName="bg-aurora-obsidian/85" />
      <div className="relative z-10 mx-auto w-full max-w-[var(--max-width)]">
        <Reveal as="h2" className="max-w-2xl text-[clamp(1.9rem,1.4rem+1.8vw,3rem)] text-white">
          From idea to finished work
        </Reveal>

        <ol className="mt-12 grid gap-8 md:grid-cols-3">
          {WORK_STAGES.map((stage, index) => (
            <Reveal as="li" key={stage.title} delay={index * 0.08} className="rounded-xl bg-aurora-surface/40 p-6">
              <h3 className="text-[1.25rem] font-medium text-white">{stage.title}</h3>
              <p className="mt-3 text-[0.98rem] leading-7 text-white/85">{stage.body}</p>
            </Reveal>
          ))}
        </ol>
      </div>
    </section>
  );
}
