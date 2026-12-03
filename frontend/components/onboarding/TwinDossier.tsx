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
 * The live thing: the dossier that fills itself while the interview runs.
 * Pinned (position: sticky) beside the questions , the signature move.
 * Plain fallback: the same slips as static rows if motion is reduced.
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
      className="rounded-[4px] bg-aurora-surface p-5 md:sticky md:top-24"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-[1.0625rem] font-medium tracking-tight">Your Twin so far</h2>
        <span className="text-[0.8125rem] tabular-nums text-aurora-muted">
          {filed.length} of {TOTAL_QUESTIONS}
        </span>
      </div>

      <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-aurora-obsidian/40" role="presentation">
        <div
          className="h-full rounded-full bg-aurora-forest transition-[width] duration-500"
          style={{ width: `${percent}%` }}
        />
      </div>

      {filed.length === 0 ? (
        <p className="mt-5 text-[0.9375rem] leading-relaxed text-aurora-muted">
          Nothing filed yet. Your first answer becomes the first fact this panel keeps.
        </p>
      ) : (
        <ol className="mt-5 space-y-4">
          {filed.map(({ q, a }, i) => (
            <motion.li
              key={q.key}
              initial={reduce ? false : { opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1], delay: Math.min(i, 3) * 0.03 }}
            >
              <p className="text-[0.8125rem] text-aurora-muted">{DOMAIN_LABELS[q.targetDomain]}</p>
              <p className="mt-1 text-[0.9375rem] leading-snug text-aurora-ink">
                {a.structuredInterpretation?.combinedSummary}
              </p>
              <p className="mt-1 text-[0.8125rem] text-aurora-muted">source: onboarding</p>
            </motion.li>
          ))}
        </ol>
      )}

      <p className="mt-6 text-[0.8125rem] leading-snug text-aurora-muted">
        {status === "completed"
          ? "Onboarding complete. These facts are on your profile."
          : "Filed the moment you continue. Nothing is sent anywhere."}
      </p>
    </aside>
  );
}
