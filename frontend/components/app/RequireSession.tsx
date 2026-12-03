"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "@/components/app/SessionProvider";
import { signIn, signUp } from "@/lib/api/session";
import { DEMO_ACCOUNT_EMAIL } from "@/lib/api/milestone";

function previewMode(): "demo" | "empty" | null {
  if (process.env.NODE_ENV === "production") return null;
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  if (params.get("preview") === "empty") return "empty";
  if (params.has("preview")) return "demo";
  return null;
}

/** Client-side guard standing in for the backend's 401 on /api/v1/*. */
export function RequireSession({ children }: { children: React.ReactNode }) {
  const { session, loading } = useSession();
  const router = useRouter();

  useEffect(() => {
    if (loading || session) return;

    // Development preview (screenshots/inspection): seed a mock session.
    const preview = previewMode();
    if (preview) {
      const seed =
        preview === "empty"
          ? signUp("Alex Rivera", "alex@noa.app", "password123")
          : signIn(DEMO_ACCOUNT_EMAIL, "demo-password");
      seed.then(() => router.refresh());
      return;
    }

    router.replace("/sign-in");
  }, [loading, session, router]);

  if (loading || !session) {
    return (
      <div className="flex min-h-svh items-center justify-center text-[0.9375rem] text-aurora-muted">
        Checking your session…
      </div>
    );
  }

  return <>{children}</>;
}
