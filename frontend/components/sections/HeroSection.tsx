import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Reveal } from "@/components/visuals/Reveal";
import { SectionBackdrop } from "@/components/visuals/SectionBackdrop";
import { SITE } from "@/lib/site";

export function HeroSection() {
  return (
    <section id="hero" className="relative overflow-hidden bg-aurora-bg">
      <SectionBackdrop src="/assets/aurora.jpg" priority overlayClassName="bg-aurora-obsidian/80" />
      <div className="relative z-10 mx-auto flex w-full max-w-[var(--max-width)] flex-col items-center px-[var(--gutter)] py-[var(--section-y)] text-center">
        <Reveal as="h1" className="max-w-4xl text-[clamp(2.75rem,2rem+4vw,5rem)] font-medium leading-[1.02] tracking-[-0.03em] text-aurora-ink">
          Meet Noa.
        </Reveal>
        <Reveal as="p" delay={0.06} className="mt-5 text-[clamp(1.25rem,1rem+1vw,1.75rem)] font-medium tracking-[-0.02em] text-aurora-ink">
          One mind. An entire team.
        </Reveal>
        <Reveal as="p" delay={0.08} className="mt-4 max-w-2xl text-[1.0625rem] leading-8 text-aurora-muted">
          One AI that understands how you think, coordinates specialist teams, and turns your ideas into real work.
        </Reveal>
        <Reveal delay={0.16} className="mt-9 flex flex-col gap-3 sm:flex-row">
          <Button asChild size="lg" className="h-12 px-6 text-base">
            <Link href={SITE.signUpHref}>Sign Up</Link>
          </Button>
          <Button asChild size="lg" variant="outline" className="h-12 px-6 text-base">
            <Link href={SITE.exploreHref}>Contact Sales</Link>
          </Button>
        </Reveal>
      </div>
    </section>
  );
}
