import type {
  FactSource,
  FactStatus,
  Prisma,
  PrismaClient,
  ProfileDomain,
  ProfileFact,
  SensitivityLevel,
} from "@prisma/client";
import type { AuthContext } from "../auth/auth.guard.js";
import { AppError } from "../../shared/errors.js";
import { containsSensitiveCredential } from "../../shared/secret-guard.js";
import { ALL_PROFILE_DOMAINS } from "../onboarding/questions.v1.js";

export interface UpsertFactInput {
  userId: string;
  workspaceId: string;
  domain: ProfileDomain;
  key: string;
  value: string;
  source: FactSource;
  sensitivity?: SensitivityLevel;
  confidence?: number | null;
  actor: string;
}

export async function upsertConfirmedFact(
  tx: Prisma.TransactionClient,
  input: UpsertFactInput
): Promise<ProfileFact> {
  const cleanKey = input.key.trim().toLowerCase();
  const cleanValue = input.value.trim();

  if (!cleanKey || !cleanValue) {
    throw new AppError(400, "invalid_fact", "Fact key and non-empty value are required.");
  }
  if (containsSensitiveCredential(cleanValue) || containsSensitiveCredential(cleanKey)) {
    throw new AppError(
      400,
      "sensitive_credential_rejected",
      "Profile facts must not store raw passwords, API keys, or authentication tokens."
    );
  }

  const now = new Date();
  const existingCurrent = await tx.profileFact.findFirst({
    where: {
      userId: input.userId,
      workspaceId: input.workspaceId,
      domain: input.domain,
      key: cleanKey,
      status: { in: ["confirmed", "inferred", "disputed"] },
    },
    orderBy: { updatedAt: "desc" },
  });

  if (existingCurrent && existingCurrent.value === cleanValue && existingCurrent.status === "confirmed") {
    return tx.profileFact.update({
      where: { id: existingCurrent.id },
      data: { lastObservedAt: now },
    });
  }

  const created = await tx.profileFact.create({
    data: {
      userId: input.userId,
      workspaceId: input.workspaceId,
      domain: input.domain,
      key: cleanKey,
      value: cleanValue,
      source: input.source,
      status: "confirmed",
      confidence: input.confidence ?? 1.0,
      sensitivity: input.sensitivity ?? "low",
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
      userId: input.userId,
      workspaceId: input.workspaceId,
      profileFactId: created.id,
      eventType: existingCurrent ? "profile_fact_superseded" : "profile_fact_created",
      actor: input.actor,
      detailsJson: {
        domain: input.domain,
        key: cleanKey,
        previousFactId: existingCurrent?.id ?? null,
        source: input.source,
      },
    },
  });

  return created;
}

function serializeFact(fact: ProfileFact) {
  return {
    id: fact.id,
    domain: fact.domain,
    key: fact.key,
    value: fact.value,
    source: fact.source,
    status: fact.status,
    confidence: fact.confidence,
    sensitivity: fact.sensitivity,
    supersededById: fact.supersededById,
    createdAt: fact.createdAt.toISOString(),
    updatedAt: fact.updatedAt.toISOString(),
    lastObservedAt: fact.lastObservedAt.toISOString(),
  };
}

export async function getStructuredProfile(
  prisma: PrismaClient,
  auth: AuthContext,
  options: { includeHistory?: boolean } = {}
) {
  const [user, profile, facts] = await Promise.all([
    prisma.user.findUniqueOrThrow({
      where: { id: auth.userId },
      select: { id: true, email: true, displayName: true },
    }),
    prisma.userProfile.findUnique({
      where: { userId: auth.userId },
    }),
    prisma.profileFact.findMany({
      where: {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        ...(options.includeHistory ? {} : { status: { not: "superseded" as FactStatus } }),
      },
      orderBy: [{ domain: "asc" }, { key: "asc" }, { createdAt: "desc" }],
    }),
  ]);

  const domains: Record<ProfileDomain, ReturnType<typeof serializeFact>[]> = {
    identity: [],
    goals: [],
    challenges: [],
    behaviour: [],
    communication: [],
    interests: [],
    resources: [],
    twin_preferences: [],
  };

  for (const domain of ALL_PROFILE_DOMAINS) {
    domains[domain] = [];
  }
  for (const fact of facts) {
    domains[fact.domain].push(serializeFact(fact));
  }

  return {
    user: {
      id: user.id,
      email: user.email,
      displayName: profile?.displayName ?? user.displayName,
    },
    workspaceId: auth.workspaceId,
    displayName: profile?.displayName ?? user.displayName,
    onboardingStatus: profile?.onboardingStatus ?? "not_started",
    onboardingCompletedAt: profile?.onboardingCompletedAt?.toISOString() ?? null,
    summary: profile?.summaryJson ?? {},
    domains,
  };
}

export interface PatchProfileInput {
  displayName?: string;
  facts?: Array<{
    domain: ProfileDomain;
    key: string;
    value: string;
    sensitivity?: SensitivityLevel;
  }>;
}

export async function updateProfile(
  prisma: PrismaClient,
  auth: AuthContext,
  input: PatchProfileInput
) {
  if (input.displayName && containsSensitiveCredential(input.displayName)) {
    throw new AppError(
      400,
      "sensitive_credential_rejected",
      "Display name must not contain credentials."
    );
  }

  await prisma.$transaction(async (tx) => {
    if (input.displayName) {
      const cleanName = input.displayName.trim();
      await tx.user.update({
        where: { id: auth.userId },
        data: { displayName: cleanName },
      });
      await tx.userProfile.update({
        where: { userId: auth.userId },
        data: { displayName: cleanName },
      });
    }

    for (const fact of input.facts ?? []) {
      await upsertConfirmedFact(tx, {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        domain: fact.domain,
        key: fact.key,
        value: fact.value,
        source: "explicit_user_update",
        sensitivity: fact.sensitivity ?? "low",
        actor: "user_profile_patch",
      });
    }
  });

  return getStructuredProfile(prisma, auth);
}
