"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { isClerkAPIResponseError } from "@clerk/nextjs/errors";
import { useSignUp } from "@clerk/nextjs/legacy";
import { Eye, EyeOff } from "lucide-react";
import { AuthShell } from "@/components/auth/AuthShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export interface AuthFieldErrors {
  name?: string;
  email?: string;
  password?: string;
  code?: string;
  form?: string;
}

const GITHUB_ENABLED = process.env.NEXT_PUBLIC_AUTH_GITHUB_ENABLED === "true";

function mapClerkSignUpError(err: unknown): AuthFieldErrors {
  if (isClerkAPIResponseError(err)) {
    const first = err.errors[0];
    const code = first?.code || "";
    const msg = first?.longMessage || first?.message || "Unable to create account.";
    if (code === "form_identifier_exists" || code === "form_param_format_invalid") {
      return { email: msg };
    }
    if (
      code === "form_password_pwned" ||
      code === "form_password_length_too_short" ||
      code === "form_password_validation_failed"
    ) {
      return { password: msg };
    }
    if (code === "form_code_incorrect" || code === "verification_expired") {
      return { code: msg };
    }
    return { form: msg };
  }
  return { form: err instanceof Error ? err.message : "Unable to create account." };
}

export default function SignUpPage() {
  const router = useRouter();
  const { isLoaded, signUp, setActive } = useSignUp();

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [step, setStep] = useState<"register" | "verify_email">("register");
  const [code, setCode] = useState("");
  const [errors, setErrors] = useState<AuthFieldErrors>({});
  const [pending, setPending] = useState<"form" | "google" | "github" | null>(null);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!isLoaded || !signUp) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrors({ name: "Enter the name your Twin should call you." });
      return;
    }

    setErrors({});
    setPending("form");
    try {
      const attempt = await signUp.create({
        emailAddress: email.trim(),
        password,
        firstName: trimmedName,
      });

      if (attempt.status === "complete") {
        await setActive({ session: attempt.createdSessionId });
        router.replace("/app");
        return;
      }

      await signUp.prepareEmailAddressVerification({ strategy: "email_code" });
      setStep("verify_email");
    } catch (err) {
      setErrors(mapClerkSignUpError(err));
    } finally {
      setPending(null);
    }
  }

  async function handleVerifyEmail(event: React.FormEvent) {
    event.preventDefault();
    if (!isLoaded || !signUp) return;

    setErrors({});
    setPending("form");
    try {
      const attempt = await signUp.attemptEmailAddressVerification({
        code: code.trim(),
      });
      if (attempt.status === "complete") {
        await setActive({ session: attempt.createdSessionId });
        router.replace("/app");
        return;
      }
      setErrors({ code: "Verification is not complete yet. Check your code and try again." });
    } catch (err) {
      setErrors(mapClerkSignUpError(err));
    } finally {
      setPending(null);
    }
  }

  async function handleOAuth(strategy: "oauth_google" | "oauth_github") {
    if (!isLoaded || !signUp) return;
    setErrors({});
    setPending(strategy === "oauth_google" ? "google" : "github");
    try {
      await signUp.authenticateWithRedirect({
        strategy,
        redirectUrl: "/sso-callback",
        redirectUrlComplete: "/app",
      });
    } catch (err) {
      setErrors(mapClerkSignUpError(err));
      setPending(null);
    }
  }

  return (
    <AuthShell
      headline="Answer ten questions."
      supporting="Ten answers are enough for your Twin to start knowing how you work."
      textLink={{ label: "Back to site", href: "/" }}
      action={{ label: "Sign in", href: "/sign-in" }}
    >
      {step === "verify_email" ? (
        <form onSubmit={handleVerifyEmail} noValidate className="w-full">
          <h1 className="font-display text-[1.25rem] font-semibold tracking-tight text-foreground">
            Verify your email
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
            {pending === "form" ? "Verifying…" : "Verify & enter workspace"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setStep("register");
              setCode("");
              setErrors({});
            }}
            className="mt-3 w-full"
          >
            Edit email address
          </Button>
        </form>
      ) : (
        <form onSubmit={handleSubmit} noValidate className="w-full">
          <h1 className="font-display text-[1.25rem] font-semibold tracking-tight text-foreground">
            Create your account
          </h1>
          <p className="mt-1 text-[0.875rem] leading-5 text-muted-foreground">
            Set up your personal workspace with Clerk authentication.
          </p>

          <div className="mt-6 space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="name" className="text-[0.875rem] text-muted-foreground">
                Name
              </Label>
              <Input
                id="name"
                name="name"
                type="text"
                autoComplete="name"
                placeholder="Your name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                aria-invalid={errors.name ? true : undefined}
                aria-describedby={errors.name ? "name-error" : undefined}
                className="h-11 text-base"
              />
              {errors.name && (
                <p id="name-error" role="alert" className="text-[0.8125rem] text-destructive">
                  {errors.name}
                </p>
              )}
            </div>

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
                  autoComplete="new-password"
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
            {pending === "form" ? "Creating…" : "Create account"}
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
            Already have an account?{" "}
            <Link href="/sign-in" className="font-medium text-aurora-sage underline underline-offset-4 hover:text-foreground">
              Sign in
            </Link>
          </p>
        </form>
      )}
    </AuthShell>
  );
}
