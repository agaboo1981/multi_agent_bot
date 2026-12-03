import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AuroraBackdrop } from "@/components/visuals/AuroraBackdrop";
import { ReducedMotionVideo } from "@/components/visuals/ReducedMotionVideo";
import { Reveal } from "@/components/visuals/Reveal";
import { HeroCommandPreview } from "@/components/sections/HeroCommandPreview";
import { SITE } from "@/lib/site";

export function HeroSection() {
  return (
    <section id="hero" className="relative overflow-hidden bg-background">
      <AuroraBackdrop variant="top" showGrid />

      <div className="relative z-10 mx-auto flex w-full max-w-[var(--max-width)] flex-col items-center px-[var(--gutter)] pb-[var(--section-y)] pt-14 text-center sm:pt-20">
        {/* Floating Noa 3D Mascot Medallion */}
        <Reveal>
          <div className="relative mx-auto flex size-24 items-center justify-center rounded-full border border-border-strong bg-surface-2 p-1.5 shadow-[0_0_56px_-12px_rgba(155,199,159,0.5)] sm:size-28">
            <div className="studio-stage relative size-full overflow-hidden rounded-full">
              <ReducedMotionVideo
                src="/assets/brand/noa-wave-blink.mp4"
                poster="/assets/brand/noa-hero.png"
                alt="Noa 3D personal AI assistant mascot"
                width={112}
                height={112}
                priority
                className="size-full scale-[1.06] object-cover"
              />
            </div>
          </div>
        </Reveal>

        <Reveal delay={0.04} className="mt-6">
          <span className="inline-flex items-center gap-2 rounded-full border border-border bg-surface-2/90 px-3.5 py-1 font-mono text-[0.75rem] uppercase tracking-[0.12em] text-aurora-sage">
            <span className="size-1.5 rounded-full bg-aurora-sage" aria-hidden="true" />
            Personal AI Operating Environment
          </span>
        </Reveal>

        <Reveal
          as="h1"
          delay={0.08}
          className="mt-5 max-w-4xl font-display text-[clamp(2.75rem,2rem+4vw,4.75rem)] font-semibold leading-[1.02] tracking-[-0.03em] text-foreground"
        >
          Meet Noa.
        </Reveal>

        <Reveal
          as="p"
          delay={0.12}
          className="mt-4 text-[clamp(1.2rem,1rem+0.9vw,1.65rem)] font-medium tracking-[-0.02em] text-foreground/95"
        >
          One mind. An entire team.
        </Reveal>

        <Reveal
          as="p"
          delay={0.15}
          className="mt-3 max-w-2xl text-[1.0625rem] leading-relaxed text-muted-foreground"
        >
          One AI that understands how you think, coordinates specialist teams, and turns your ideas into real work.
        </Reveal>

        <Reveal delay={0.18} className="w-full">
          <HeroCommandPreview />
        </Reveal>

        <Reveal delay={0.22} className="mt-8 flex w-full flex-col justify-center gap-3 sm:w-auto sm:flex-row">
          <Button asChild size="lg" className="px-7 text-base">
            <Link href={SITE.signUpHref}>
              Get Started
              <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </Button>
          <Button asChild size="lg" variant="outline" className="px-7 text-base">
            <Link href={SITE.exploreHref}>See How It Works</Link>
          </Button>
        </Reveal>
      </div>
    </section>
  );
}
