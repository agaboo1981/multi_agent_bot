"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { useSession } from "@/components/app/SessionProvider";

export function RequireSession({ children }: { children: React.ReactNode }) {
  const { session, loading, error, refresh, signOut } = useSession();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (loading || session || error) return;
    const search = typeof window !== "undefined" ? window.location.search : "";
    const target = `${pathname || "/app"}${search}`;
    router.replace(`/sign-in?redirect_url=${encodeURIComponent(target)}`);
  }, [loading, session, error, pathname, router]);

  if (loading) {
    return (
      <div className="flex min-h-svh items-center justify-center bg-background text-[0.9375rem] text-muted-foreground">
        Checking your session…
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex min-h-svh items-center justify-center bg-background px-[var(--gutter)]">
        <div className="w-full max-w-md rounded-2xl border border-border-strong bg-surface-2 p-6 text-center">
          <p className="font-mono text-xs uppercase tracking-wider text-destructive">
            {error.code}
          </p>
          <p className="mt-2 text-base font-medium text-foreground">
            Unable to connect to your workspace
          </p>
          <p className="mt-2 text-sm text-muted-foreground">{error.message}</p>
          <div className="mt-5 flex flex-wrap justify-center gap-3">
            <Button onClick={() => void refresh()}>Retry</Button>
            <Button variant="outline" onClick={() => void signOut()}>
              Sign out
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="flex min-h-svh items-center justify-center bg-background text-[0.9375rem] text-muted-foreground">
        Redirecting to sign in…
      </div>
    );
  }

  return <>{children}</>;
}
