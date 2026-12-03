import type { ReactNode } from "react";
import { AppSidebar } from "@/components/app/AppSidebar";
import { RequireSession } from "@/components/app/RequireSession";
import { SessionProvider } from "@/components/app/SessionProvider";

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <RequireSession>
        <div className="flex min-h-svh flex-col bg-background text-foreground lg:flex-row">
          <AppSidebar />
          <main id="main" className="min-w-0 flex-1">
            {children}
          </main>
        </div>
      </RequireSession>
    </SessionProvider>
  );
}
