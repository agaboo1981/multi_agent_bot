"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { AuthShell } from "@/components/auth/AuthShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { signInWithGoogle, signUp, type AuthFieldErrors } from "@/lib/api/session";

export default function SignUpPage() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<AuthFieldErrors>({});
  const [pending, setPending] = useState<"form" | "google" | null>(null);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setPending("form");
    const result = await signUp(name, email, password);
    setPending(null);
    if (!result.ok) {
      setErrors(result.errors ?? {});
      return;
    }
    router.push("/app/onboarding");
  }

  async function handleGoogle() {
    setPending("google");
    const result = await signInWithGoogle();
    setPending(null);
    if (result.ok) router.push("/app/onboarding");
  }

  return (
    <AuthShell
      left="Answer ten"
      right="questions."
      supporting="Ten answers are enough for your Twin to start knowing how you work."
      textLink={{ label: "Back to site", href: "/" }}
      action={{ label: "Sign in", href: "/sign-in" }}
      reelTop={{ src: "/assets/misty-forest-on-a-green-slope.jpg", alt: "" }}
      reelBottom={{ src: "/assets/misty-forest.jpg", alt: "" }}
      credit="Photography: Mar Mkrtchyan and Artem Kavalerov, CC0, via Wikimedia Commons."
    >
      <form onSubmit={handleSubmit} noValidate className="w-[min(26rem,72vw)] md:w-[26rem]">
        <h1 className="text-[1.25rem] font-medium tracking-tight">Create your account</h1>
        <p className="mt-1 text-[0.875rem] leading-5 text-aurora-muted">
          Demonstration sign-up. Nothing is sent anywhere.
        </p>

        <div className="mt-6 space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="name" className="text-[0.875rem]">
              Name
            </Label>
            <Input
              id="name"
              name="name"
              type="text"
              autoComplete="name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              aria-invalid={errors.name ? true : undefined}
              aria-describedby={errors.name ? "name-error" : undefined}
              className="h-10 text-base"
            />
            {errors.name && (
              <p id="name-error" role="alert" className="text-[0.8125rem] text-destructive">
                {errors.name}
              </p>
            )}
          </div>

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
            <Label htmlFor="password" className="text-[0.875rem]">
              Password
            </Label>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="new-password"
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
          {pending === "form" ? "Creating…" : "Create account"}
        </Button>

        <p className="mt-5 text-center text-[0.8125rem] text-aurora-muted">or</p>

        <Button
          type="button"
          variant="outline"
          onClick={handleGoogle}
          disabled={pending !== null}
          className="mt-5 h-11 w-full text-base"
        >
          {pending === "google" ? "Opening…" : "Continue with Google"}
        </Button>

        <p className="mt-5 text-[0.875rem] text-aurora-muted">
          Already have an account?{" "}
          <Link href="/sign-in" className="font-medium text-aurora-ink underline underline-offset-4">
            Sign in
          </Link>
        </p>
        <p className="mt-3 text-[0.8125rem] leading-5 text-aurora-muted">
          By continuing you agree that this is a demonstration account with no server behind it.
        </p>
      </form>
    </AuthShell>
  );
}
