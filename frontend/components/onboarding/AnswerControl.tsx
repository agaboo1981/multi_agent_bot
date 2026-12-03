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
 * The working fragment: real controls at their true size, with the question's
 * own suggested options as toggles and the free-text field beneath.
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
    <div data-ui className="rounded-[4px] bg-aurora-surface p-5 md:p-6">
      {question.suggestedOptions.length > 0 && (
        <div className="space-y-2.5">
          <Label className="text-[0.875rem] text-aurora-muted">
            {question.allowMultiple ? "Pick all that fit" : "Pick one"}
          </Label>
          <div className="flex flex-wrap gap-2">
            {question.suggestedOptions.map((option) => {
              const active = selected.includes(option);
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggle(option)}
                  className={`rounded-[6px] border px-3 py-2 text-left text-[0.875rem] transition-colors ${
                    active
                      ? "border-aurora-forest bg-aurora-forest text-white"
                      : "border-border bg-background text-aurora-ink hover:border-aurora-forest hover:bg-aurora-surface-2"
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
        <div className="mt-5 space-y-2.5">
          <Label htmlFor={`answer-${question.key}`} className="text-[0.875rem] text-aurora-muted">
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
            className="min-h-[7.5rem] w-full resize-y rounded-[6px] border border-input bg-background px-3 py-2.5 text-base leading-relaxed"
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
