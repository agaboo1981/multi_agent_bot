"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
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
  const [showPassword, setShowPassword] = useState(false);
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
      headline="Your Twin is ready."
      supporting="One session opens your workspace and everything your Twin already knows."
      textLink={{ label: "Back to site", href: "/" }}
      action={{ label: "Create account", href: "/sign-up" }}
    >
      <form onSubmit={handleSubmit} noValidate className="w-full">
        <h1 className="font-display text-[1.25rem] font-semibold tracking-tight text-foreground">Sign in</h1>
        <p className="mt-1 text-[0.875rem] leading-5 text-muted-foreground">
          Demonstration sign-in. Nothing is sent anywhere.
        </p>

        <div className="mt-6 space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="email" className="text-[0.875rem] text-muted-foreground">
              Email
            </Label>
            <Input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={errors.email ? true : undefined}
              aria-describedby={errors.email ? "email-error" : undefined}
              className="h-11 text-base"
            />
            {errors.email && (
              <p id="email-error" role="alert" className="text-[0.8125rem] text-destructive">
                {errors.email}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between">
              <Label htmlFor="password" className="text-[0.875rem] text-muted-foreground">
                Password
              </Label>
              <span className="font-mono text-[0.75rem] text-subtle-foreground">8+ chars</span>
            </div>
            <div className="relative">
              <Input
                id="password"
                name="password"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-invalid={errors.password ? true : undefined}
                aria-describedby={errors.password ? "password-error" : undefined}
                className="h-11 pr-11 text-base"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                aria-pressed={showPassword}
                className="absolute inset-y-0 right-0 inline-flex w-11 cursor-pointer items-center justify-center rounded-r-xl text-muted-foreground transition-colors hover:text-foreground"
              >
                {showPassword ? (
                  <EyeOff className="size-4" aria-hidden="true" />
                ) : (
                  <Eye className="size-4" aria-hidden="true" />
                )}
              </button>
            </div>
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

        <div className="my-5 flex items-center gap-3">
          <div className="h-px flex-1 bg-border" />
          <span className="font-mono text-[0.7rem] uppercase tracking-wider text-subtle-foreground">or</span>
          <div className="h-px flex-1 bg-border" />
        </div>

        <Button
          type="button"
          variant="outline"
          size="lg"
          onClick={handleGoogle}
          disabled={pending !== null}
          className="h-11 w-full text-base"
        >
          {pending === "google" ? "Opening…" : "Continue with Google"}
        </Button>

        <p className="mt-5 text-[0.875rem] text-muted-foreground">
          New here?{" "}
          <Link href="/sign-up" className="font-medium text-aurora-sage underline underline-offset-4 hover:text-foreground">
            Create an account
          </Link>
        </p>
        <p className="mt-3 text-[0.8125rem] text-subtle-foreground">
          Or{" "}
          <button
            type="button"
            onClick={handleDemo}
            disabled={pending !== null}
            className="cursor-pointer text-foreground underline underline-offset-4 hover:text-aurora-sage disabled:opacity-50"
          >
            open the demo account
          </button>{" "}
          to see a finished profile.
        </p>
      </form>
    </AuthShell>
  );
}
