"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Database, MessageSquare, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSession } from "@/components/app/SessionProvider";
import { api, type StructuredProfile } from "@/lib/api/milestone";
import { ALL_PROFILE_DOMAINS, DOMAIN_LABELS } from "@/lib/onboarding/questions";

export default function TwinProfilePage() {
  const { session, getToken } = useSession();
  const [profile, setProfile] = useState<StructuredProfile | null>(null);
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [savingName, setSavingName] = useState(false);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    api
      .getProfile(getToken, undefined, session.workspace.id)
      .then((p) => {
        if (cancelled) return;
        setProfile(p);
        setDraftName(p.displayName);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session, getToken]);

  async function saveName() {
    if (!session || !draftName.trim()) return;
    setSavingName(true);
    try {
      const updated = await api.updateProfile(
        getToken,
        { displayName: draftName.trim() },
        session.workspace.id
      );
      setProfile(updated);
      setEditing(false);
    } finally {
      setSavingName(false);
    }
  }

  if (!profile) {
    return (
      <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] py-24 text-[0.9375rem] text-muted-foreground">
        Reading your profile…
      </div>
    );
  }

  const facts = Object.values(profile.domains).flat();
  const started = profile.onboardingStatus !== "not_started";
  const completedAt = profile.onboardingCompletedAt
    ? new Date(profile.onboardingCompletedAt).toLocaleDateString(undefined, {
        day: "numeric",
        month: "long",
        year: "numeric",
      })
    : null;

  const statusText =
    profile.onboardingStatus === "completed"
      ? "ONBOARDING COMPLETE"
      : profile.onboardingStatus === "in_progress"
        ? "ONBOARDING IN PROGRESS"
        : "NOT STARTED";

  return (
    <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] pb-16 pt-8 md:pt-12">
      {/* Twin Identity Banner */}
      <section className="rounded-2xl border border-border-strong bg-surface-2 p-6 sm:p-8">
        <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-center">
          <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
            <div className="studio-stage relative size-20 shrink-0 overflow-hidden rounded-2xl p-1.5 shadow-[0_0_32px_-8px_rgba(155,199,159,0.5)]">
              <Image
                src="/assets/brand/noa-front.png"
                alt="Noa User Twin avatar"
                width={80}
                height={80}
                className="size-full scale-110 object-contain"
              />
            </div>

            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full border border-aurora-forest/40 bg-surface-brand px-2.5 py-0.5 font-mono text-[0.6875rem] tracking-wider text-aurora-sage">
                  {statusText}
                </span>
                <span className="rounded-full border border-border bg-surface-1 px-2.5 py-0.5 font-mono text-[0.6875rem] text-subtle-foreground">
                  {facts.length} {facts.length === 1 ? "FACT" : "FACTS"} · 8 DOMAINS
                </span>
              </div>

              <h1 className="mt-3 font-display text-[1.65rem] font-semibold tracking-tight text-foreground">
                What your Twin knows
              </h1>
              <p className="mt-1.5 max-w-[54ch] text-[0.98rem] leading-relaxed text-muted-foreground">
                {facts.length === 0
                  ? "Nothing is filed yet. Ten answers fill this page, each one kept with where it came from."
                  : `${facts.length} ${facts.length === 1 ? "fact" : "facts"} filed under eight domains${
                      completedAt ? `, since ${completedAt}` : ""
                    }.`}
              </p>
            </div>
          </div>

          <div className="shrink-0" data-ui>
            {editing ? (
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-surface-1 p-2.5">
                <label htmlFor="display-name" className="sr-only">
                  Display name
                </label>
                <Input
                  id="display-name"
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  className="h-10 w-48 bg-background text-sm"
                />
                <Button size="sm" onClick={() => void saveName()} disabled={savingName}>
                  {savingName ? "Saving…" : "Save"}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setEditing(false);
                    setDraftName(profile.displayName);
                  }}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <div className="flex items-center gap-3 rounded-xl border border-border bg-surface-1 px-4 py-2.5">
                <div>
                  <p className="font-mono text-[0.65rem] uppercase tracking-wider text-subtle-foreground">
                    Display Name
                  </p>
                  <p className="text-[0.98rem] font-medium text-foreground">{profile.displayName}</p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setEditing(true)}
                  aria-label="Change display name"
                >
                  <Pencil className="size-4" aria-hidden="true" />
                </Button>
              </div>
            )}
          </div>
        </div>

        <div className="mt-6 flex flex-wrap items-center gap-3 border-t border-border pt-5">
          {facts.length === 0 && (
            <Button asChild size="lg" className="px-6 text-base">
              <Link href="/app/onboarding">
                {started ? "Resume the questions" : "Answer the ten questions"}
              </Link>
            </Button>
          )}
          <Button asChild variant={facts.length > 0 ? "default" : "outline"} size="lg">
            <Link href="/app/twin/chat">
              <MessageSquare className="size-4" aria-hidden="true" />
              Talk to your Twin
            </Link>
          </Button>
          <Button asChild variant="outline" size="lg">
            <Link href="/app/twin/memory">
              <Database className="size-4" aria-hidden="true" />
              Manage Memory
            </Link>
          </Button>
        </div>
      </section>

      {/* 8-Domain Bento Grid */}
      <section aria-label="Twin memory domains" className="mt-10">
        <div className="flex items-baseline justify-between gap-4">
          <h2 className="font-display text-[1.35rem] font-semibold tracking-tight text-foreground">
            Every domain
          </h2>
          <span className="font-mono text-[0.75rem] text-subtle-foreground">STRUCTURED PROFILE</span>
        </div>

        <div className="mt-5 grid gap-4 md:grid-cols-2">
          {ALL_PROFILE_DOMAINS.map((domain) => {
            const rows = profile.domains[domain];
            return (
              <section
                key={domain}
                className="flex flex-col rounded-2xl border border-border bg-surface-2 p-5"
              >
                <div className="flex items-center justify-between gap-2 border-b border-border pb-3">
                  <h3 className="font-mono text-[0.75rem] uppercase tracking-wider text-aurora-sage">
                    {DOMAIN_LABELS[domain]}
                  </h3>
                  <span className="rounded-full border border-border bg-surface-1 px-2 py-0.5 font-mono text-[0.6875rem] text-subtle-foreground">
                    {rows.length}
                  </span>
                </div>

                {rows.length === 0 ? (
                  <p className="mt-4 text-[0.9rem] text-subtle-foreground">Nothing filed yet.</p>
                ) : (
                  <ul className="mt-4 space-y-2.5">
                    {rows.map((fact) => (
                      <li
                        key={fact.id}
                        className="flex items-start justify-between gap-4 rounded-xl border border-border bg-surface-1/80 px-3.5 py-2.5"
                      >
                        <span className="text-[0.9375rem] leading-snug text-foreground">
                          {fact.value}
                          {fact.sensitivity !== "low" && (
                            <span className="ml-1.5 font-mono text-[0.75rem] text-aurora-sage">
                              · {fact.sensitivity}
                            </span>
                          )}
                        </span>
                        <span className="shrink-0 pt-0.5 font-mono text-[0.7rem] text-subtle-foreground">
                          {fact.source.replace(/_/g, " ")}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      </section>

      {/* Bottom Action Card */}
      <section className="mt-10 flex flex-col justify-between gap-4 rounded-2xl border border-border bg-surface-1 p-6 sm:flex-row sm:items-center">
        <p className="max-w-[44ch] text-[1.05rem] leading-relaxed text-foreground">
          Answer the ten questions again whenever something changes.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button asChild size="lg" className="px-6 text-base">
            <Link href="/app/onboarding">Review your answers</Link>
          </Button>
          <Button asChild variant="outline" size="lg">
            <Link href="/app">Back to hub</Link>
          </Button>
        </div>
      </section>
    </div>
  );
}
