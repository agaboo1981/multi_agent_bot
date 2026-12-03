import Link from "next/link";
import type { ReactNode } from "react";
import { SITE } from "@/lib/site";

type AuthShellProps = {
  /** First half of the split sentence, flush left. Max ~14 characters. */
  left: string;
  /** Second half, flush right. Max ~14 characters. */
  right: string;
  /** Supporting sentence, bottom-left, one or two lines. */
  supporting: string;
  /** The working fragment: the real form, centred between the halves. */
  children: ReactNode;
  /** Top-right: the plain link. */
  textLink: { label: string; href: string };
  /** Top-right: the single solid action. */
  action: { label: string; href: string };
  /** Photographs passing through the reel above and below the frame. */
  reelTop: { src: string; alt: string };
  reelBottom: { src: string; alt: string };
  credit: string;
};

/**
 * Hero blueprint "Sentence split by a frame" (direction: product-performs,
 * seed 1307047684). The sentence is broken in two and pushed to the edges;
 * the working fragment of the product sits dead centre at interface size.
 */
export function AuthShell({
  left,
  right,
  supporting,
  children,
  textLink,
  action,
  reelTop,
  reelBottom,
  credit,
}: AuthShellProps) {
  return (
    <div className="flex min-h-svh flex-col bg-background text-foreground">
      {/* Wordmark, plain links, one action , no bar chrome. */}
      <header className="flex items-center justify-between px-8 pt-6 text-[0.9375rem]">
        <Link
          href="/"
          className="inline-flex items-center gap-2 font-medium tracking-tight"
          aria-label={`${SITE.name} home`}
        >
          <span className="relative inline-flex size-7 items-center justify-center rounded-md bg-aurora-forest" aria-hidden>
            <span className="size-2.5 rounded-full bg-white" />
          </span>
          {SITE.name}
        </Link>
        <nav className="flex items-center gap-5" aria-label="Account">
          <Link href={textLink.href} className="text-aurora-muted transition-colors hover:text-aurora-ink">
            {textLink.label}
          </Link>
          <Link
            href={action.href}
            className="inline-flex h-9 items-center justify-center rounded-[var(--button-radius)] bg-primary px-4 font-medium text-primary-foreground transition-transform hover:opacity-90 active:translate-y-px"
          >
            {action.label}
          </Link>
        </nav>
      </header>

      {/* The stage: sentence halves, the frame between them, the reel strip. */}
      <div className="grid flex-1 items-center gap-y-8 px-8 py-10 md:grid-cols-[1fr_35vw_1fr] md:gap-x-6 md:px-8">
        {/* Left half , flush to the left margin, on the vertical centre line. */}
        <p className="order-1 text-left text-[clamp(2.5rem,3.6vw,3.75rem)] font-medium leading-[1.02] tracking-[-0.03em] md:order-none">
          {left}
        </p>

        {/* Centre column: the reel , a frame above, the fragment, a frame below. */}
        <div className="order-3 flex flex-col items-stretch gap-6 md:order-none">
          <div className="hidden h-[60px] overflow-hidden md:block" aria-hidden>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={reelTop.src}
              alt=""
              width={1600}
              height={1000}
              className="h-full w-full object-cover object-bottom opacity-80 brightness-[0.85] contrast-[1.05]"
            />
          </div>

          <div
            data-ui
            className="rounded-[4px] bg-aurora-surface p-6 shadow-none md:p-7"
          >
            {children}
          </div>

          <div className="hidden h-[60px] overflow-hidden md:block" aria-hidden>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={reelBottom.src}
              alt=""
              width={1600}
              height={1000}
              className="h-full w-full object-cover object-top opacity-80 brightness-[0.85] contrast-[1.05]"
            />
          </div>

          {/* Phone: the halves stack, the frame sits between them full width. */}
          <p className="text-right text-[9vw] font-medium leading-[1.02] tracking-[-0.03em] md:hidden">
            {right}
          </p>
        </div>

        {/* Right half , flush right. Hidden on phone, where it stacks under the frame. */}
        <p className="order-2 hidden text-right text-[clamp(2.5rem,3.6vw,3.75rem)] font-medium leading-[1.02] tracking-[-0.03em] md:order-none md:block">
          {right}
        </p>

        {/* Supporting sentence, bottom-left on columns 1–4. */}
        <p className="order-4 max-w-[44ch] self-start text-[1.125rem] leading-7 text-aurora-muted md:order-none md:self-end md:pb-2">
          {supporting}
        </p>
      </div>

      <footer className="px-8 pb-5 text-[0.8125rem] text-aurora-muted">{credit}</footer>
    </div>
  );
}
