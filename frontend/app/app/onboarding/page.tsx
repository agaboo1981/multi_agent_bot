"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { useSession } from "@/components/app/SessionProvider";
import { AnswerControl } from "@/components/onboarding/AnswerControl";
import { TwinDossier } from "@/components/onboarding/TwinDossier";
import { api, type ApiError, type OnboardingState } from "@/lib/api/milestone";
import { DOMAIN_LABELS, TOTAL_QUESTIONS } from "@/lib/onboarding/questions";

function answerText(
  state: OnboardingState,
  key: string
): { selected: string[]; text: string } {
  const saved = state.answers.find((a) => a.questionKey === key);
  return {
    selected: saved?.rawAnswer.selectedOptions ?? [],
    text: saved?.rawAnswer.text ?? "",
  };
}

export default function OnboardingPage() {
  const { session, getToken } = useSession();
  const [state, setState] = useState<OnboardingState | null>(null);
  const [index, setIndex] = useState(0);
  const [fromReview, setFromReview] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const completed = state?.progress.onboardingStatus === "completed";
  const review = completed && !fromReview;

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    api
      .getOnboardingState(getToken, session.workspace.id)
      .then((s) => {
        if (cancelled) return;
        setState(s);
        const firstUnanswered = s.questions.findIndex(
          (q) => !s.answers.some((a) => a.questionKey === q.key)
        );
        const start = firstUnanswered === -1 ? s.questions.length - 1 : firstUnanswered;
        setIndex(Math.max(0, start));
        const initial = answerText(s, s.questions[Math.max(0, start)].key);
        setSelected(initial.selected);
        setText(initial.text);
      })
      .catch((err: ApiError) => {
        if (!cancelled) setFormError(err.message ?? "Unable to load onboarding questions.");
      });
    return () => {
      cancelled = true;
    };
  }, [session, getToken]);

  const question = state?.questions[index];
  const isLast = index === TOTAL_QUESTIONS - 1;

  function loadDraft(i: number) {
    if (!state) return;
    const draft = answerText(state, state.questions[i].key);
    setSelected(draft.selected);
    setText(draft.text);
    setError(null);
    setFormError(null);
  }

  function goPrev() {
    const prev = Math.max(index - 1, 0);
    setIndex(prev);
    loadDraft(prev);
  }

  async function submit(kind: "continue" | "save" | "skip") {
    if (!session || !state || !question) return;
    const trimmed = text.trim();
    const hasSelection = selected.length > 0;

    if (kind !== "skip" && !hasSelection && !trimmed) {
      setError(
        question.required
          ? "Add an answer to continue."
          : "Add an answer, or skip this one."
      );
      return;
    }

    setPending(true);
    setFormError(null);
    try {
      const updated = await api.saveOnboardingAnswers(
        getToken,
        [
          kind === "skip"
            ? { questionKey: question.key, skipped: true }
            : { questionKey: question.key, text: trimmed, selectedOptions: selected },
        ],
        session.workspace.id
      );

      if (kind === "save") {
        setState(updated);
        setFromReview(false);
        return;
      }

      if (isLast) {
        await api.completeOnboarding(getToken, { allowPartial: false }, session.workspace.id);
        const refreshed = await api.getOnboardingState(getToken, session.workspace.id);
        setState(refreshed);
        setFromReview(false);
        return;
      }

      const next = index + 1;
      setState(updated);
      setIndex(next);
      const draft = answerText(updated, updated.questions[next].key);
      setSelected(draft.selected);
      setText(draft.text);
      setError(null);
    } catch (err) {
      const apiErr = err as ApiError;
      setFormError(apiErr.message ?? "Something went wrong. Try again.");
    } finally {
      setPending(false);
    }
  }

  if (!state || !question) {
    return (
      <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] py-24 text-[0.9375rem] text-muted-foreground">
        {formError ? (
          <p role="alert" className="text-destructive">
            {formError}
          </p>
        ) : (
          "Loading your questions…"
        )}
      </div>
    );
  }

  if (review) {
    return (
      <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] pb-[var(--section-y)] pt-10 md:pt-14">
        <div className="rounded-2xl border border-border-strong bg-surface-2 p-6 sm:p-8">
          <span className="font-mono text-[0.75rem] uppercase tracking-wider text-aurora-sage">
            ONBOARDING COMPLETE
          </span>
          <h1 className="mt-3 max-w-[30ch] font-display text-[1.65rem] font-semibold leading-[1.25] text-foreground">
            Your Twin knows you now. These ten answers built it.
          </h1>
          <div className="mt-6 flex flex-wrap items-center gap-4">
            <Button asChild size="lg" className="px-6 text-base">
              <Link href="/app/twin">See what your Twin knows</Link>
            </Button>
            <Button asChild variant="brand" size="lg" className="px-6 text-base">
              <Link href="/app/twin/chat">Talk to your Twin</Link>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => {
                setIndex(0);
                setFromReview(true);
                loadDraft(0);
              }}
            >
              Change an answer
            </Button>
          </div>
        </div>

        <h2 className="mt-12 font-display text-[1.35rem] font-semibold tracking-tight text-foreground">
          Every answer
        </h2>
        <ol className="mt-5 grid gap-4 md:grid-cols-2">
          {state.questions.map((q, idx) => {
            const saved = state.answers.find((a) => a.questionKey === q.key);
            const value = saved?.structuredInterpretation?.combinedSummary || "Skipped";
            return (
              <li
                key={q.key}
                className="flex flex-col justify-between gap-4 rounded-2xl border border-border bg-surface-2 p-5"
              >
                <div>
                  <span className="font-mono text-[0.6875rem] uppercase tracking-wider text-aurora-sage">
                    {String(idx + 1).padStart(2, "0")} · {DOMAIN_LABELS[q.targetDomain]}
                  </span>
                  <p className="mt-2 text-[1rem] font-medium leading-snug text-foreground">{q.prompt}</p>
                  <p className="mt-1.5 text-[0.9375rem] leading-relaxed text-muted-foreground">{value}</p>
                </div>
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      const i = state.questions.findIndex((x) => x.key === q.key);
                      setIndex(i);
                      setFromReview(true);
                      loadDraft(i);
                    }}
                    className="inline-flex min-h-10 cursor-pointer items-center rounded-full border border-border bg-surface-1 px-3.5 text-[0.875rem] text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground"
                  >
                    Change
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    );
  }

  const answered = state.progress.answeredCount;
  const stepLabel = `QUESTION ${String(index + 1).padStart(2, "0")} / ${TOTAL_QUESTIONS}`;

  return (
    <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] pb-16 pt-8 md:pt-12">
      <p className="mb-5 font-mono text-[0.75rem] tabular-nums text-aurora-sage md:hidden">
        {answered} / {TOTAL_QUESTIONS} ANSWERED · {state.progress.percentComplete}%
      </p>

      <div className="grid gap-8 md:grid-cols-12 md:gap-6">
        <div className="md:col-span-8">
          <div className="mb-6 rounded-2xl border border-border bg-surface-1 p-6 sm:p-7">
            <div className="flex items-center gap-3">
              <span className="inline-flex size-8 items-center justify-center rounded-xl border border-border bg-surface-brand">
                <Image src="/assets/noa-logo.png" alt="" width={20} height={20} className="size-5 object-contain" />
              </span>
              <span className="font-mono text-[0.75rem] uppercase tracking-wider text-aurora-sage">
                {stepLabel} · {DOMAIN_LABELS[question.targetDomain]}
              </span>
            </div>

            <h1 className="mt-4 font-display text-[clamp(1.65rem,2.4vw,2.35rem)] font-semibold leading-[1.12] tracking-[-0.02em] text-foreground">
              {question.prompt}
            </h1>
            <p className="mt-3 max-w-[48ch] text-[1.02rem] leading-relaxed text-muted-foreground">
              {question.description}
            </p>
            {!question.required && (
              <p className="mt-2.5 font-mono text-[0.75rem] text-subtle-foreground">OPTIONAL QUESTION</p>
            )}
          </div>

          <AnswerControl
            question={question}
            selected={selected}
            text={text}
            error={error ?? undefined}
            onChange={(next) => {
              setSelected(next.selected);
              setText(next.text);
              if (error) setError(null);
            }}
          />

          {formError && (
            <p role="alert" className="mt-4 text-[0.9375rem] text-destructive">
              {formError}
            </p>
          )}

          <div className="mt-6 flex flex-wrap items-center gap-3">
            {fromReview ? (
              <>
                <Button
                  size="lg"
                  onClick={() => submit("save")}
                  disabled={pending}
                  className="px-6 text-base"
                >
                  {pending ? "Saving…" : "Save answer"}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="lg"
                  onClick={() => setFromReview(false)}
                >
                  Back to all answers
                </Button>
              </>
            ) : (
              <>
                <Button
                  size="lg"
                  onClick={() => submit("continue")}
                  disabled={pending}
                  className="px-6 text-base"
                >
                  {pending
                    ? "Filing…"
                    : isLast
                      ? "Complete onboarding"
                      : "Continue"}
                </Button>
                {index > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    onClick={goPrev}
                    disabled={pending}
                  >
                    Back
                  </Button>
                )}
                {!question.required && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="lg"
                    onClick={() => submit("skip")}
                    disabled={pending}
                  >
                    Skip this one
                  </Button>
                )}
              </>
            )}
          </div>

          {!fromReview && !isLast && (
            <p className="mt-8 text-[0.875rem] text-subtle-foreground">
              {DOMAIN_LABELS[question.targetDomain]} will hold this answer. Next:{" "}
              {state.questions[index + 1].prompt}
            </p>
          )}

          <div className="mt-8 md:hidden">
            <TwinDossier
              questions={state.questions}
              answers={state.answers}
              percent={state.progress.percentComplete}
              status={state.progress.onboardingStatus}
            />
          </div>
        </div>

        <div className="hidden md:col-span-4 md:block">
          <TwinDossier
            questions={state.questions}
            answers={state.answers}
            percent={state.progress.percentComplete}
            status={state.progress.onboardingStatus}
          />
        </div>
      </div>
    </div>
  );
}
