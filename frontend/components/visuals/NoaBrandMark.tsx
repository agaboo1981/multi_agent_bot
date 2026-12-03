import Image from "next/image";
import Link from "next/link";
import { cn } from "cn";
import { SITE } from "@/lib/site";

type NoaBrandMarkProps = {
  href?: string;
  compact?: boolean;
  showBadge?: boolean;
  className?: string;
};

export function NoaBrandMark({
  href = "/",
  compact = false,
  showBadge = true,
  className,
}: NoaBrandMarkProps) {
  const inner = (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <span className="relative inline-flex size-9 shrink-0 items-center justify-center rounded-xl border border-border-strong bg-surface-brand shadow-[0_0_18px_-6px_rgba(155,199,159,0.5)]">
        <Image
          src="/assets/noa-logo.png"
          alt=""
          width={28}
          height={28}
          priority
          className="size-7 object-contain"
        />
      </span>
      {!compact && (
        <span className="inline-flex items-center gap-2">
          <span className="font-display text-lg font-semibold tracking-tight text-foreground">
            {SITE.name}
          </span>
          {showBadge && (
            <span className="rounded-full border border-border bg-surface-2 px-2 py-0.5 font-mono text-[0.6875rem] uppercase tracking-wider text-aurora-sage">
              OS
            </span>
          )}
        </span>
      )}
    </span>
  );

  if (!href) return inner;

  return (
    <Link
      href={href}
      aria-label={`${SITE.name} home`}
      className="inline-flex items-center rounded-xl transition-opacity hover:opacity-90"
    >
      {inner}
    </Link>
  );
}
