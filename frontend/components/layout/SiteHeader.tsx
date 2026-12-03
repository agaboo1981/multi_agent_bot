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
import { NoaBrandMark } from "@/components/visuals/NoaBrandMark";
import { NAV_LINKS, SITE } from "@/lib/site";

export function SiteHeader() {
  const [open, setOpen] = useState(false);

  return (
    <header className="glass-bar sticky top-0 z-50">
      <div className="mx-auto flex h-16 w-full max-w-[var(--max-width)] items-center justify-between gap-4 px-[var(--gutter)]">
        <NoaBrandMark href="/" />

        <nav aria-label="Primary" className="hidden items-center gap-1 lg:flex">
          {NAV_LINKS.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className="rounded-full px-4 py-2 text-[0.9375rem] text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:text-foreground"
            >
              {link.label}
            </Link>
          ))}
        </nav>

        <div className="hidden items-center gap-2.5 lg:flex">
          <Button asChild variant="ghost" size="sm" className="h-10 px-4 text-[0.9375rem]">
            <Link href={SITE.signInHref}>Sign In</Link>
          </Button>
          <Button asChild size="sm" className="h-10 px-5 text-[0.9375rem]">
            <Link href={SITE.signUpHref}>Get Started</Link>
          </Button>
        </div>

        {/* Mobile */}
        <div className="flex items-center gap-2 lg:hidden">
          <Sheet open={open} onOpenChange={setOpen}>
            <SheetTrigger asChild>
              <Button type="button" variant="ghost" size="icon" aria-label="Open menu">
                <Menu className="size-5" aria-hidden="true" />
              </Button>
            </SheetTrigger>
            <SheetContent side="right" className="w-[min(20rem,88vw)] border-l border-border bg-background p-6">
              <SheetHeader className="p-0 text-left">
                <SheetTitle className="sr-only">{SITE.name} Navigation</SheetTitle>
                <NoaBrandMark href="/" />
                <SheetDescription className="mt-2 text-xs text-subtle-foreground">
                  Personal AI Operating Environment
                </SheetDescription>
              </SheetHeader>
              <nav aria-label="Mobile" className="mt-8 flex flex-col gap-1.5">
                {NAV_LINKS.map((link) => (
                  <SheetClose asChild key={link.href}>
                    <Link
                      href={link.href}
                      className="flex min-h-11 items-center rounded-xl px-3.5 py-2.5 text-base text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
                    >
                      {link.label}
                    </Link>
                  </SheetClose>
                ))}
                <div className="my-3 border-t border-border" />
                <SheetClose asChild>
                  <Link
                    href={SITE.signInHref}
                    className="flex min-h-11 items-center rounded-xl px-3.5 py-2.5 text-base text-foreground transition-colors hover:bg-surface-2"
                  >
                    Sign In
                  </Link>
                </SheetClose>
                <SheetClose asChild>
                  <Button asChild size="lg" className="mt-2 w-full">
                    <Link href={SITE.signUpHref}>Get Started</Link>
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
