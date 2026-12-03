"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import {
  BrainCircuit,
  Database,
  LayoutGrid,
  LogOut,
  Menu,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Sparkles,
} from "lucide-react";
import { useSession } from "@/components/app/SessionProvider";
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
import { SITE } from "@/lib/site";

const NAV_ITEMS = [
  { label: "Command Hub", href: "/app", icon: LayoutGrid, exact: true },
  { label: "Onboarding", href: "/app/onboarding", icon: Sparkles, exact: false },
  { label: "Your Twin", href: "/app/twin", icon: BrainCircuit, exact: true },
  { label: "Talk to your Twin", href: "/app/twin/chat", icon: MessageSquare, exact: false },
  { label: "Memory", href: "/app/twin/memory", icon: Database, exact: false },
] as const;

export function AppSidebar() {
  const { session, signOut } = useSession();
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);

  return (
    <>
      {/* Mobile Top Glass Header */}
      <header className="glass-bar sticky top-0 z-40 lg:hidden">
        <div className="flex h-16 items-center justify-between gap-3 px-[var(--gutter)]">
          <NoaBrandMark href="/app" />

          <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
            <SheetTrigger asChild>
              <Button type="button" variant="ghost" size="icon" aria-label="Open workspace navigation">
                <Menu className="size-5" aria-hidden="true" />
              </Button>
            </SheetTrigger>
            <SheetContent side="left" className="w-[min(19rem,88vw)] border-r border-border bg-surface-1 p-5">
              <SheetHeader className="p-0 text-left">
                <SheetTitle className="sr-only">{SITE.name} Workspace</SheetTitle>
                <NoaBrandMark href="/app" />
                <SheetDescription className="mt-2 font-mono text-[0.7rem] uppercase tracking-wider text-subtle-foreground">
                  {session?.workspace.name ?? "Personal Workspace"}
                </SheetDescription>
              </SheetHeader>

              <nav aria-label="Workspace" className="mt-8 flex flex-1 flex-col gap-1.5">
                {NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const active = item.exact ? pathname === item.href : pathname.startsWith(item.href);
                  return (
                    <SheetClose asChild key={item.href}>
                      <Link
                        href={item.href}
                        aria-current={active ? "page" : undefined}
                        className={`flex min-h-11 items-center gap-3 rounded-xl px-3.5 py-2.5 text-[0.95rem] font-medium transition-colors ${
                          active
                            ? "border border-border-strong bg-surface-2 text-foreground"
                            : "text-muted-foreground hover:bg-surface-2/60 hover:text-foreground"
                        }`}
                      >
                        <Icon
                          className={`size-4.5 shrink-0 ${active ? "text-aurora-sage" : "text-muted-foreground"}`}
                          aria-hidden="true"
                        />
                        <span>{item.label}</span>
                      </Link>
                    </SheetClose>
                  );
                })}
              </nav>

              <div className="mt-auto border-t border-border pt-4">
                <p className="truncate text-sm font-medium text-foreground">{session?.user.displayName}</p>
                <p className="truncate text-xs text-subtle-foreground">{session?.user.email}</p>
                <button
                  type="button"
                  onClick={() => void signOut()}
                  className="mt-3 flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-xl border border-border bg-surface-2 px-3.5 text-sm font-medium text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground"
                >
                  <LogOut className="size-4" aria-hidden="true" />
                  <span>Sign out</span>
                </button>
              </div>
            </SheetContent>
          </Sheet>
        </div>
      </header>

      {/* Desktop Collapsible Grok-Style Obsidian Sidebar */}
      <aside
        aria-label="Workspace sidebar"
        className={`hidden shrink-0 flex-col border-r border-border bg-surface-1 transition-[width] duration-200 lg:sticky lg:top-0 lg:flex lg:h-svh ${
          collapsed ? "w-[78px]" : "w-64"
        }`}
      >
        <div className="flex h-16 items-center justify-between gap-2 border-b border-border px-4">
          <NoaBrandMark href="/app" compact={collapsed} showBadge={!collapsed} />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={() => setCollapsed((prev) => !prev)}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed}
          >
            {collapsed ? (
              <PanelLeftOpen className="size-4" aria-hidden="true" />
            ) : (
              <PanelLeftClose className="size-4" aria-hidden="true" />
            )}
          </Button>
        </div>

        <nav aria-label="Primary" className="flex flex-1 flex-col gap-1.5 p-3">
          {!collapsed && (
            <p className="px-3 pb-1 pt-2 font-mono text-[0.6875rem] uppercase tracking-widest text-subtle-foreground">
              Workspace
            </p>
          )}
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = item.exact ? pathname === item.href : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                title={collapsed ? item.label : undefined}
                aria-current={active ? "page" : undefined}
                className={`flex min-h-11 items-center gap-3 rounded-xl px-3 py-2.5 text-[0.9375rem] font-medium transition-colors ${
                  collapsed ? "justify-center" : ""
                } ${
                  active
                    ? "border border-border-strong bg-surface-2 text-foreground shadow-[inset_0_1px_0_rgba(155,199,159,0.08)]"
                    : "border border-transparent text-muted-foreground hover:bg-surface-2/60 hover:text-foreground"
                }`}
              >
                <Icon
                  className={`size-4.5 shrink-0 ${active ? "text-aurora-sage" : "text-muted-foreground"}`}
                  aria-hidden="true"
                />
                {!collapsed && <span className="truncate">{item.label}</span>}
              </Link>
            );
          })}
        </nav>

        <div className="border-t border-border p-3">
          {!collapsed && (
            <div className="mb-2.5 rounded-xl border border-border bg-surface-2/80 px-3 py-2.5">
              <p className="truncate font-mono text-[0.6875rem] uppercase tracking-wider text-aurora-sage">
                {session?.workspace.name ?? "Workspace"}
              </p>
              <p className="mt-0.5 truncate text-sm font-medium text-foreground">
                {session?.user.displayName}
              </p>
            </div>
          )}
          <button
            type="button"
            onClick={() => void signOut()}
            title={collapsed ? "Sign out" : undefined}
            className={`flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-xl px-3 text-[0.9375rem] text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground ${
              collapsed ? "justify-center" : ""
            }`}
          >
            <LogOut className="size-4 shrink-0" aria-hidden="true" />
            {!collapsed && <span>Sign out</span>}
          </button>
        </div>
      </aside>
    </>
  );
}
