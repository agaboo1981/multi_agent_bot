import type { AllowancePeriod, Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../shared/errors.js";
import { ensureCreditAccount, lockCreditAccount, runInTx } from "./ledger.service.js";
import {
  type DbClient,
  ensureDefaultBillingCatalog,
  getDefaultFreePlan,
  type PlanWithEntitlements,
} from "./plans.service.js";
import {
  isSubscriptionEntitledToPlan,
  syncSubscriptionLifecycle,
} from "./subscriptions.service.js";

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export interface RollingWindow {
  periodIndex: number;
  periodStart: Date;
  periodEnd: Date;
}

export function computeRollingWindow(anchor: Date, now = new Date()): RollingWindow {
  const anchorMs = anchor.getTime();
  const nowMs = now.getTime();
  if (nowMs < anchorMs) {
    return {
      periodIndex: 0,
      periodStart: new Date(anchorMs),
      periodEnd: new Date(anchorMs + WEEK_MS),
    };
  }
  const periodIndex = Math.floor((nowMs - anchorMs) / WEEK_MS);
  const periodStart = new Date(anchorMs + periodIndex * WEEK_MS);
  const periodEnd = new Date(anchorMs + (periodIndex + 1) * WEEK_MS);
  return { periodIndex, periodStart, periodEnd };
}

export function serializeAllowancePeriod(period: AllowancePeriod) {
  const totalAllowanceUnits = period.grantedUnits + period.rolloverUnits;
  const availableUnits = Math.max(
    0,
    totalAllowanceUnits - period.usedUnits - period.reservedUnits
  );
  return {
    id: period.id,
    userId: period.userId,
    workspaceId: period.workspaceId,
    planId: period.planId,
    subscriptionId: period.subscriptionId,
    anchorKey: period.anchorKey,
    anchorAt: period.anchorAt.toISOString(),
    periodIndex: period.periodIndex,
    periodStart: period.periodStart.toISOString(),
    periodEnd: period.periodEnd.toISOString(),
    grantedUnits: period.grantedUnits,
    rolloverUnits: period.rolloverUnits,
    totalAllowanceUnits,
    usedUnits: period.usedUnits,
    reservedUnits: period.reservedUnits,
    availableUnits,
    tasksLimit: period.tasksLimit,
    tasksUsed: period.tasksUsed,
    status: period.status,
    closedAt: period.closedAt?.toISOString() ?? null,
    createdAt: period.createdAt.toISOString(),
    updatedAt: period.updatedAt.toISOString(),
  };
}

export async function lockAllowancePeriod(
  tx: Prisma.TransactionClient,
  periodId: string
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM allowance_periods WHERE id = ${periodId}::uuid FOR UPDATE`;
}

function computeRolloverUnits(
  prevPeriod: AllowancePeriod,
  plan: PlanWithEntitlements,
  sameAnchor: boolean
): number {
  const ent = plan.entitlements;
  if (!ent || !sameAnchor) {
    return 0;
  }
  const prevTotal = prevPeriod.grantedUnits + prevPeriod.rolloverUnits;
  const remaining = Math.max(0, prevTotal - prevPeriod.usedUnits - prevPeriod.reservedUnits);
  if (ent.rolloverPolicy === "full") {
    return remaining;
  }
  if (ent.rolloverPolicy === "capped") {
    return Math.min(remaining, Math.max(0, ent.rolloverCapUnits));
  }
  return 0;
}

export async function ensureCurrentAllowancePeriod(
  db: DbClient,
  params: {
    userId: string;
    workspaceId: string;
    effectivePlan?: PlanWithEntitlements;
    subscriptionId?: string | null;
    rollingAnchorAt?: Date;
    anchorKey?: string;
    now?: Date;
  }
): Promise<AllowancePeriod> {
  const now = params.now ?? new Date();
  await ensureDefaultBillingCatalog(db);

  // Ensure credit account exists outside lock so we can serialize per (userId, workspaceId)
  // on credit_accounts FOR UPDATE in canonical lock order.
  const creditAccount = await ensureCreditAccount(db, params.userId, params.workspaceId);

  let effectivePlan = params.effectivePlan;
  let subscriptionId = params.subscriptionId ?? null;
  let anchorAt = params.rollingAnchorAt;
  let anchorKey = params.anchorKey;

  if (!effectivePlan || !anchorAt || !anchorKey) {
    const syncedSub = await syncSubscriptionLifecycle(
      db,
      params.userId,
      params.workspaceId,
      now
    );
    const retainsPaid = isSubscriptionEntitledToPlan(syncedSub, now);
    if (retainsPaid && syncedSub) {
      effectivePlan = syncedSub.plan;
      subscriptionId = syncedSub.id;
      anchorAt = syncedSub.rollingAnchorAt;
      anchorKey = `sub:${syncedSub.id}:${syncedSub.rollingAnchorAt.getTime()}`;
    } else {
      effectivePlan = await getDefaultFreePlan(db);
      subscriptionId = null;
      const user = await db.user.findUnique({
        where: { id: params.userId },
        select: { createdAt: true },
      });
      if (!user) {
        throw new AppError(404, "user_not_found", "User not found.");
      }
      anchorAt = user.createdAt;
      anchorKey = `free:${user.createdAt.getTime()}`;
    }
  }

  if (!effectivePlan.entitlements) {
    throw new AppError(
      500,
      "plan_entitlements_missing",
      `Entitlements missing for plan '${effectivePlan.code}'.`
    );
  }

  const window = computeRollingWindow(anchorAt, now);

  return runInTx(db, async (tx) => {
    await lockCreditAccount(tx, creditAccount.id);

    // Check if target period already exists
    const existingTarget = await tx.allowancePeriod.findUnique({
      where: {
        userId_workspaceId_anchorKey_periodIndex: {
          userId: params.userId,
          workspaceId: params.workspaceId,
          anchorKey,
          periodIndex: window.periodIndex,
        },
      },
    });

    if (existingTarget && existingTarget.status === "active") {
      // Ensure any older active periods for other anchors/indices are closed
      await tx.allowancePeriod.updateMany({
        where: {
          userId: params.userId,
          workspaceId: params.workspaceId,
          status: "active",
          id: { not: existingTarget.id },
        },
        data: {
          status: "closed",
          closedAt: now,
        },
      });
      return existingTarget;
    }

    // Lock and inspect current active periods for this user/workspace
    const activePeriods = await tx.allowancePeriod.findMany({
      where: {
        userId: params.userId,
        workspaceId: params.workspaceId,
        status: "active",
      },
      orderBy: [{ periodEnd: "desc" }, { createdAt: "desc" }],
    });

    let latestClosedOrClosing: AllowancePeriod | null = activePeriods[0] ?? null;
    if (!latestClosedOrClosing) {
      latestClosedOrClosing = await tx.allowancePeriod.findFirst({
        where: {
          userId: params.userId,
          workspaceId: params.workspaceId,
          anchorKey,
        },
        orderBy: [{ periodIndex: "desc" }],
      });
    }

    if (activePeriods.length > 0) {
      await tx.allowancePeriod.updateMany({
        where: {
          id: { in: activePeriods.map((p) => p.id) },
          status: "active",
        },
        data: {
          status: "closed",
          closedAt: now,
        },
      });
    }

    if (existingTarget) {
      return tx.allowancePeriod.update({
        where: { id: existingTarget.id },
        data: {
          status: "active",
          closedAt: null,
        },
      });
    }

    const sameAnchor =
      latestClosedOrClosing !== null &&
      latestClosedOrClosing.anchorKey === anchorKey &&
      latestClosedOrClosing.planId === effectivePlan.id;

    const rolloverUnits = latestClosedOrClosing
      ? computeRolloverUnits(latestClosedOrClosing, effectivePlan, sameAnchor)
      : 0;

    await tx.allowancePeriod.createMany({
      data: [
        {
          userId: params.userId,
          workspaceId: params.workspaceId,
          planId: effectivePlan.id,
          subscriptionId,
          anchorKey,
          anchorAt,
          periodIndex: window.periodIndex,
          periodStart: window.periodStart,
          periodEnd: window.periodEnd,
          grantedUnits: effectivePlan.entitlements!.weeklyUsageAllowanceUnits,
          rolloverUnits,
          usedUnits: 0,
          reservedUnits: 0,
          tasksLimit: effectivePlan.entitlements!.weeklySpecialistTaskLimit,
          tasksUsed: 0,
          status: "active",
        },
      ],
      skipDuplicates: true,
    });

    return tx.allowancePeriod.findUniqueOrThrow({
      where: {
        userId_workspaceId_anchorKey_periodIndex: {
          userId: params.userId,
          workspaceId: params.workspaceId,
          anchorKey,
          periodIndex: window.periodIndex,
        },
      },
    });
  });
}

export async function processDueRollingAllowanceResets(
  prisma: PrismaClient,
  now = new Date()
): Promise<{ resetCount: number }> {
  const duePeriods = await prisma.allowancePeriod.findMany({
    where: {
      status: "active",
      periodEnd: { lte: now },
    },
    select: {
      id: true,
      userId: true,
      workspaceId: true,
    },
  });

  if (duePeriods.length === 0) {
    return { resetCount: 0 };
  }

  const seen = new Set<string>();
  let resetCount = 0;

  for (const row of duePeriods) {
    const key = `${row.userId}:${row.workspaceId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const next = await ensureCurrentAllowancePeriod(prisma, {
      userId: row.userId,
      workspaceId: row.workspaceId,
      now,
    });
    if (next.id !== row.id) {
      resetCount += 1;
    }
  }

  return { resetCount };
}
