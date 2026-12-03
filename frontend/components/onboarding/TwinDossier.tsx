"use client";

import { motion, useReducedMotion } from "framer-motion";
import type { SavedAnswer } from "@/lib/api/milestone";
import { DOMAIN_LABELS, TOTAL_QUESTIONS, type OnboardingQuestionSpec } from "@/lib/onboarding/questions";

type TwinDossierProps = {
  questions: OnboardingQuestionSpec[];
  answers: SavedAnswer[];
  percent: number;
  status: string;
};

/**
 * Sticky live Twin dossier that builds itself as onboarding progresses.
 */
export function TwinDossier({ questions, answers, percent, status }: TwinDossierProps) {
  const reduce = useReducedMotion();
  const byKey = new Map(answers.map((a) => [a.questionKey, a]));
  const filed = questions
    .map((q) => ({ q, a: byKey.get(q.key) }))
    .filter((entry): entry is { q: OnboardingQuestionSpec; a: SavedAnswer } => Boolean(entry.a))
    .filter(({ a }) => !a.skipped)
    .filter(({ a }) => Boolean(a.structuredInterpretation?.combinedSummary));

  return (
    <aside
      data-ui
      aria-label="Your Twin so far"
      className="rounded-2xl border border-border bg-surface-1 p-5 sm:p-6 md:sticky md:top-8"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="font-display text-[1.0625rem] font-semibold tracking-tight text-foreground">
          Your Twin so far
        </h2>
        <span className="font-mono text-[0.75rem] tabular-nums text-aurora-sage">
          {filed.length} / {TOTAL_QUESTIONS}
        </span>
      </div>

      <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-surface-2" role="presentation">
        <div
          className="h-full rounded-full bg-aurora-forest transition-[width] duration-500"
          style={{ width: `${percent}%` }}
        />
      </div>

      {filed.length === 0 ? (
        <p className="mt-5 text-[0.9375rem] leading-relaxed text-muted-foreground">
          Nothing filed yet. Your first answer becomes the first fact this panel keeps.
        </p>
      ) : (
        <ol className="mt-5 space-y-3">
          {filed.map(({ q, a }, i) => (
            <motion.li
              key={q.key}
              initial={reduce ? false : { opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1], delay: Math.min(i, 3) * 0.03 }}
              className="rounded-xl border border-border bg-surface-2 p-3.5"
            >
              <p className="font-mono text-[0.6875rem] uppercase tracking-wider text-aurora-sage">
                {DOMAIN_LABELS[q.targetDomain]}
              </p>
              <p className="mt-1 text-[0.9rem] leading-snug text-foreground">
                {a.structuredInterpretation?.combinedSummary}
              </p>
              <p className="mt-1.5 font-mono text-[0.6875rem] text-subtle-foreground">source: onboarding</p>
            </motion.li>
          ))}
        </ol>
      )}

      <p className="mt-6 text-[0.8125rem] leading-snug text-subtle-foreground">
        {status === "completed"
          ? "Onboarding complete. These facts are on your profile."
          : "Filed the moment you continue. Nothing is sent anywhere."}
      </p>
    </aside>
  );
}
