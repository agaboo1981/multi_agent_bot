import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { AuroraBackdrop } from "@/components/visuals/AuroraBackdrop";
import { NoaBrandMark } from "@/components/visuals/NoaBrandMark";

type AuthShellProps = {
  /** Primary headline inside/above the centered auth card. */
  headline: string;
  /** Supporting sentence. */
  supporting: string;
  /** The working form. */
  children: ReactNode;
  /** Top-right: plain link. */
  textLink: { label: string; href: string };
  /** Top-right: primary switch action. */
  action: { label: string; href: string };
};

export function AuthShell({
  headline,
  supporting,
  children,
  textLink,
  action,
}: AuthShellProps) {
  return (
    <div className="relative flex min-h-svh flex-col overflow-hidden bg-background text-foreground">
      <AuroraBackdrop variant="top" showGrid />

      <header className="glass-bar relative z-20">
        <div className="mx-auto flex h-16 w-full max-w-[var(--max-width)] items-center justify-between gap-4 px-[var(--gutter)]">
          <NoaBrandMark href="/" />
          <nav className="flex items-center gap-2 sm:gap-3" aria-label="Account">
            <Link
              href={textLink.href}
              className="inline-flex min-h-10 items-center rounded-full px-3 text-[0.9375rem] text-muted-foreground transition-colors hover:text-foreground"
            >
              {textLink.label}
            </Link>
            <Button asChild size="sm" className="h-10 px-4 text-[0.9375rem]">
              <Link href={action.href}>{action.label}</Link>
            </Button>
          </nav>
        </div>
      </header>

      <main
        id="main"
        className="relative z-10 flex flex-1 flex-col items-center justify-center px-[var(--gutter)] py-12 sm:py-16"
      >
        <div className="w-full max-w-[27rem]">
          <div className="mb-6 flex flex-col items-center text-center">
            <div className="studio-stage relative flex size-16 items-center justify-center overflow-hidden rounded-full p-1.5 shadow-[0_0_40px_-10px_rgba(155,199,159,0.55)]">
              <Image
                src="/assets/brand/noa-hero.png"
                alt="Noa AI mascot"
                width={64}
                height={64}
                priority
                className="size-full scale-110 object-contain"
              />
            </div>
            <p className="mt-4 font-display text-[1.75rem] font-semibold tracking-tight text-foreground">
              {headline}
            </p>
            <p className="mt-2 max-w-[36ch] text-[0.95rem] leading-6 text-muted-foreground">
              {supporting}
            </p>
          </div>

          <div
            data-ui
            className="rounded-2xl border border-border-strong bg-surface-2/95 p-6 shadow-[0_24px_80px_-28px_rgba(72,127,72,0.35)] backdrop-blur-md sm:p-8"
          >
            {children}
          </div>
        </div>
      </main>
    </div>
  );
}
