"use client";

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
  const { session } = useSession();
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
    api.getOnboardingState(session).then((s) => {
      if (cancelled) return;
      setState(s);
      const firstUnanswered = s.questions.findIndex((q) => !s.answers.some((a) => a.questionKey === q.key));
      const start = firstUnanswered === -1 ? s.questions.length - 1 : firstUnanswered;
      setIndex(Math.max(0, start));
      const initial = answerText(s, s.questions[Math.max(0, start)].key);
      setSelected(initial.selected);
      setText(initial.text);
    });
    return () => {
      cancelled = true;
    };
  }, [session]);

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
      await api.saveOnboardingAnswers(session, [
        kind === "skip"
          ? { questionKey: question.key, skipped: true }
          : { questionKey: question.key, text: trimmed, selectedOptions: selected },
      ]);

      if (kind === "save") {
        const refreshed = await api.getOnboardingState(session);
        setState(refreshed);
        setFromReview(false);
        return;
      }

      if (isLast) {
        await api.completeOnboarding(session, { allowPartial: false });
        const refreshed = await api.getOnboardingState(session);
        setState(refreshed);
        setFromReview(false);
        return;
      }

      const next = index + 1;
      setIndex(next);
      const draft = answerText(state, state.questions[next].key);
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
      <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] py-24 text-[0.9375rem] text-aurora-muted">
        Loading your questions…
      </div>
    );
  }

  /* -------------------------------------------------------------- */
  /* Completed: the lead sentence, one action, then all ten answers */
  /* -------------------------------------------------------------- */
  if (review) {
    return (
      <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] pb-[var(--section-y)] pt-16">
        <div className="max-w-[34ch]">
          <p className="text-[1.375rem] leading-[1.35] text-aurora-ink">
            Your Twin knows you now. These ten answers built it.
          </p>
          <div className="mt-6 flex flex-wrap items-center gap-5">
            <Button asChild size="lg" className="h-11 px-5 text-base">
              <Link href="/app/twin">See what your Twin knows</Link>
            </Button>
            <button
              type="button"
              onClick={() => {
                setIndex(0);
                setFromReview(true);
                loadDraft(0);
              }}
              className="text-[0.9375rem] text-aurora-muted underline underline-offset-4 transition-colors hover:text-aurora-ink"
            >
              Change an answer
            </button>
          </div>
        </div>

        <h2 className="mt-24 text-[1.5rem] font-medium tracking-tight">Every answer</h2>
        <ol className="mt-8 max-w-[52rem] space-y-8">
          {state.questions.map((q) => {
            const saved = state.answers.find((a) => a.questionKey === q.key);
            const value = saved?.structuredInterpretation?.combinedSummary || "Skipped";
            return (
              <li key={q.key} className="grid gap-2 md:grid-cols-[1fr_auto] md:items-start md:gap-6">
                <div>
                  <p className="text-[1.0625rem] font-medium leading-snug">{q.prompt}</p>
                  <p className="mt-1.5 text-[1rem] leading-relaxed text-aurora-muted">{value}</p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const i = state.questions.findIndex((x) => x.key === q.key);
                    setIndex(i);
                    setFromReview(true);
                    loadDraft(i);
                  }}
                  className="justify-self-start rounded-md px-2 py-1.5 text-[0.9375rem] text-aurora-muted transition-colors hover:text-aurora-ink md:justify-self-end"
                >
                  Change
                </button>
              </li>
            );
          })}
        </ol>
      </div>
    );
  }

  /* -------------------------------------------------------------- */
  /* The interview: question upper-left, the fragment, the dossier   */
  /* -------------------------------------------------------------- */
  const answered = state.progress.answeredCount;

  return (
    <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] pb-[var(--section-y)] pt-8 md:pt-12">
      {/* Phone keeps the progress where the thumb can see it. */}
      <p className="mb-6 text-[0.875rem] tabular-nums text-aurora-muted md:hidden">
        {answered} of {TOTAL_QUESTIONS} answered · {state.progress.percentComplete}%
      </p>

      <div className="grid gap-8 md:grid-cols-12 md:gap-6">
        {/* upper-left: the question as the headline */}
        <div className="md:col-span-4">
          <h1 className="text-[clamp(1.75rem,2.6vw,2.5rem)] font-medium leading-[1.1] tracking-[-0.02em]">
            {question.prompt}
          </h1>
          <p className="mt-4 max-w-[42ch] text-[1.0625rem] leading-relaxed text-aurora-muted">
            {question.description}
          </p>
          {!question.required && (
            <p className="mt-3 text-[0.875rem] text-aurora-muted">This one is optional.</p>
          )}

          {formError && (
            <p role="alert" className="mt-5 text-[0.9375rem] text-destructive">
              {formError}
            </p>
          )}

          <div className="mt-8 flex flex-wrap items-center gap-3">
            {fromReview ? (
              <>
                <Button
                  size="lg"
                  onClick={() => submit("save")}
                  disabled={pending}
                  className="h-11 px-5 text-base"
                >
                  {pending ? "Saving…" : "Save answer"}
                </Button>
                <button
                  type="button"
                  onClick={() => setFromReview(false)}
                  className="text-[0.9375rem] text-aurora-muted underline underline-offset-4 hover:text-aurora-ink"
                >
                  Back to all answers
                </button>
              </>
            ) : (
              <>
                <Button
                  size="lg"
                  onClick={() => submit("continue")}
                  disabled={pending}
                  className="h-11 px-5 text-base"
                >
                  {pending
                    ? "Filing…"
                    : isLast
                      ? "Complete onboarding"
                      : "Continue"}
                </Button>
                {index > 0 && (
                  <button
                    type="button"
                    onClick={goPrev}
                    disabled={pending}
                    className="text-[0.9375rem] text-aurora-muted underline underline-offset-4 hover:text-aurora-ink disabled:opacity-50"
                  >
                    Back
                  </button>
                )}
                {!question.required && (
                  <button
                    type="button"
                    onClick={() => submit("skip")}
                    disabled={pending}
                    className="text-[0.9375rem] text-aurora-muted underline underline-offset-4 hover:text-aurora-ink disabled:opacity-50"
                  >
                    Skip this one
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {/* the working fragment at true size */}
        <div className="md:col-span-5">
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

          {/* Plain list of what is already filed, present without any motion. */}
          <div className="mt-6 md:hidden">
            <TwinDossier
              questions={state.questions}
              answers={state.answers}
              percent={state.progress.percentComplete}
              status={state.progress.onboardingStatus}
            />
          </div>
        </div>

        {/* the pinned dossier */}
        <div className="hidden md:col-span-3 md:block">
          <TwinDossier
            questions={state.questions}
            answers={state.answers}
            percent={state.progress.percentComplete}
            status={state.progress.onboardingStatus}
          />
        </div>
      </div>

      {!fromReview && !isLast && (
        <p className="mt-12 text-[0.875rem] text-aurora-muted">
          {DOMAIN_LABELS[question.targetDomain]} will hold this answer. Next:{" "}
          {state.questions[index + 1].prompt}
        </p>
      )}
    </div>
  );
}
