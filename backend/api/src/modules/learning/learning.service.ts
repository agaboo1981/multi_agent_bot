import type { PrismaClient, ProfileDomain, ProfileFact, SensitivityLevel } from "@prisma/client";
import type { AuthContext } from "../auth/auth.guard.js";
import { upsertConfirmedFact } from "../profile/profile.service.js";
import { AppError } from "../../shared/errors.js";
import { containsSensitiveCredential } from "../../shared/secret-guard.js";

const OPT_OUT_PATTERNS = [
  /\b(don'?t|do\s+not|never)\s+(remember|save|store|record)\b/i,
  /\boff\s+the\s+record\b/i,
  /\bforget\s+(that|this|what\s+i\s+just\s+said)\b/i,
];

const PRIORITY_SHIFT_PATTERNS = [
  /\b(my\s+(top|main|new|current)\s+priority\s+(now\s+)?is|now\s+prioritizing|shifting\s+focus\s+to)\b/i,
];
const GOAL_PATTERNS = [
  /\b(my\s+(new\s+)?goal\s+is|i\s+am\s+trying\s+to\s+achieve|aiming\s+to)\b/i,
];
const CHALLENGE_PATTERNS = [
  /\b(i'?m\s+struggling\s+with|my\s+biggest\s+challenge\s+is|bottleneck\s+is|blocked\s+by)\b/i,
];
const COMM_PATTERNS = [
  /\b(from\s+now\s+on,?\s+please|keep\s+.*concise|prefer\s+.*format|explain\s+.*step-by-step)\b/i,
];
const TWIN_PREF_PATTERNS = [/\b(always\s+avoid|never\s+assume|act\s+as\s+my)\b/i];

const HIGH_SENSITIVITY_PATTERNS = [
  /\b(medical|diagnosis|chronic|medication|therapy|health\s+condition|doctor|hospital|pregnant)\b/i,
  /\b(bank\s+account|routing\s+number|credit\s+card|ssn|social\s+security|passport|tax\s+id|salary|net\s+worth)\b/i,
];

const CORE_GAP_DOMAINS: ReadonlyArray<{
  domain: ProfileDomain;
  key: string;
  question: string;
}> = [
  {
    domain: "goals",
    key: "immediate_priorities",
    question: "What are your top priorities right now so I can align my recommendations?",
  },
  {
    domain: "challenges",
    key: "active_challenges",
    question: "Are there any current challenges or bottlenecks I should keep in mind?",
  },
  {
    domain: "communication",
    key: "communication_style",
    question: "How should I adjust my tone or detail level when working with you?",
  },
  {
    domain: "twin_preferences",
    key: "twin_role",
    question: "What role would you most like me to play for your current work?",
  },
];

const STALE_FACT_DAYS = 30;
const MAX_CHECKIN_PROMPTS = 3;

export interface CheckInPromptItem {
  reason: "confirm_inferred" | "stale_fact" | "missing_gap";
  domain: ProfileDomain;
  key: string;
  factId: string | null;
  currentValue: string | null;
  question: string;
}

export interface CheckInResponseItem {
  factId?: string;
  domain: ProfileDomain;
  key: string;
  action: "confirm" | "update" | "dismiss";
  value?: string;
}

function detectNaturalUpdates(userMessage: string): Array<{
  domain: ProfileDomain;
  key: string;
  value: string;
  sensitivity: SensitivityLevel;
}> {
  const raw = (userMessage || "").trim();
  if (!raw || OPT_OUT_PATTERNS.some((p) => p.test(raw))) {
    return [];
  }

  const sentences = raw
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12);

  const updates: Array<{
    domain: ProfileDomain;
    key: string;
    value: string;
    sensitivity: SensitivityLevel;
  }> = [];
  const seenKeys = new Set<string>();

  for (const sentence of sentences) {
    if (containsSensitiveCredential(sentence)) {
      continue;
    }

    let target: { domain: ProfileDomain; key: string } | null = null;
    if (PRIORITY_SHIFT_PATTERNS.some((p) => p.test(sentence))) {
      target = { domain: "goals", key: "immediate_priorities" };
    } else if (GOAL_PATTERNS.some((p) => p.test(sentence))) {
      target = { domain: "goals", key: "core_objectives" };
    } else if (CHALLENGE_PATTERNS.some((p) => p.test(sentence))) {
      target = { domain: "challenges", key: "active_challenges" };
    } else if (COMM_PATTERNS.some((p) => p.test(sentence))) {
      target = { domain: "communication", key: "communication_style" };
    } else if (TWIN_PREF_PATTERNS.some((p) => p.test(sentence))) {
      target = { domain: "twin_preferences", key: "guardrails_and_constraints" };
    }

    if (!target) continue;
    const composite = `${target.domain}:${target.key}`;
    if (seenKeys.has(composite)) continue;
    seenKeys.add(composite);

    const sensitivity: SensitivityLevel = HIGH_SENSITIVITY_PATTERNS.some((p) =>
      p.test(sentence)
    )
      ? "high"
      : "low";

    updates.push({
      domain: target.domain,
      key: target.key,
      value: sentence.slice(0, 1200),
      sensitivity,
    });
  }

  return updates;
}

export async function applyNaturalProfileLearning(
  prisma: PrismaClient,
  auth: AuthContext,
  userMessage: string
) {
  const settings = await prisma.userMemorySettings.findUnique({
    where: { userId: auth.userId },
  });
  if (settings && !settings.automaticMemoryEnabled) {
    return { appliedCount: 0, facts: [] };
  }

  const candidates = detectNaturalUpdates(userMessage);
  if (candidates.length === 0) {
    return { appliedCount: 0, facts: [] };
  }

  const now = new Date();
  const createdFacts: ProfileFact[] = [];

  await prisma.$transaction(async (tx) => {
    for (const cand of candidates) {
      const existingCurrent = await tx.profileFact.findFirst({
        where: {
          userId: auth.userId,
          workspaceId: auth.workspaceId,
          domain: cand.domain,
          key: cand.key,
          status: { in: ["confirmed", "inferred", "disputed"] },
        },
        orderBy: { updatedAt: "desc" },
      });

      if (existingCurrent && existingCurrent.value === cand.value) {
        await tx.profileFact.update({
          where: { id: existingCurrent.id },
          data: { lastObservedAt: now },
        });
        continue;
      }

      const created = await tx.profileFact.create({
        data: {
          userId: auth.userId,
          workspaceId: auth.workspaceId,
          domain: cand.domain,
          key: cand.key,
          value: cand.value,
          source: "conversation",
          status: "inferred",
          confidence: 0.82,
          sensitivity: cand.sensitivity,
          lastObservedAt: now,
        },
      });

      if (existingCurrent) {
        await tx.profileFact.update({
          where: { id: existingCurrent.id },
          data: {
            status: "superseded",
            supersededById: created.id,
          },
        });
      }

      await tx.memoryEvent.create({
        data: {
          userId: auth.userId,
          workspaceId: auth.workspaceId,
          profileFactId: created.id,
          eventType: existingCurrent
            ? "profile_fact_inferred_superseding"
            : "profile_fact_inferred",
          actor: "continued_learning",
          detailsJson: {
            domain: cand.domain,
            key: cand.key,
            previousFactId: existingCurrent?.id ?? null,
          },
        },
      });

      createdFacts.push(created);
    }
  });

  return {
    appliedCount: createdFacts.length,
    facts: createdFacts.map((f) => ({
      id: f.id,
      domain: f.domain,
      key: f.key,
      value: f.value,
      source: f.source,
      status: f.status,
      sensitivity: f.sensitivity,
    })),
  };
}

export async function getCheckInPlan(prisma: PrismaClient, auth: AuthContext) {
  const settings = await prisma.userMemorySettings.upsert({
    where: { userId: auth.userId },
    update: {},
    create: {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      automaticMemoryEnabled: true,
      askBeforeSensitive: true,
      checkInsEnabled: true,
      checkInFrequencyDays: 7,
    },
  });

  if (!settings.checkInsEnabled) {
    return { due: false, reason: "check_ins_disabled", prompts: [] as CheckInPromptItem[] };
  }

  const now = new Date();
  if (settings.lastCheckInAt) {
    const cooldownMs = Math.max(1, settings.checkInFrequencyDays) * 24 * 60 * 60 * 1000;
    if (now.getTime() - settings.lastCheckInAt.getTime() < cooldownMs) {
      return { due: false, reason: "cooldown_active", prompts: [] as CheckInPromptItem[] };
    }
  }

  const facts = await prisma.profileFact.findMany({
    where: {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      status: { not: "superseded" },
    },
    orderBy: [{ lastObservedAt: "asc" }],
  });

  const prompts: CheckInPromptItem[] = [];
  const usedFactIds = new Set<string>();

  for (const fact of facts) {
    if (fact.status === "inferred") {
      usedFactIds.add(fact.id);
      prompts.push({
        reason: "confirm_inferred",
        domain: fact.domain,
        key: fact.key,
        factId: fact.id,
        currentValue: fact.value,
        question: `I inferred from our recent chats (${fact.domain}): "${fact.value}". Should I keep this on your profile?`,
      });
      if (prompts.length >= MAX_CHECKIN_PROMPTS) {
        return { due: true, reason: "due", prompts };
      }
    }
  }

  const staleCutoff = new Date(now.getTime() - STALE_FACT_DAYS * 24 * 60 * 60 * 1000);
  for (const fact of facts) {
    if (usedFactIds.has(fact.id)) continue;
    if (fact.lastObservedAt < staleCutoff) {
      usedFactIds.add(fact.id);
      prompts.push({
        reason: "stale_fact",
        domain: fact.domain,
        key: fact.key,
        factId: fact.id,
        currentValue: fact.value,
        question: `It has been a while since we checked on ${fact.domain} (${fact.key}): is "${fact.value}" still accurate?`,
      });
      if (prompts.length >= MAX_CHECKIN_PROMPTS) {
        return { due: true, reason: "due", prompts };
      }
    }
  }

  for (const gap of CORE_GAP_DOMAINS) {
    const hasDomainFact = facts.some((f) => f.domain === gap.domain);
    if (!hasDomainFact) {
      prompts.push({
        reason: "missing_gap",
        domain: gap.domain,
        key: gap.key,
        factId: null,
        currentValue: null,
        question: gap.question,
      });
      if (prompts.length >= MAX_CHECKIN_PROMPTS) {
        return { due: true, reason: "due", prompts };
      }
    }
  }

  if (prompts.length === 0) {
    return { due: false, reason: "up_to_date", prompts: [] as CheckInPromptItem[] };
  }
  return { due: true, reason: "due", prompts };
}

export async function submitCheckInResponses(
  prisma: PrismaClient,
  auth: AuthContext,
  responses: CheckInResponseItem[]
) {
  const now = new Date();
  let applied = 0;

  await prisma.$transaction(async (tx) => {
    for (const item of responses) {
      let existingFact: ProfileFact | null = null;
      if (item.factId) {
        existingFact = await tx.profileFact.findFirst({
          where: {
            id: item.factId,
            userId: auth.userId,
            workspaceId: auth.workspaceId,
          },
        });
        if (!existingFact) {
          throw new AppError(404, "fact_not_found", "Profile fact not found.");
        }
      }

      if (item.action === "confirm") {
        if (!existingFact) {
          throw new AppError(400, "fact_id_required", "factId is required for confirm action.");
        }
        await tx.profileFact.update({
          where: { id: existingFact.id },
          data: {
            status: "confirmed",
            confidence: 1.0,
            lastObservedAt: now,
          },
        });
        await tx.memoryEvent.create({
          data: {
            userId: auth.userId,
            workspaceId: auth.workspaceId,
            profileFactId: existingFact.id,
            eventType: "profile_fact_confirmed_by_checkin",
            actor: "user_checkin",
            detailsJson: { domain: existingFact.domain, key: existingFact.key },
          },
        });
        applied += 1;
      } else if (item.action === "update") {
        const cleanVal = (item.value ?? "").trim();
        if (!cleanVal) {
          throw new AppError(400, "value_required", "Non-empty value is required for update action.");
        }
        await upsertConfirmedFact(tx, {
          userId: auth.userId,
          workspaceId: auth.workspaceId,
          domain: existingFact?.domain ?? item.domain,
          key: existingFact?.key ?? item.key,
          value: cleanVal,
          source: "explicit_user_update",
          sensitivity: existingFact?.sensitivity ?? "low",
          actor: "user_checkin",
        });
        applied += 1;
      } else if (item.action === "dismiss") {
        if (existingFact) {
          await tx.profileFact.update({
            where: { id: existingFact.id },
            data: {
              status: existingFact.status === "inferred" ? "disputed" : existingFact.status,
              lastObservedAt: now,
            },
          });
          await tx.memoryEvent.create({
            data: {
              userId: auth.userId,
              workspaceId: auth.workspaceId,
              profileFactId: existingFact.id,
              eventType: "profile_fact_dismissed_in_checkin",
              actor: "user_checkin",
              detailsJson: { domain: existingFact.domain, key: existingFact.key },
            },
          });
        }
        applied += 1;
      }
    }

    await tx.userMemorySettings.upsert({
      where: { userId: auth.userId },
      update: { lastCheckInAt: now },
      create: {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        automaticMemoryEnabled: true,
        askBeforeSensitive: true,
        checkInsEnabled: true,
        checkInFrequencyDays: 7,
        lastCheckInAt: now,
      },
    });
  });

  return { applied, recordedAt: now.toISOString() };
}
