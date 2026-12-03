"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { AuthShell } from "@/components/auth/AuthShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { signIn, signInWithGoogle, type AuthFieldErrors } from "@/lib/api/session";
import { DEMO_ACCOUNT_EMAIL } from "@/lib/api/milestone";

export default function SignInPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<AuthFieldErrors>({});
  const [pending, setPending] = useState<"form" | "google" | null>(null);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setPending("form");
    const result = await signIn(email, password);
    setPending(null);
    if (!result.ok) {
      setErrors(result.errors ?? {});
      return;
    }
    router.push("/app");
  }

  async function handleGoogle() {
    setPending("google");
    const result = await signInWithGoogle();
    setPending(null);
    if (result.ok) router.push("/app");
  }

  async function handleDemo() {
    setPending("form");
    const result = await signIn(DEMO_ACCOUNT_EMAIL, "demo-password");
    setPending(null);
    if (result.ok) router.push("/app");
  }

  return (
    <AuthShell
      left="Your Twin"
      right="is ready."
      supporting="One session opens your workspace and everything your Twin already knows."
      textLink={{ label: "Back to site", href: "/" }}
      action={{ label: "Create account", href: "/sign-up" }}
      reelTop={{ src: "/assets/misty-forest.jpg", alt: "" }}
      reelBottom={{ src: "/assets/misty-forest-on-a-green-slope.jpg", alt: "" }}
      credit="Photography: Artem Kavalerov and Mar Mkrtchyan, CC0, via Wikimedia Commons."
    >
      <form onSubmit={handleSubmit} noValidate className="w-[min(26rem,72vw)] md:w-[26rem]">
        <h1 className="text-[1.25rem] font-medium tracking-tight">Sign in</h1>
        <p className="mt-1 text-[0.875rem] leading-5 text-aurora-muted">
          Demonstration sign-in. Nothing is sent anywhere.
        </p>

        <div className="mt-6 space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="email" className="text-[0.875rem]">
              Email
            </Label>
            <Input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={errors.email ? true : undefined}
              aria-describedby={errors.email ? "email-error" : undefined}
              className="h-10 text-base"
            />
            {errors.email && (
              <p id="email-error" role="alert" className="text-[0.8125rem] text-destructive">
                {errors.email}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between">
              <Label htmlFor="password" className="text-[0.875rem]">
                Password
              </Label>
              <span className="text-[0.8125rem] text-aurora-muted">8 characters minimum</span>
            </div>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-invalid={errors.password ? true : undefined}
              aria-describedby={errors.password ? "password-error" : undefined}
              className="h-10 text-base"
            />
            {errors.password && (
              <p id="password-error" role="alert" className="text-[0.8125rem] text-destructive">
                {errors.password}
              </p>
            )}
          </div>
        </div>

        <Button
          type="submit"
          size="lg"
          disabled={pending !== null}
          className="mt-6 h-11 w-full text-base"
        >
          {pending === "form" ? "Signing in…" : "Sign in"}
        </Button>

        <p className="mt-5 text-center text-[0.8125rem] text-aurora-muted">or</p>

        <Button
          type="button"
          variant="outline"
          size="lg"
          onClick={handleGoogle}
          disabled={pending !== null}
          className="mt-5 h-11 w-full text-base"
        >
          {pending === "google" ? "Opening…" : "Continue with Google"}
        </Button>

        <p className="mt-5 text-[0.875rem] text-aurora-muted">
          New here?{" "}
          <Link href="/sign-up" className="font-medium text-aurora-ink underline underline-offset-4">
            Create an account
          </Link>
        </p>
        <p className="mt-3 text-[0.8125rem] text-aurora-muted">
          Or{" "}
          <button
            type="button"
            onClick={handleDemo}
            disabled={pending !== null}
            className="text-aurora-ink underline underline-offset-4 disabled:opacity-50"
          >
            open the demo account
          </button>{" "}
          to see a finished profile.
        </p>
      </form>
    </AuthShell>
  );
}
