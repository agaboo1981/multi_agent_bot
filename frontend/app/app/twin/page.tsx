"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSession } from "@/components/app/SessionProvider";
import { api, type StructuredProfile } from "@/lib/api/milestone";
import { ALL_PROFILE_DOMAINS, DOMAIN_LABELS } from "@/lib/onboarding/questions";

export default function TwinProfilePage() {
  const { session } = useSession();
  const [profile, setProfile] = useState<StructuredProfile | null>(null);
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [savingName, setSavingName] = useState(false);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    api.getProfile(session).then((p) => {
      if (cancelled) return;
      setProfile(p);
      setDraftName(p.displayName);
    });
    return () => {
      cancelled = true;
    };
  }, [session]);

  async function saveName() {
    if (!session || !draftName.trim()) return;
    setSavingName(true);
    const updated = await api.updateProfile(session, { displayName: draftName.trim() });
    setProfile(updated);
    setSavingName(false);
    setEditing(false);
  }

  if (!profile) {
    return (
      <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] py-24 text-[0.9375rem] text-aurora-muted">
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

  return (
    <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] pb-8 pt-14 md:pt-20">
      {/* Narrow column at 22% , the list blueprint's column. */}
      <div className="md:pl-[8%] lg:pl-[6%]">
        <div className="grid max-w-[64rem] gap-10 lg:grid-cols-[minmax(0,520px)_1fr] lg:items-start">
          <div>
            <h1 className="text-[1.5rem] font-medium leading-tight tracking-tight">
              What your Twin knows
            </h1>
            <p className="mt-3 max-w-[46ch] text-[1rem] leading-relaxed text-aurora-muted">
              {facts.length === 0
                ? "Nothing is filed yet. Ten answers fill this page, each one kept with where it came from."
                : `${facts.length} ${facts.length === 1 ? "fact" : "facts"} filed under eight domains${
                    completedAt ? `, since ${completedAt}` : ""
                  }.`}
            </p>

            {/* Display name, editable , the PATCH /api/v1/profile surface */}
            <div className="mt-7" data-ui>
              {editing ? (
                <div className="flex flex-wrap items-center gap-2 rounded-[4px] bg-aurora-surface p-3">
                  <label htmlFor="display-name" className="sr-only">
                    Display name
                  </label>
                  <Input
                    id="display-name"
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    className="h-9 w-56 bg-background text-base"
                  />
                  <Button size="sm" onClick={saveName} disabled={savingName} className="h-9 px-3 text-sm">
                    {savingName ? "Saving…" : "Save"}
                  </Button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditing(false);
                      setDraftName(profile.displayName);
                    }}
                    className="px-1 text-[0.875rem] text-aurora-muted underline underline-offset-4 hover:text-aurora-ink"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <p className="text-[1.0625rem] font-medium">{profile.displayName}</p>
                  <button
                    type="button"
                    onClick={() => setEditing(true)}
                    className="text-[0.875rem] text-aurora-muted underline underline-offset-4 hover:text-aurora-ink"
                  >
                    Change name
                  </button>
                </div>
              )}
              <p className="mt-2 text-[0.875rem] text-aurora-muted">
                {profile.onboardingStatus === "completed"
                  ? "Onboarding complete."
                  : profile.onboardingStatus === "in_progress"
                    ? "Onboarding in progress."
                    : "Onboarding not started."}
              </p>
            </div>

            {facts.length === 0 && (
              <Button asChild size="lg" className="mt-6 h-11 px-5 text-base">
                <Link href="/app/onboarding">
                  {started ? "Resume the questions" : "Answer the ten questions"}
                </Link>
              </Button>
            )}
          </div>

          {/* A real photograph of this product's world, credited below. */}
          <figure className="lg:pt-2">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/assets/moss-macro.jpg"
              alt="Moss in close detail, green on dark bark"
              width={1920}
              height={1440}
              loading="lazy"
              className="aspect-[4/3] w-full object-cover brightness-[0.9] contrast-[1.03]"
            />
            <figcaption className="mt-2 text-[0.8125rem] text-aurora-muted">
              “Moss macro” by User:Newt, CC BY-SA 3.0, via Wikimedia Commons.
            </figcaption>
          </figure>
        </div>
      </div>

      {/* The list: groups of two-ended rows, one plain word per group. */}
      <div className="mt-20 md:pl-[8%] lg:pl-[6%]">
        <h2 className="text-[1.5rem] font-medium tracking-tight">Every domain</h2>

        <div className="mt-8 max-w-[520px]">
          {ALL_PROFILE_DOMAINS.map((domain) => {
            const rows = profile.domains[domain];
            return (
              <section key={domain} className="mb-10">
                <h3 className="text-[1rem] text-aurora-muted">{DOMAIN_LABELS[domain]}</h3>
                {rows.length === 0 ? (
                  <p className="mt-2 text-[0.9375rem] text-aurora-muted/70">Nothing filed yet.</p>
                ) : (
                  <ul className="mt-2">
                    {rows.map((fact) => (
                      <li
                        key={fact.id}
                        className="flex min-h-[38px] items-start justify-between gap-4 py-1.5 md:min-h-[34px]"
                      >
                        <span className="text-[0.9375rem] leading-snug text-aurora-ink">
                          {fact.value}
                          {fact.sensitivity !== "low" && (
                            <span className="text-aurora-muted"> · {fact.sensitivity}</span>
                          )}
                        </span>
                        <span className="shrink-0 pt-0.5 text-[0.8125rem] text-aurora-muted">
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
      </div>

      {/* cta , a plain sentence, one action */}
      <div className="mt-[18svh] md:pl-[8%] lg:pl-[6%]">
        <div className="max-w-[34ch]">
          <p className="text-[1.25rem] leading-[1.4] text-aurora-ink">
            Answer the ten questions again whenever something changes.
          </p>
          <div className="mt-6 flex flex-wrap items-center gap-5">
            <Button asChild size="lg" className="h-11 px-5 text-base">
              <Link href="/app/onboarding">Review your answers</Link>
            </Button>
            <Link
              href="/app"
              className="text-[0.9375rem] text-aurora-muted underline underline-offset-4 hover:text-aurora-ink"
            >
              Back to home
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
