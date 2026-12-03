import type { PrismaClient, ProfileDomain } from "@prisma/client";
import type { AuthContext } from "../auth/auth.guard.js";
import { AppError } from "../../shared/errors.js";
import { containsSensitiveCredential } from "../../shared/secret-guard.js";
import {
  ensureActiveOnboardingVersion,
  parseQuestionsFromVersion,
  type OnboardingQuestionSpec,
} from "./questions.v1.js";
import { upsertConfirmedFact } from "../profile/profile.service.js";

export interface RawAnswerInput {
  questionKey: string;
  text?: string;
  selectedOptions?: string[];
  skipped?: boolean;
}

export interface StructuredAnswerInterpretation {
  questionKey: string;
  domain: ProfileDomain;
  factKey: string;
  selectedOptions: string[];
  freeText: string;
  combinedSummary: string;
  keywords: string[];
  skipped: boolean;
}

function buildStructuredInterpretation(
  spec: OnboardingQuestionSpec,
  input: RawAnswerInput
): StructuredAnswerInterpretation {
  const selectedOptions = (input.selectedOptions ?? []).map((s) => s.trim()).filter(Boolean);
  const freeText = (input.text ?? "").trim();
  const skipped = Boolean(input.skipped);

  if (skipped) {
    return {
      questionKey: spec.key,
      domain: spec.targetDomain,
      factKey: spec.targetFactKey,
      selectedOptions: [],
      freeText: "",
      combinedSummary: "",
      keywords: [],
      skipped: true,
    };
  }

  const parts: string[] = [];
  if (selectedOptions.length > 0) {
    parts.push(selectedOptions.join(", "));
  }
  if (freeText) {
    parts.push(freeText);
  }
  const combinedSummary = parts.join(" — ");

  const tokens = combinedSummary
    .toLowerCase()
    .split(/[^a-z0-9_+-]+/)
    .filter((w) => w.length >= 3);
  const keywords = Array.from(new Set(tokens)).slice(0, 16);

  return {
    questionKey: spec.key,
    domain: spec.targetDomain,
    factKey: spec.targetFactKey,
    selectedOptions,
    freeText,
    combinedSummary,
    keywords,
    skipped: false,
  };
}

export async function getOnboardingState(prisma: PrismaClient, auth: AuthContext) {
  const version = await ensureActiveOnboardingVersion(prisma);
  const questions = parseQuestionsFromVersion(version);

  const [profile, answers] = await Promise.all([
    prisma.userProfile.findUnique({ where: { userId: auth.userId } }),
    prisma.onboardingAnswer.findMany({
      where: {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        onboardingVersionId: version.id,
      },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  const progress = computeProgress(questions, answers, profile?.onboardingStatus ?? "not_started");

  return {
    version: version.version,
    title: version.title,
    description: version.description,
    questions,
    answers: answers.map((a) => ({
      id: a.id,
      questionKey: a.questionKey,
      rawAnswer: a.rawAnswerJson,
      structuredInterpretation: a.structuredInterpretationJson,
      skipped: a.skipped,
      updatedAt: a.updatedAt.toISOString(),
    })),
    progress,
  };
}

function computeProgress(
  questions: OnboardingQuestionSpec[],
  answers: Array<{ questionKey: string; skipped: boolean }>,
  onboardingStatus: string
) {
  const byKey = new Map(answers.map((a) => [a.questionKey, a]));
  const totalQuestions = questions.length;
  let answeredCount = 0;
  let skippedCount = 0;
  const missingRequiredKeys: string[] = [];

  for (const q of questions) {
    const ans = byKey.get(q.key);
    if (!ans) {
      if (q.required) missingRequiredKeys.push(q.key);
      continue;
    }
    if (ans.skipped) {
      skippedCount += 1;
      if (q.required) missingRequiredKeys.push(q.key);
    } else {
      answeredCount += 1;
    }
  }

  const completedUnits = answeredCount + skippedCount;
  const percentComplete =
    totalQuestions === 0 ? 100 : Math.round((completedUnits / totalQuestions) * 100);

  return {
    onboardingStatus,
    totalQuestions,
    answeredCount,
    skippedCount,
    remainingCount: Math.max(0, totalQuestions - completedUnits),
    missingRequiredKeys,
    percentComplete,
  };
}

export async function getOnboardingProgress(prisma: PrismaClient, auth: AuthContext) {
  const state = await getOnboardingState(prisma, auth);
  return { version: state.version, ...state.progress };
}

export async function saveOnboardingAnswers(
  prisma: PrismaClient,
  auth: AuthContext,
  inputs: RawAnswerInput[]
) {
  const version = await ensureActiveOnboardingVersion(prisma);
  const questions = parseQuestionsFromVersion(version);
  const specMap = new Map(questions.map((q) => [q.key, q]));

  const validatedPairs: Array<{
    spec: OnboardingQuestionSpec;
    rawAnswer: Record<string, unknown>;
    interpreted: StructuredAnswerInterpretation;
    skipped: boolean;
  }> = [];

  for (const item of inputs) {
    const spec = specMap.get(item.questionKey);
    if (!spec) {
      throw new AppError(
        400,
        "invalid_question_key",
        `Unknown onboarding question key: '${item.questionKey}'.`
      );
    }

    const skipped = Boolean(item.skipped);
    if (skipped && spec.required) {
      throw new AppError(
        400,
        "required_question_cannot_be_skipped",
        `Question '${spec.key}' is required and cannot be skipped.`
      );
    }

    const selected = (item.selectedOptions ?? []).map((s) => s.trim()).filter(Boolean);
    const text = (item.text ?? "").trim();

    if (!skipped && selected.length === 0 && !text) {
      throw new AppError(
        400,
        "empty_answer",
        `Answer for '${spec.key}' must include text, selectedOptions, or skipped=true.`
      );
    }

    if (text && containsSensitiveCredential(text)) {
      throw new AppError(
        400,
        "sensitive_credential_rejected",
        "Onboarding answers must not contain raw passwords, API keys, or authentication tokens."
      );
    }

    const interpreted = buildStructuredInterpretation(spec, item);
    validatedPairs.push({
      spec,
      rawAnswer: {
        questionKey: spec.key,
        text: item.text ?? "",
        selectedOptions: item.selectedOptions ?? [],
        skipped,
      },
      interpreted,
      skipped,
    });
  }

  await prisma.$transaction(async (tx) => {
    for (const entry of validatedPairs) {
      await tx.onboardingAnswer.upsert({
        where: {
          userId_onboardingVersionId_questionKey: {
            userId: auth.userId,
            onboardingVersionId: version.id,
            questionKey: entry.spec.key,
          },
        },
        update: {
          rawAnswerJson: entry.rawAnswer as object,
          structuredInterpretationJson: entry.interpreted as unknown as object,
          skipped: entry.skipped,
        },
        create: {
          userId: auth.userId,
          workspaceId: auth.workspaceId,
          onboardingVersionId: version.id,
          questionKey: entry.spec.key,
          rawAnswerJson: entry.rawAnswer as object,
          structuredInterpretationJson: entry.interpreted as unknown as object,
          skipped: entry.skipped,
        },
      });
    }

    const currentProfile = await tx.userProfile.findUnique({
      where: { userId: auth.userId },
    });
    if (currentProfile && currentProfile.onboardingStatus === "not_started") {
      await tx.userProfile.update({
        where: { userId: auth.userId },
        data: {
          onboardingStatus: "in_progress",
          onboardingVersionId: version.id,
        },
      });
    }
  });

  return getOnboardingState(prisma, auth);
}

export async function completeOnboarding(
  prisma: PrismaClient,
  auth: AuthContext,
  options: { allowPartial?: boolean } = {}
) {
  const version = await ensureActiveOnboardingVersion(prisma);
  const questions = parseQuestionsFromVersion(version);
  const specMap = new Map(questions.map((q) => [q.key, q]));

  const answers = await prisma.onboardingAnswer.findMany({
    where: {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      onboardingVersionId: version.id,
    },
  });

  const progress = computeProgress(questions, answers, "in_progress");
  if (!options.allowPartial && progress.missingRequiredKeys.length > 0) {
    throw new AppError(
      400,
      "onboarding_incomplete",
      `Required onboarding questions unanswered: ${progress.missingRequiredKeys.join(", ")}`
    );
  }

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    for (const ans of answers) {
      if (ans.skipped) continue;
      const spec = specMap.get(ans.questionKey);
      if (!spec) continue;

      const interpreted = (ans.structuredInterpretationJson ?? {}) as Partial<StructuredAnswerInterpretation>;
      const value = (interpreted.combinedSummary || "").trim();
      if (!value) continue;

      await upsertConfirmedFact(tx, {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        domain: spec.targetDomain,
        key: spec.targetFactKey,
        value,
        source: "onboarding",
        sensitivity: spec.key === "consider_or_avoid" ? "medium" : "low",
        actor: "user_onboarding",
      });

      if (spec.key === "twin_help_areas" && Array.isArray(interpreted.selectedOptions) && interpreted.selectedOptions.length > 0) {
        await upsertConfirmedFact(tx, {
          userId: auth.userId,
          workspaceId: auth.workspaceId,
          domain: "interests",
          key: "focus_topics",
          value: interpreted.selectedOptions.join(", "),
          source: "onboarding",
          sensitivity: "low",
          actor: "user_onboarding",
        });
      }
    }

    await tx.userProfile.update({
      where: { userId: auth.userId },
      data: {
        onboardingStatus: "completed",
        onboardingVersionId: version.id,
        onboardingCompletedAt: now,
        summaryJson: {
          version: version.version,
          answeredCount: progress.answeredCount,
          skippedCount: progress.skippedCount,
          partial: progress.missingRequiredKeys.length > 0,
        },
      },
    });
  });

  return { version: version.version };
}
