"use client";

import { useId, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EARLY_ACCESS } from "@/lib/site";

// Frontend-only early-access form. Local state only. No backend, no persistence.
// It deliberately does NOT claim the email was saved or sent.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Status = "idle" | "loading" | "success" | "error";

export function EarlyAccessForm() {
  const inputId = useId();
  const errorId = `${inputId}-error`;
  const statusId = `${inputId}-status`;

  const [email, setEmail] = useState("");
  const [touched, setTouched] = useState(false);
  const [status, setStatus] = useState<Status>("idle");

  const trimmed = email.trim();
  const valid = trimmed.length > 0 && trimmed.length <= 254 && EMAIL_RE.test(trimmed);
  const showError = touched && !valid && status !== "loading";

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTouched(true);
    if (!valid) {
      setStatus("error");
      return;
    }

    setStatus("loading");
    await new Promise((resolve) => setTimeout(resolve, 650));
    setStatus("success");
  }

  return (
    <form onSubmit={onSubmit} noValidate className="w-full" aria-describedby={statusId}>
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-end">
        <div className="flex-1 space-y-2">
          <Label htmlFor={inputId} className="text-sm text-muted-foreground">
            Email address
          </Label>
          <Input
            id={inputId}
            name="email"
            type="email"
            inputMode="email"
            autoComplete="email"
            placeholder="you@example.com"
            required
            value={email}
            disabled={status === "loading"}
            aria-invalid={showError}
            aria-describedby={showError ? errorId : undefined}
            onChange={(e) => {
              setEmail(e.target.value);
              if (status === "error" || status === "success") setStatus("idle");
            }}
            onBlur={() => setTouched(true)}
            className="h-11 bg-background"
          />
        </div>
        <Button
          type="submit"
          size="default"
          disabled={status === "loading"}
          className="h-11 px-6 sm:h-11"
          aria-disabled={status === "loading"}
        >
          {status === "loading" ? "Joining…" : "Get Early Access"}
        </Button>
      </div>

      {showError ? (
        <p id={errorId} role="alert" className="mt-2 text-sm text-destructive">
          Enter a valid email address.
        </p>
      ) : null}

      <p className="mt-3 text-sm text-subtle-foreground">{EARLY_ACCESS.note}</p>

      <p id={statusId} aria-live="polite" className="sr-only">
        {status === "loading" ? "Processing" : status === "success" ? "Done" : ""}
      </p>

      {status === "success" ? (
        <p role="status" className="mt-3 text-sm font-medium text-aurora-sage">
          Thanks — you&apos;re on the demonstration list. No email was sent or saved; backend integration isn&apos;t connected yet.
        </p>
      ) : null}
    </form>
  );
}
