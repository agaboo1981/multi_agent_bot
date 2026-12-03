"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useSession } from "@/components/app/SessionProvider";
import { SITE } from "@/lib/site";

const LINKS = [
  { label: "Home", href: "/app" },
  { label: "Onboarding", href: "/app/onboarding" },
  { label: "Your Twin", href: "/app/twin" },
] as const;

export function AppHeader() {
  const { session, signOut } = useSession();
  const pathname = usePathname();

  return (
    <header className="sticky top-0 z-40 bg-background">
      <div className="mx-auto flex h-16 w-full max-w-[var(--max-width)] items-center justify-between gap-4 px-[var(--gutter)]">
        <Link
          href="/app"
          className="inline-flex items-center gap-2 font-medium tracking-tight"
          aria-label={`${SITE.name} home`}
        >
          <span className="relative inline-flex size-7 items-center justify-center rounded-md bg-aurora-forest" aria-hidden>
            <span className="size-2.5 rounded-full bg-white" />
          </span>
          {SITE.name}
        </Link>

        <nav aria-label="Primary" className="flex items-center gap-1">
          {LINKS.map((link) => {
            const active =
              link.href === "/app" ? pathname === "/app" : pathname.startsWith(link.href);
            return (
              <Link
                key={link.href}
                href={link.href}
                aria-current={active ? "page" : undefined}
                className={`rounded-md px-3 py-2 text-[0.9375rem] transition-colors ${
                  active
                    ? "text-aurora-ink"
                    : "text-aurora-muted hover:text-aurora-ink focus-visible:text-aurora-ink"
                }`}
              >
                {link.label}
              </Link>
            );
          })}
        </nav>

        <div className="flex items-center gap-4">
          <span className="hidden text-[0.875rem] text-aurora-muted sm:inline">
            {session?.displayName}
          </span>
          <button
            type="button"
            onClick={signOut}
            className="rounded-md px-2 py-2 text-[0.9375rem] text-aurora-muted transition-colors hover:text-aurora-ink"
          >
            Sign out
          </button>
        </div>
      </div>
    </header>
  );
}
