"use client";

import Link from "next/link";
import { useState } from "react";
import { Menu } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
import { NAV_LINKS, PLACEHOLDER_LINKS, SITE } from "@/lib/site";

function Wordmark() {
  return (
    <Link href="#" className="flex items-center gap-2 font-medium tracking-tight text-aurora-ink" aria-label={`${SITE.name} home`}>
      <span className="relative inline-flex size-7 items-center justify-center rounded-md bg-aurora-forest" aria-hidden>
        <span className="size-2.5 rounded-full bg-white" />
      </span>
      <span className="text-[1.05rem]">{SITE.name}</span>
    </Link>
  );
}

export function SiteHeader() {
  const [open, setOpen] = useState(false);

  return (
    <header className="sticky top-0 z-50 bg-background">
      <div className="mx-auto flex h-16 w-full max-w-[var(--max-width)] items-center justify-between gap-4 px-[var(--gutter)]">
        <Wordmark />

        <nav aria-label="Primary" className="hidden items-center gap-1 lg:flex">
          {NAV_LINKS.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className="rounded-md px-3 py-2 text-[0.95rem] text-aurora-ink/85 transition-colors hover:text-aurora-ink focus-visible:text-aurora-ink"
            >
              {link.label}
            </Link>
          ))}
        </nav>

        <div className="hidden items-center gap-2 lg:flex">
          {/* Sign in is a visual placeholder; no authentication. */}
          <span
            className="px-3 py-2 text-[0.95rem] text-aurora-muted"
            title={PLACEHOLDER_LINKS.signIn.note}
            aria-label={PLACEHOLDER_LINKS.signIn.note}
          >
            {PLACEHOLDER_LINKS.signIn.label}
          </span>
          <ThemeToggle />
          <Button asChild size="lg" className="h-10 px-4">
            <Link href={SITE.earlyAccessHref}>Get Early Access</Link>
          </Button>
        </div>

        {/* Mobile */}
        <div className="flex items-center gap-1 lg:hidden">
          <ThemeToggle />
          <Sheet open={open} onOpenChange={setOpen}>
            <SheetTrigger asChild>
              <Button type="button" variant="ghost" size="icon" aria-label="Open menu" className="rounded-md">
                <Menu className="size-5" aria-hidden />
              </Button>
            </SheetTrigger>
            <SheetContent side="right" className="w-[min(20rem,85vw)] bg-background p-6">
              <SheetHeader className="text-left">
                <SheetTitle className="text-aurora-ink">{SITE.name}</SheetTitle>
                <SheetDescription>Navigation</SheetDescription>
              </SheetHeader>
              <nav aria-label="Mobile" className="mt-6 flex flex-col gap-1">
                {NAV_LINKS.map((link) => (
                  <SheetClose asChild key={link.href}>
                    <Link
                      href={link.href}
                      className="rounded-md px-3 py-3 text-base text-aurora-ink hover:bg-aurora-surface"
                    >
                      {link.label}
                    </Link>
                  </SheetClose>
                ))}
                <div className="my-2" />
                <span className="px-3 py-2 text-sm text-aurora-muted" title={PLACEHOLDER_LINKS.signIn.note}>
                  {PLACEHOLDER_LINKS.signIn.label} (placeholder)
                </span>
                <SheetClose asChild>
                  <Button asChild className="mt-2">
                    <Link href={SITE.earlyAccessHref}>Get Early Access</Link>
                  </Button>
                </SheetClose>
              </nav>
            </SheetContent>
          </Sheet>
        </div>
      </div>
    </header>
  );
}
