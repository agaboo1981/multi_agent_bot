import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Reveal } from "@/components/visuals/Reveal";
import { SectionBackdrop } from "@/components/visuals/SectionBackdrop";
import { UserTwinConstellation } from "@/components/visuals/UserTwinConstellation";
import { SITE } from "@/lib/site";

export function HeroSection() {
  return (
    <section id="hero" className="relative overflow-hidden bg-aurora-bg">
      <SectionBackdrop src="/assets/aurora.jpg" priority overlayClassName="bg-white/85 dark:bg-aurora-obsidian/80" />
      <div className="relative z-10 mx-auto grid w-full max-w-[var(--max-width)] items-center gap-12 px-[var(--gutter)] py-[var(--section-y)] lg:grid-cols-[1.05fr_0.95fr]">
        <div className="max-w-2xl">
          <Reveal as="h1" className="text-[clamp(2.5rem,1.8rem+3vw,4.25rem)] font-medium leading-[1.02] tracking-[-0.03em] text-aurora-ink">
            One mind. An entire team.
          </Reveal>
          <Reveal as="p" delay={0.08} className="mt-6 max-w-xl text-[1.0625rem] leading-8 text-aurora-muted">
            Meet a new kind of AI operating environment. One personal intelligence that understands how you think,
            coordinates specialised AI teams, and turns your ideas into real work.
          </Reveal>
          <Reveal delay={0.16} className="mt-9 flex flex-col gap-3 sm:flex-row">
            <Button asChild size="lg" className="h-12 px-6 text-base">
              <Link href={SITE.earlyAccessHref}>Get Early Access</Link>
            </Button>
            <Button asChild size="lg" variant="outline" className="h-12 px-6 text-base">
              <Link href={SITE.exploreHref}>Explore the Platform</Link>
            </Button>
          </Reveal>
        </div>

        <Reveal delay={0.12} className="lg:justify-self-end">
          <UserTwinConstellation />
        </Reveal>
      </div>
    </section>
  );
}
