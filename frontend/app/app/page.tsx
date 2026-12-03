"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { useSession } from "@/components/app/SessionProvider";
import {
  api,
  type OnboardingState,
  type ProfileDomains,
} from "@/lib/api/milestone";
import { DOMAIN_LABELS, ONBOARDING_V1_QUESTIONS, TOTAL_QUESTIONS } from "@/lib/onboarding/questions";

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
  const { session } = useSession();
  const [state, setState] = useState<OnboardingState | null>(null);
  const [domains, setDomains] = useState<ProfileDomains | null>(null);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    api.getOnboardingState(session).then((s) => !cancelled && setState(s));
    api.getProfile(session).then((p) => !cancelled && setDomains(p.domains));
    return () => {
      cancelled = true;
    };
  }, [session]);

  const status = state?.progress.onboardingStatus ?? "not_started";
  const finished = status === "completed";
  const firstQuestion = ONBOARDING_V1_QUESTIONS[0];
  const specQuestion = ONBOARDING_V1_QUESTIONS[8];
  const factCount = domains ? Object.values(domains).flat().length : 0;

  const lead = !session
    ? ""
    : status === "not_started"
      ? `Welcome back, ${session.displayName}. Your Twin has not been introduced yet , ten short questions change that.`
      : finished
        ? `Welcome back, ${session.displayName}. Your Twin is built: ${spelled(
            state?.progress.answeredCount ?? 0
          )} answers, filed by what they mean.`
        : `Welcome back, ${session.displayName}. Your Twin has ${
            state?.progress.answeredCount ?? 0
          } of ${TOTAL_QUESTIONS} answers so far. The rest takes four minutes.`;

  return (
    <>
      {/* intro , "Lead line over four columns" */}
      <section className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] pb-[96px] pt-[72px] md:pt-[96px]">
        <h1 className="max-w-[24ch] text-[clamp(1.375rem,2.2vw,2rem)] font-normal leading-[1.2] tracking-[-0.01em]">
          {lead}
        </h1>

        <div className="mt-[72px] grid gap-x-6 gap-y-10 text-[0.9375rem] leading-[1.45] md:grid-cols-4">
          <div>
            <p className="text-aurora-muted">
              <strong className="font-semibold text-aurora-ink">Your account. </strong>
              {session?.displayName}, {session?.email}. Signed in as {session?.role} of one
              workspace on this device.
            </p>
          </div>
          <div>
            <p className="text-aurora-muted">
              <strong className="font-semibold text-aurora-ink">Your Twin. </strong>
              {statusSentence(state)}
              {factCount > 0 && ` ${spelled(factCount)} facts are on file.`}
            </p>
          </div>
          <div>
            <p className="text-aurora-muted">
              <strong className="font-semibold text-aurora-ink">Your workspace. </strong>
              {session?.workspace.name}, created with your account. Everything your Twin learns
              is filed inside it.
            </p>
          </div>
          <div>
            <p className="text-aurora-muted">
              <strong className="font-semibold text-aurora-ink">What happens next. </strong>
              {finished
                ? "Read what your Twin knows, or add to it whenever something changes."
                : "Answer the questions one at a time. Each answer is filed the moment you send it."}
            </p>
            <Button asChild size="lg" className="mt-5 h-11 px-5 text-base">
              <Link href={finished ? "/app/twin" : "/app/onboarding"}>
                {finished ? "See what your Twin knows" : status === "in_progress" ? "Resume onboarding" : "Start onboarding"}
              </Link>
            </Button>
          </div>
        </div>
      </section>

      {/* showcase , "Frame run, one lifted": three fragments of the product */}
      <section className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] pb-[var(--section-y)]">
        <div className="grid gap-6 md:grid-cols-12">
          <div className="md:col-span-3">
            <h2 className="text-[1.5rem] font-medium leading-tight tracking-tight">
              How an answer is filed
            </h2>
            <Link
              href="/app/onboarding"
              className="mt-3 inline-block text-[0.9375rem] text-aurora-ink underline underline-offset-4"
            >
              Go to your questions
            </Link>
            <p className="mt-16 hidden max-w-[26ch] text-[0.9375rem] leading-[1.45] text-aurora-muted md:block">
              The question, the progress it feeds, and the fact it leaves behind. Real controls from
              this app, at their own size.
            </p>
          </div>

          <div className="flex flex-col items-stretch gap-4 md:col-span-9 md:flex-row md:items-end">
            {/* frame 1: the question control */}
            <div data-ui className="w-full rounded-[4px] bg-aurora-surface p-5 md:w-[38%]">
              <p className="text-[0.9375rem] font-medium leading-snug">{specQuestion.prompt}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                {specQuestion.suggestedOptions.slice(0, 3).map((option, i) => (
                  <span
                    key={option}
                    className={`rounded-md border px-2.5 py-1.5 text-[0.8125rem] ${
                      i === 0
                        ? "border-aurora-forest bg-aurora-forest text-white"
                        : "border-border text-aurora-muted"
                    }`}
                  >
                    {option}
                  </span>
                ))}
              </div>
              <p className="mt-4 text-[0.8125rem] text-aurora-muted">{specQuestion.description}</p>
            </div>

            {/* frame 2: the lifted one , the filing slip */}
            <div
              data-ui
              className="w-full rounded-[4px] bg-aurora-forest p-5 text-white md:w-[34%] md:min-h-[36vh]"
            >
              <p className="text-[0.8125rem] text-white/80">{DOMAIN_LABELS[specQuestion.targetDomain]}</p>
              <p className="mt-2 text-[1.0625rem] leading-snug">
                Direct and concise , Action-oriented with clear next steps
              </p>
              <p className="mt-4 text-[0.8125rem] text-white/80">
                source: onboarding · status: confirmed
              </p>
            </div>

            {/* frame 3: progress */}
            <div data-ui className="w-full rounded-[4px] bg-aurora-surface p-5 md:w-[28%]">
              <p className="text-[0.8125rem] text-aurora-muted">
                {state ? `${state.progress.answeredCount} of ${TOTAL_QUESTIONS} answered` : `0 of ${TOTAL_QUESTIONS} answered`}
              </p>
              <div
                className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-aurora-obsidian/40"
                role="presentation"
              >
                <div
                  className="h-full rounded-full bg-aurora-forest transition-[width] duration-500"
                  style={{ width: `${state?.progress.percentComplete ?? 0}%` }}
                />
              </div>
              <p className="mt-4 text-[0.8125rem] leading-snug text-aurora-muted">
                First question: {firstQuestion.prompt}
              </p>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
