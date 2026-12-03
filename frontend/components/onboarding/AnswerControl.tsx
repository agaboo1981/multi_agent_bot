"use client";

import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { OnboardingQuestionSpec } from "@/lib/onboarding/questions";

type AnswerControlProps = {
  question: OnboardingQuestionSpec;
  selected: string[];
  text: string;
  error?: string;
  onChange: (next: { selected: string[]; text: string }) => void;
};

/**
 * The working fragment: tactile option pills and free-text input inside a Grok obsidian card.
 */
export function AnswerControl({ question, selected, text, error, onChange }: AnswerControlProps) {
  function toggle(option: string) {
    const exists = selected.includes(option);
    if (question.allowMultiple) {
      onChange({ selected: exists ? selected.filter((o) => o !== option) : [...selected, option], text });
    } else {
      onChange({ selected: exists ? [] : [option], text });
    }
  }

  return (
    <div data-ui className="rounded-2xl border border-border-strong bg-surface-2 p-5 sm:p-6">
      {question.suggestedOptions.length > 0 && (
        <div className="space-y-3">
          <Label className="font-mono text-[0.75rem] uppercase tracking-wider text-aurora-sage">
            {question.allowMultiple ? "Pick all that fit" : "Pick one"}
          </Label>
          <div className="flex flex-wrap gap-2.5">
            {question.suggestedOptions.map((option) => {
              const active = selected.includes(option);
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggle(option)}
                  className={`min-h-11 cursor-pointer rounded-xl border px-3.5 py-2 text-left text-[0.9rem] transition-colors ${
                    active
                      ? "border-aurora-sage/60 bg-surface-brand text-white shadow-[0_0_20px_-8px_rgba(155,199,159,0.6)]"
                      : "border-border bg-surface-1 text-foreground hover:border-border-strong hover:bg-surface-3"
                  }`}
                >
                  {option}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {question.allowFreeText && (
        <div className={question.suggestedOptions.length > 0 ? "mt-6 space-y-2.5" : "space-y-2.5"}>
          <Label htmlFor={`answer-${question.key}`} className="font-mono text-[0.75rem] uppercase tracking-wider text-aurora-sage">
            {question.suggestedOptions.length > 0 ? "In your own words" : "Your answer"}
          </Label>
          <Textarea
            id={`answer-${question.key}`}
            value={text}
            onChange={(e) => onChange({ selected, text: e.target.value })}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${question.key}-error` : undefined}
            placeholder={
              question.suggestedOptions.length > 0
                ? "Add anything the options above missed."
                : "Write as much as you like."
            }
            className="min-h-[8rem] w-full resize-y rounded-xl border border-input bg-background px-3.5 py-3 text-base leading-relaxed"
          />
        </div>
      )}

      {error && (
        <p id={`${question.key}-error`} role="alert" className="mt-3 text-[0.875rem] text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
