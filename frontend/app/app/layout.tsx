import type { ReactNode } from "react";
import { AppHeader } from "@/components/app/AppHeader";
import { RequireSession } from "@/components/app/RequireSession";
import { SessionProvider } from "@/components/app/SessionProvider";

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <RequireSession>
        <div className="flex min-h-svh flex-col bg-background text-foreground">
          <AppHeader />
          <main id="main" className="flex-1">
            {children}
          </main>
        </div>
      </RequireSession>
    </SessionProvider>
  );
}
