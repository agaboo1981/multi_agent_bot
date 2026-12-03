"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowRight, CheckCircle2, FolderKanban, Sparkles, UserCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useSession } from "@/components/app/SessionProvider";
import {
  api,
  type OnboardingState,
  type ProfileDomains,
} from "@/lib/api/milestone";
import { DOMAIN_LABELS, ONBOARDING_V1_QUESTIONS, TOTAL_QUESTIONS } from "@/lib/onboarding/questions";
import { SPECIALIST_TEAMS } from "@/lib/site";

const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

function spelled(n: number): string {
  return WORDS[n] ?? String(n);
}

function statusSentence(state: OnboardingState | null): string {
  if (!state) return "Loading the answers filed against your account.";
  const { progress } = state;
  if (progress.onboardingStatus === "completed") {
    return `Completed. ${spelled(progress.answeredCount)} of ${TOTAL_QUESTIONS} answers are filed as profile facts.`;
  }
  if (progress.onboardingStatus === "not_started") {
    return `Not started. ${TOTAL_QUESTIONS} questions, about four minutes.`;
  }
  return `In progress. ${spelled(progress.answeredCount)} of ${TOTAL_QUESTIONS} answers filed, ${spelled(
    progress.remainingCount
  )} still missing.`;
}

export default function AppHomePage() {
  const { session, getToken } = useSession();
  const [state, setState] = useState<OnboardingState | null>(null);
  const [domains, setDomains] = useState<ProfileDomains | null>(null);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    api.getOnboardingState(getToken, session.workspace.id).then((s) => !cancelled && setState(s)).catch(() => {});
    api.getProfile(getToken, undefined, session.workspace.id).then((p) => !cancelled && setDomains(p.domains)).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session, getToken]);

  const status = state?.progress.onboardingStatus ?? "not_started";
  const finished = status === "completed";
  const firstQuestion = ONBOARDING_V1_QUESTIONS[0];
  const specQuestion = ONBOARDING_V1_QUESTIONS[8];
  const factCount = domains ? Object.values(domains).flat().length : 0;

  const statusTag = finished
    ? "TWIN READY"
    : status === "in_progress"
      ? "SETUP IN PROGRESS"
      : "AWAITING INTRO";

  const lead = !session
    ? ""
    : status === "not_started"
      ? `Welcome back, ${session.user.displayName}. Your Twin has not been introduced yet — ten short questions change that.`
      : finished
        ? `Welcome back, ${session.user.displayName}. Your Twin is built: ${spelled(
            state?.progress.answeredCount ?? 0
          )} answers, filed by what they mean.`
        : `Welcome back, ${session.user.displayName}. Your Twin has ${
            state?.progress.answeredCount ?? 0
          } of ${TOTAL_QUESTIONS} answers so far. The rest takes four minutes.`;

  return (
    <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] pb-16 pt-8 md:pt-12">
      {/* Hero Command Hub Banner */}
      <section className="rounded-2xl border border-border-strong bg-surface-2 p-6 sm:p-8">
        <div className="flex flex-col justify-between gap-6 md:flex-row md:items-center">
          <div className="flex items-start gap-4">
            <div className="studio-stage relative size-14 shrink-0 overflow-hidden rounded-2xl p-1 shadow-[0_0_24px_-6px_rgba(155,199,159,0.5)]">
              <Image
                src="/assets/brand/noa-front.png"
                alt="Noa mascot"
                width={56}
                height={56}
                priority
                className="size-full scale-110 object-contain"
              />
            </div>
            <div>
              <span className="inline-flex items-center gap-2 rounded-full border border-aurora-forest/40 bg-surface-brand px-2.5 py-0.5 font-mono text-[0.6875rem] tracking-wider text-aurora-sage">
                <span className="size-1.5 rounded-full bg-aurora-sage" aria-hidden="true" />
                {statusTag}
              </span>
              <h1 className="mt-3 max-w-[34ch] font-display text-[clamp(1.375rem,2vw,1.9rem)] font-semibold leading-[1.2] tracking-[-0.015em] text-foreground">
                {lead}
              </h1>
            </div>
          </div>

          <Button asChild size="lg" className="shrink-0 px-6 text-base">
            <Link href={finished ? "/app/twin/chat" : "/app/onboarding"}>
              {finished ? "Talk to your Twin" : status === "in_progress" ? "Resume onboarding" : "Start onboarding"}
              <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </section>

      {/* 4-Card Bento Telemetry Grid */}
      <section aria-label="Workspace summary" className="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-2xl border border-border bg-surface-2 p-5">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[0.7rem] uppercase tracking-wider text-aurora-sage">Account</span>
            <UserCheck className="size-4 text-subtle-foreground" aria-hidden="true" />
          </div>
          <p className="mt-3 text-[0.95rem] font-medium text-foreground">{session?.user.displayName}</p>
          <p className="mt-1 text-[0.875rem] leading-6 text-muted-foreground">
            {session?.user.email ?? "Signed in"}. Role: {session?.role}.
          </p>
        </div>

        <div className="rounded-2xl border border-border bg-surface-2 p-5">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[0.7rem] uppercase tracking-wider text-aurora-sage">Your Twin</span>
            <Sparkles className="size-4 text-subtle-foreground" aria-hidden="true" />
          </div>
          <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-surface-1" role="presentation">
            <div
              className="h-full rounded-full bg-aurora-forest transition-[width] duration-500"
              style={{ width: `${state?.progress.percentComplete ?? 0}%` }}
            />
          </div>
          <p className="mt-3 text-[0.875rem] leading-6 text-muted-foreground">
            {statusSentence(state)}
            {factCount > 0 && ` ${spelled(factCount)} facts are on file.`}
          </p>
        </div>

        <div className="rounded-2xl border border-border bg-surface-2 p-5">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[0.7rem] uppercase tracking-wider text-aurora-sage">Workspace</span>
            <FolderKanban className="size-4 text-subtle-foreground" aria-hidden="true" />
          </div>
          <p className="mt-3 text-[0.95rem] font-medium text-foreground">
            {session?.workspace.name ?? "Personal Workspace"}
          </p>
          <p className="mt-1 text-[0.875rem] leading-6 text-muted-foreground">
            Everything your Twin learns is filed cleanly inside this workspace.
          </p>
        </div>

        <div className="rounded-2xl border border-border bg-surface-2 p-5">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[0.7rem] uppercase tracking-wider text-aurora-sage">Next Step</span>
            <CheckCircle2 className="size-4 text-subtle-foreground" aria-hidden="true" />
          </div>
          <p className="mt-3 text-[0.95rem] font-medium text-foreground">
            {finished ? "Talk to your Twin" : "Complete Onboarding"}
          </p>
          <p className="mt-1 text-[0.875rem] leading-6 text-muted-foreground">
            {finished
              ? "Start a conversation with your Twin or review what it remembers."
              : "Answer the questions one at a time. Each answer is filed the moment you send it."}
          </p>
          <Link
            href={finished ? "/app/twin/chat" : "/app/onboarding"}
            className="mt-3 inline-flex min-h-9 items-center gap-1.5 text-sm font-medium text-aurora-sage underline underline-offset-4 hover:text-foreground"
          >
            {finished ? "Open Twin Chat" : "Continue"}
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </Link>
        </div>
      </section>

      {/* Specialist Roster Preview Strip */}
      <section aria-label="Specialist fleet" className="mt-10">
        <div className="flex items-baseline justify-between gap-4">
          <h2 className="font-display text-[1.25rem] font-semibold tracking-tight text-foreground">
            Specialist teams standing by
          </h2>
          <span className="font-mono text-[0.75rem] text-aurora-sage">5 PRESETS READY</span>
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {SPECIALIST_TEAMS.map((team) => (
            <div
              key={team.id}
              className="flex items-center gap-3 rounded-2xl border border-border bg-surface-1 p-3.5 transition-colors hover:border-border-strong"
            >
              <div
                className="studio-stage relative size-11 shrink-0 overflow-hidden rounded-xl p-1"
                style={{ boxShadow: `0 0 18px -6px ${team.accentHex}88` }}
              >
                <Image
                  src={team.imageSrc}
                  alt={team.name}
                  width={44}
                  height={44}
                  className="size-full object-contain"
                />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-foreground">{team.shortName}</p>
                <p className="font-mono text-[0.6875rem] text-subtle-foreground">{team.shapeLabel}</p>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Showcase: How an answer is filed */}
      <section aria-label="How an answer is filed" className="mt-12">
        <div className="grid gap-6 md:grid-cols-12">
          <div className="md:col-span-3">
            <h2 className="font-display text-[1.4rem] font-semibold leading-tight tracking-tight text-foreground">
              How an answer is filed
            </h2>
            <Link
              href="/app/onboarding"
              className="mt-3 inline-flex min-h-10 items-center text-[0.9375rem] text-aurora-sage underline underline-offset-4 hover:text-foreground"
            >
              Go to your questions
            </Link>
            <p className="mt-8 hidden max-w-[26ch] text-[0.9375rem] leading-[1.5] text-muted-foreground md:block">
              The question, the progress it feeds, and the fact it leaves behind. Real controls from this app.
            </p>
          </div>

          <div className="flex flex-col items-stretch gap-4 md:col-span-9 md:flex-row md:items-end">
            <div data-ui className="w-full rounded-2xl border border-border bg-surface-2 p-5 md:w-[38%]">
              <p className="text-[0.9375rem] font-medium leading-snug text-foreground">{specQuestion.prompt}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                {specQuestion.suggestedOptions.slice(0, 3).map((option, i) => (
                  <span
                    key={option}
                    className={`rounded-xl border px-2.5 py-1.5 text-[0.8125rem] ${
                      i === 0
                        ? "border-aurora-sage/50 bg-surface-brand text-white"
                        : "border-border bg-surface-1 text-muted-foreground"
                    }`}
                  >
                    {option}
                  </span>
                ))}
              </div>
              <p className="mt-4 text-[0.8125rem] text-subtle-foreground">{specQuestion.description}</p>
            </div>

            <div
              data-ui
              className="w-full rounded-2xl border border-aurora-sage/30 bg-surface-brand p-5 text-white md:min-h-[30vh] md:w-[34%]"
            >
              <p className="font-mono text-[0.7rem] uppercase tracking-wider text-aurora-sage">
                {DOMAIN_LABELS[specQuestion.targetDomain]}
              </p>
              <p className="mt-3 text-[1.0625rem] leading-snug text-white">
                Direct and concise · Action-oriented with clear next steps
              </p>
              <p className="mt-5 font-mono text-[0.7rem] text-white/75">
                source: onboarding · status: confirmed
              </p>
            </div>

            <div data-ui className="w-full rounded-2xl border border-border bg-surface-2 p-5 md:w-[28%]">
              <p className="font-mono text-[0.75rem] text-aurora-sage">
                {state ? `${state.progress.answeredCount} / ${TOTAL_QUESTIONS} ANSWERED` : `0 / ${TOTAL_QUESTIONS} ANSWERED`}
              </p>
              <div
                className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-surface-1"
                role="presentation"
              >
                <div
                  className="h-full rounded-full bg-aurora-forest transition-[width] duration-500"
                  style={{ width: `${state?.progress.percentComplete ?? 0}%` }}
                />
              </div>
              <p className="mt-4 text-[0.8125rem] leading-snug text-muted-foreground">
                First question: {firstQuestion.prompt}
              </p>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
