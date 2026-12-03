import type { PrismaClient } from "@prisma/client";
import { AppError } from "../../shared/errors.js";
import {
  ensureCurrentAllowancePeriod,
  serializeAllowancePeriod,
} from "./allowances.service.js";
import { getCreditBalance } from "./ledger.service.js";
import {
  type DbClient,
  ensureDefaultBillingCatalog,
  getDefaultFreePlan,
  serializeBillingPlan,
  serializePlanEntitlement,
} from "./plans.service.js";
import {
  isSubscriptionEntitledToPlan,
  serializeSubscription,
  syncSubscriptionLifecycle,
} from "./subscriptions.service.js";

export interface ModelPolicy {
  maxCostTier: number;
  allowedProviders: string[];
}

export interface EffectiveEntitlements {
  userId: string;
  workspaceId: string;
  plan: ReturnType<typeof serializeBillingPlan>;
  subscription: ReturnType<typeof serializeSubscription> | null;
  retainsPaidPlan: boolean;
  limits: ReturnType<typeof serializePlanEntitlement>;
  allowance: ReturnType<typeof serializeAllowancePeriod>;
  credits: Awaited<ReturnType<typeof getCreditBalance>>;
  quotas: {
    activeTasksCount: number;
    activeInPeriodTasksCount: number;
    weeklyTasksUsedTotal: number;
    dailyUsedUnits: number;
    storageUsedBytes: number;
    availableAllowanceUnits: number;
    availablePrepaidUnits: number;
    totalAvailableBudgetUnits: number;
  };
  modelPolicy: ModelPolicy;
}

export function getUtcMidnight(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0)
  );
}

export async function resolveUserEntitlements(
  db: DbClient,
  userId: string,
  workspaceId: string,
  now = new Date()
): Promise<EffectiveEntitlements> {
  await ensureDefaultBillingCatalog(db);

  const syncedSub = await syncSubscriptionLifecycle(db, userId, workspaceId, now);
  const freePlan = await getDefaultFreePlan(db);
  const retainsPaidPlan = isSubscriptionEntitledToPlan(syncedSub, now);
  const effectivePlan = retainsPaidPlan && syncedSub ? syncedSub.plan : freePlan;

  if (!effectivePlan.entitlements) {
    throw new AppError(
      500,
      "plan_entitlements_missing",
      `Entitlements missing for plan '${effectivePlan.code}'.`
    );
  }

  let anchorAt: Date;
  let anchorKey: string;
  if (retainsPaidPlan && syncedSub) {
    anchorAt = syncedSub.rollingAnchorAt;
    anchorKey = `sub:${syncedSub.id}:${syncedSub.rollingAnchorAt.getTime()}`;
  } else {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { createdAt: true },
    });
    if (!user) {
      throw new AppError(404, "user_not_found", "User not found.");
    }
    anchorAt = user.createdAt;
    anchorKey = `free:${user.createdAt.getTime()}`;
  }

  const allowancePeriod = await ensureCurrentAllowancePeriod(db, {
    userId,
    workspaceId,
    effectivePlan,
    subscriptionId: retainsPaidPlan && syncedSub ? syncedSub.id : null,
    rollingAnchorAt: anchorAt,
    anchorKey,
    now,
  });

  const creditBalance = await getCreditBalance(db, userId, workspaceId);
  const utcDayStart = getUtcMidnight(now);

  const [
    activeTasksCount,
    activeInPeriodTasksCount,
    dailySettledAgg,
    dailyActiveReservedAgg,
    storageAgg,
    fileStorageAgg,
  ] = await Promise.all([
    db.specialistTask.count({
      where: {
        userId,
        workspaceId,
        status: { in: ["queued", "assigned", "running"] },
      },
    }),
    db.specialistTask.count({
      where: {
        userId,
        workspaceId,
        status: { in: ["queued", "assigned", "running", "waiting_for_approval"] },
        createdAt: {
          gte: allowancePeriod.periodStart,
          lt: allowancePeriod.periodEnd,
        },
      },
    }),
    db.usageRecord.aggregate({
      where: {
        userId,
        workspaceId,
        createdAt: { gte: utcDayStart },
      },
      _sum: { billedUnits: true },
    }),
    db.usageReservation.aggregate({
      where: {
        userId,
        workspaceId,
        status: "active",
        createdAt: { gte: utcDayStart },
      },
      _sum: { reservedTotalUnits: true },
    }),
    db.taskOutputArtifact.aggregate({
      where: {
        userId,
        workspaceId,
      },
      _sum: { sizeBytes: true },
    }),
    db.workspaceFile.aggregate({
      where: {
        userId,
        workspaceId,
        deletedAt: null,
        status: { in: ["uploaded", "processing", "processed", "failed"] },
      },
      _sum: { sizeBytes: true },
    }),
  ]);

  const serializedLimits = serializePlanEntitlement(effectivePlan.entitlements);
  const serializedAllowance = serializeAllowancePeriod(allowancePeriod);
  const dailyUsedUnits =
    (dailySettledAgg._sum.billedUnits ?? 0) +
    (dailyActiveReservedAgg._sum.reservedTotalUnits ?? 0);
  const storageUsedBytes =
    Number(storageAgg._sum.sizeBytes ?? 0) + Number(fileStorageAgg._sum.sizeBytes ?? 0);
  const availableAllowanceUnits = serializedAllowance.availableUnits;
  const availablePrepaidUnits = creditBalance.availableUnits;

  return {
    userId,
    workspaceId,
    plan: serializeBillingPlan(effectivePlan),
    subscription: syncedSub ? serializeSubscription(syncedSub) : null,
    retainsPaidPlan,
    limits: serializedLimits,
    allowance: serializedAllowance,
    credits: creditBalance,
    quotas: {
      activeTasksCount,
      activeInPeriodTasksCount,
      weeklyTasksUsedTotal: allowancePeriod.tasksUsed + activeInPeriodTasksCount,
      dailyUsedUnits,
      storageUsedBytes,
      availableAllowanceUnits,
      availablePrepaidUnits,
      totalAvailableBudgetUnits: availableAllowanceUnits + availablePrepaidUnits,
    },
    modelPolicy: {
      maxCostTier: serializedLimits.maxModelCostTier,
      allowedProviders: serializedLimits.allowedModelProviders,
    },
  };
}

export async function assertSpecialistTaskEntitlements(
  prisma: PrismaClient | DbClient,
  userId: string,
  workspaceId: string,
  params: {
    teamKey: string;
    requestedTimeoutMs?: number;
    estimatedUnits?: number;
    now?: Date;
  }
): Promise<EffectiveEntitlements> {
  const ent = await resolveUserEntitlements(prisma, userId, workspaceId, params.now);
  const estimatedUnits = params.estimatedUnits ?? 0;

  if (!ent.limits.allowedTeams.includes(params.teamKey)) {
    throw new AppError(
      403,
      "team_not_entitled",
      `Your current '${ent.plan.code}' plan does not allow delegating to team '${params.teamKey}'.`
    );
  }

  if (ent.quotas.activeTasksCount >= ent.limits.maxConcurrentTasks) {
    throw new AppError(
      429,
      "concurrent_task_limit_exceeded",
      `Maximum concurrent specialist tasks (${ent.limits.maxConcurrentTasks}) reached for your plan.`
    );
  }

  if (ent.quotas.weeklyTasksUsedTotal >= ent.limits.weeklySpecialistTaskLimit) {
    throw new AppError(
      402,
      "weekly_task_limit_exceeded",
      `Weekly specialist task limit (${ent.limits.weeklySpecialistTaskLimit}) reached.`
    );
  }

  if (
    params.requestedTimeoutMs !== undefined &&
    params.requestedTimeoutMs > ent.limits.maxExecutionTimeMs
  ) {
    throw new AppError(
      403,
      "execution_time_limit_exceeded",
      `Requested timeout (${params.requestedTimeoutMs}ms) exceeds plan limit (${ent.limits.maxExecutionTimeMs}ms).`
    );
  }

  if (estimatedUnits > ent.limits.maxTaskCostUnits) {
    throw new AppError(
      402,
      "task_cost_limit_exceeded",
      `Estimated task cost (${estimatedUnits} units) exceeds per-task limit (${ent.limits.maxTaskCostUnits} units).`
    );
  }

  if (ent.quotas.dailyUsedUnits + estimatedUnits > ent.limits.dailyUsageCapUnits) {
    throw new AppError(
      402,
      "daily_usage_cap_exceeded",
      `Daily usage cap (${ent.limits.dailyUsageCapUnits} units) exceeded.`
    );
  }

  if (ent.quotas.storageUsedBytes >= ent.limits.maxFileStorageBytes) {
    throw new AppError(
      402,
      "storage_limit_exceeded",
      `Workspace file storage limit (${ent.limits.maxFileStorageBytes} bytes) exceeded.`
    );
  }

  if (ent.quotas.totalAvailableBudgetUnits < estimatedUnits) {
    throw new AppError(
      402,
      "usage_allowance_exhausted",
      "Weekly usage allowance and prepaid credits are exhausted."
    );
  }

  return ent;
}
