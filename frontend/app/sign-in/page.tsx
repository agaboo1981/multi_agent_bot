"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { isClerkAPIResponseError } from "@clerk/nextjs/errors";
import { useSignIn } from "@clerk/nextjs/legacy";
import { Eye, EyeOff } from "lucide-react";
import { AuthShell } from "@/components/auth/AuthShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export interface AuthFieldErrors {
  email?: string;
  password?: string;
  code?: string;
  form?: string;
}

const GITHUB_ENABLED = process.env.NEXT_PUBLIC_AUTH_GITHUB_ENABLED === "true";

function mapClerkSignInError(err: unknown): AuthFieldErrors {
  if (isClerkAPIResponseError(err)) {
    const first = err.errors[0];
    const code = first?.code || "";
    const msg = first?.longMessage || first?.message || "Unable to sign in.";
    if (code === "form_identifier_not_found" || code === "form_param_format_invalid") {
      return { email: msg };
    }
    if (code === "form_password_incorrect" || code === "form_password_pwned") {
      return { password: msg };
    }
    if (code === "form_code_incorrect" || code === "verification_expired") {
      return { code: msg };
    }
    return { form: msg };
  }
  return { form: err instanceof Error ? err.message : "Unable to sign in." };
}

function getSafeRedirectUrl(): string {
  if (typeof window === "undefined") return "/app";
  const raw = new URLSearchParams(window.location.search).get("redirect_url");
  if (raw && raw.startsWith("/") && !raw.startsWith("//")) {
    return raw;
  }
  return "/app";
}

export default function SignInPage() {
  const router = useRouter();
  const { isLoaded, signIn, setActive } = useSignIn();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [step, setStep] = useState<"credentials" | "verify_code">("credentials");
  const [code, setCode] = useState("");
  const [errors, setErrors] = useState<AuthFieldErrors>({});
  const [pending, setPending] = useState<"form" | "google" | "github" | null>(null);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!isLoaded || !signIn) return;

    setErrors({});
    setPending("form");
    try {
      const attempt = await signIn.create({
        identifier: email.trim(),
        password,
      });

      if (attempt.status === "complete") {
        await setActive({ session: attempt.createdSessionId });
        router.replace(getSafeRedirectUrl());
        return;
      }

      if (attempt.status === "needs_first_factor" || attempt.status === "needs_second_factor") {
        const emailFactor = attempt.supportedSecondFactors?.find(
          (f) => f.strategy === "email_code"
        );
        if (emailFactor && "emailAddressId" in emailFactor) {
          await signIn.prepareSecondFactor({
            strategy: "email_code",
            emailAddressId: emailFactor.emailAddressId,
          });
          setStep("verify_code");
          return;
        }
      }

      setErrors({ form: "Additional verification is required to complete sign-in." });
    } catch (err) {
      setErrors(mapClerkSignInError(err));
    } finally {
      setPending(null);
    }
  }

  async function handleVerifyCode(event: React.FormEvent) {
    event.preventDefault();
    if (!isLoaded || !signIn) return;

    setErrors({});
    setPending("form");
    try {
      const attempt = await signIn.attemptSecondFactor({
        strategy: "email_code",
        code: code.trim(),
      });
      if (attempt.status === "complete") {
        await setActive({ session: attempt.createdSessionId });
        router.replace(getSafeRedirectUrl());
        return;
      }
      setErrors({ code: "Enter the verification code sent to your email." });
    } catch (err) {
      setErrors(mapClerkSignInError(err));
    } finally {
      setPending(null);
    }
  }

  async function handleOAuth(strategy: "oauth_google" | "oauth_github") {
    if (!isLoaded || !signIn) return;
    setErrors({});
    setPending(strategy === "oauth_google" ? "google" : "github");
    try {
      await signIn.authenticateWithRedirect({
        strategy,
        redirectUrl: "/sso-callback",
        redirectUrlComplete: getSafeRedirectUrl(),
      });
    } catch (err) {
      setErrors(mapClerkSignInError(err));
      setPending(null);
    }
  }

  return (
    <AuthShell
      headline="Your Twin is ready."
      supporting="One session opens your workspace and everything your Twin already knows."
      textLink={{ label: "Back to site", href: "/" }}
      action={{ label: "Create account", href: "/sign-up" }}
    >
      {step === "verify_code" ? (
        <form onSubmit={handleVerifyCode} noValidate className="w-full">
          <h1 className="font-display text-[1.25rem] font-semibold tracking-tight text-foreground">
            Verify your sign-in
          </h1>
          <p className="mt-1 text-[0.875rem] leading-5 text-muted-foreground">
            Enter the verification code sent to {email}.
          </p>

          <div className="mt-6 space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="code" className="text-[0.875rem] text-muted-foreground">
                Verification code
              </Label>
              <Input
                id="code"
                name="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="123456"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                aria-invalid={errors.code ? true : undefined}
                aria-describedby={errors.code ? "code-error" : undefined}
                className="h-11 font-mono text-base tracking-widest"
              />
              {errors.code && (
                <p id="code-error" role="alert" className="text-[0.8125rem] text-destructive">
                  {errors.code}
                </p>
              )}
            </div>
          </div>

          {errors.form && (
            <p role="alert" className="mt-4 text-[0.8125rem] text-destructive">
              {errors.form}
            </p>
          )}

          <Button
            type="submit"
            size="lg"
            disabled={!isLoaded || pending !== null}
            className="mt-6 h-11 w-full text-base"
          >
            {pending === "form" ? "Verifying…" : "Verify & continue"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setStep("credentials");
              setCode("");
              setErrors({});
            }}
            className="mt-3 w-full"
          >
            Back to email & password
          </Button>
        </form>
      ) : (
        <form onSubmit={handleSubmit} noValidate className="w-full">
          <h1 className="font-display text-[1.25rem] font-semibold tracking-tight text-foreground">
            Sign in
          </h1>
          <p className="mt-1 text-[0.875rem] leading-5 text-muted-foreground">
            Sign in with your Clerk account to access your workspace.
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

          {errors.form && (
            <p role="alert" className="mt-4 text-[0.8125rem] text-destructive">
              {errors.form}
            </p>
          )}

          <Button
            type="submit"
            size="lg"
            disabled={!isLoaded || pending !== null}
            className="mt-6 h-11 w-full text-base"
          >
            {pending === "form" ? "Signing in…" : "Sign in"}
          </Button>

          <div className="my-5 flex items-center gap-3">
            <div className="h-px flex-1 bg-border" />
            <span className="font-mono text-[0.7rem] uppercase tracking-wider text-subtle-foreground">or</span>
            <div className="h-px flex-1 bg-border" />
          </div>

          <div className="space-y-2.5">
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => handleOAuth("oauth_google")}
              disabled={!isLoaded || pending !== null}
              className="h-11 w-full text-base"
            >
              {pending === "google" ? "Opening…" : "Continue with Google"}
            </Button>

            {GITHUB_ENABLED && (
              <Button
                type="button"
                variant="outline"
                size="lg"
                onClick={() => handleOAuth("oauth_github")}
                disabled={!isLoaded || pending !== null}
                className="h-11 w-full text-base"
              >
                {pending === "github" ? "Opening…" : "Continue with GitHub"}
              </Button>
            )}
          </div>

          <p className="mt-5 text-[0.875rem] text-muted-foreground">
            New here?{" "}
            <Link href="/sign-up" className="font-medium text-aurora-sage underline underline-offset-4 hover:text-foreground">
              Create an account
            </Link>
          </p>
        </form>
      )}
    </AuthShell>
  );
}
