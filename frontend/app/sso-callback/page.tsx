"use client";

import { AuthenticateWithRedirectCallback } from "@clerk/nextjs";
import { AuroraBackdrop } from "@/components/visuals/AuroraBackdrop";

export default function SsoCallbackPage() {
  return (
    <div className="relative flex min-h-svh flex-col items-center justify-center bg-background px-[var(--gutter)] text-foreground">
      <AuroraBackdrop variant="top" />
      <div className="relative z-10 rounded-2xl border border-border bg-surface-2 px-6 py-5 text-center">
        <p className="font-mono text-xs uppercase tracking-wider text-aurora-sage">
          AUTHENTICATING
        </p>
        <p className="mt-2 text-sm text-muted-foreground">Completing sign-in…</p>
      </div>
      <AuthenticateWithRedirectCallback
        signInForceRedirectUrl="/app"
        signUpForceRedirectUrl="/app/onboarding"
      />
    </div>
  );
}
