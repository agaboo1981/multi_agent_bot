import {
  Prisma,
  type PrismaClient,
  type UsageCostSource,
  type UsageRecord,
  type UsageReservation,
  type UsageResourceType,
} from "@prisma/client";
import { AppError } from "../../shared/errors.js";
import {
  ensureCurrentAllowancePeriod,
  lockAllowancePeriod,
} from "./allowances.service.js";
import type { UsageHistoryQueryInput } from "./billing.schemas.js";
import { getUtcMidnight, resolveUserEntitlements } from "./entitlements.service.js";
import {
  debitUsageFromPrepaid,
  ensureCreditAccount,
  lockCreditAccount,
  runInTx,
} from "./ledger.service.js";
import type { DbClient } from "./plans.service.js";

export const DEFAULT_TWIN_MESSAGE_RESERVE_UNITS = 25;
export const DEFAULT_SPECIALIST_TASK_RESERVE_UNITS = 100;

export interface UsageModelCallInput {
  provider?: string;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  reportedCostUsd?: number;
}

export interface UsageTelemetryInput {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  provider?: string;
  model?: string;
  aiRequests?: number;
  specialistExecutions?: number;
  billableToolCalls?: number;
  durationMs?: number;
  fileStorageBytes?: number;
  reportedCostUsd?: number;
  modelCalls?: UsageModelCallInput[];
}

export interface CalculatedUsageLine {
  resourceType: UsageResourceType;
  quantity: bigint;
  unit: string;
  billedUnits: number;
  provider: string | null;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  reportedCostUsd: number | null;
}

export interface CalculatedUsageBreakdown {
  totalBilledUnits: number;
  lines: CalculatedUsageLine[];
}

export function serializeUsageRecord(rec: UsageRecord) {
  return {
    id: rec.id,
    userId: rec.userId,
    workspaceId: rec.workspaceId,
    allowancePeriodId: rec.allowancePeriodId,
    creditAccountId: rec.creditAccountId,
    reservationId: rec.reservationId,
    conversationId: rec.conversationId,
    specialistTaskId: rec.specialistTaskId,
    resourceType: rec.resourceType,
    quantity: Number(rec.quantity),
    unit: rec.unit,
    billedUnits: rec.billedUnits,
    allowanceUnitsUsed: rec.allowanceUnitsUsed,
    prepaidUnitsUsed: rec.prepaidUnitsUsed,
    provider: rec.provider,
    model: rec.model,
    promptTokens: rec.promptTokens,
    completionTokens: rec.completionTokens,
    totalTokens: rec.totalTokens,
    costSource: rec.costSource,
    estimatedCostMicroUsd: rec.estimatedCostMicroUsd,
    actualCostMicroUsd: rec.actualCostMicroUsd,
    metadata: rec.metadataJson,
    createdAt: rec.createdAt.toISOString(),
  };
}

export function serializeUsageReservation(res: UsageReservation) {
  return {
    id: res.id,
    userId: res.userId,
    workspaceId: res.workspaceId,
    allowancePeriodId: res.allowancePeriodId,
    creditAccountId: res.creditAccountId,
    referenceType: res.referenceType,
    referenceId: res.referenceId,
    idempotencyKey: res.idempotencyKey,
    status: res.status,
    reservedTotalUnits: res.reservedTotalUnits,
    reservedAllowanceUnits: res.reservedAllowanceUnits,
    reservedPrepaidUnits: res.reservedPrepaidUnits,
    settledTotalUnits: res.settledTotalUnits,
    settledAllowanceUnits: res.settledAllowanceUnits,
    settledPrepaidUnits: res.settledPrepaidUnits,
    expiresAt: res.expiresAt.toISOString(),
    settledAt: res.settledAt?.toISOString() ?? null,
    releasedAt: res.releasedAt?.toISOString() ?? null,
    createdAt: res.createdAt.toISOString(),
  };
}

function nonNegInt(val: unknown): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return 0;
  return Math.floor(val);
}

export function calculateBilledUnitsFromUsage(
  input: UsageTelemetryInput
): CalculatedUsageBreakdown {
  const calls = Array.isArray(input.modelCalls) ? input.modelCalls : [];

  let promptTokens = nonNegInt(input.promptTokens);
  let completionTokens = nonNegInt(input.completionTokens);
  let totalTokens = nonNegInt(input.totalTokens);

  if (totalTokens === 0 && promptTokens + completionTokens > 0) {
    totalTokens = promptTokens + completionTokens;
  }

  if (totalTokens === 0 && calls.length > 0) {
    for (const c of calls) {
      const p = nonNegInt(c.promptTokens);
      const comp = nonNegInt(c.completionTokens);
      const tot = nonNegInt(c.totalTokens) || p + comp;
      promptTokens += p;
      completionTokens += comp;
      totalTokens += tot;
    }
  }

  let provider = typeof input.provider === "string" && input.provider.trim()
    ? input.provider.trim()
    : null;
  let model = typeof input.model === "string" && input.model.trim()
    ? input.model.trim()
    : null;
  if ((!provider || !model) && calls.length > 0) {
    const firstWithModel = calls.find((c) => c.provider && c.model) ?? calls[0];
    provider = provider ?? (firstWithModel?.provider?.trim() || null);
    model = model ?? (firstWithModel?.model?.trim() || null);
  }

  let reportedCostUsd: number | null =
    typeof input.reportedCostUsd === "number" &&
    Number.isFinite(input.reportedCostUsd) &&
    input.reportedCostUsd >= 0
      ? input.reportedCostUsd
      : null;

  if (reportedCostUsd === null && calls.length > 0) {
    const callCosts = calls
      .map((c) => c.reportedCostUsd)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
    if (callCosts.length > 0) {
      reportedCostUsd = callCosts.reduce((sum, v) => sum + v, 0);
    }
  }

  const aiRequests = nonNegInt(input.aiRequests);
  const specialistExecutions = nonNegInt(input.specialistExecutions);
  const billableToolCalls = nonNegInt(input.billableToolCalls);
  const durationMs = nonNegInt(input.durationMs);
  const fileStorageBytes = nonNegInt(input.fileStorageBytes);

  const lines: CalculatedUsageLine[] = [];
  let costAttached = false;

  if (totalTokens > 0) {
    const billedUnits = Math.max(1, Math.ceil(totalTokens / 100));
    lines.push({
      resourceType: "ai_tokens",
      quantity: BigInt(totalTokens),
      unit: "tokens",
      billedUnits,
      provider,
      model,
      promptTokens: promptTokens > 0 ? promptTokens : null,
      completionTokens: completionTokens > 0 ? completionTokens : null,
      totalTokens,
      reportedCostUsd,
    });
    costAttached = true;
  }

  if (aiRequests > 0) {
    lines.push({
      resourceType: "ai_request",
      quantity: BigInt(aiRequests),
      unit: "requests",
      billedUnits: aiRequests * 5,
      provider: !costAttached ? provider : null,
      model: !costAttached ? model : null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      reportedCostUsd: !costAttached ? reportedCostUsd : null,
    });
    costAttached = true;
  }

  if (specialistExecutions > 0) {
    lines.push({
      resourceType: "specialist_execution",
      quantity: BigInt(specialistExecutions),
      unit: "executions",
      billedUnits: specialistExecutions * 25,
      provider: !costAttached ? provider : null,
      model: !costAttached ? model : null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      reportedCostUsd: !costAttached ? reportedCostUsd : null,
    });
    costAttached = true;
  }

  if (durationMs > 0) {
    lines.push({
      resourceType: "task_duration",
      quantity: BigInt(durationMs),
      unit: "ms",
      billedUnits: Math.max(1, Math.ceil(durationMs / 10000)),
      provider: null,
      model: null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      reportedCostUsd: null,
    });
  }

  if (billableToolCalls > 0) {
    lines.push({
      resourceType: "tool_call",
      quantity: BigInt(billableToolCalls),
      unit: "calls",
      billedUnits: billableToolCalls * 5,
      provider: !costAttached ? provider : null,
      model: !costAttached ? model : null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      reportedCostUsd: !costAttached ? reportedCostUsd : null,
    });
    costAttached = true;
  }

  if (fileStorageBytes > 0) {
    lines.push({
      resourceType: "file_storage",
      quantity: BigInt(fileStorageBytes),
      unit: "bytes",
      billedUnits: Math.max(1, Math.ceil(fileStorageBytes / 102400)),
      provider: null,
      model: null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      reportedCostUsd: null,
    });
  }

  if (lines.length === 0) {
    lines.push({
      resourceType: "ai_request",
      quantity: 1n,
      unit: "requests",
      billedUnits: 5,
      provider,
      model,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      reportedCostUsd,
    });
  }

  const totalBilledUnits = lines.reduce((sum, l) => sum + l.billedUnits, 0);
  return { totalBilledUnits, lines };
}

export async function resolveUsageCost(
  db: DbClient,
  params: {
    provider?: string | null;
    model?: string | null;
    promptTokens?: number | null;
    completionTokens?: number | null;
    totalTokens?: number | null;
    reportedCostUsd?: number | null;
    now?: Date;
  }
): Promise<{
  costSource: UsageCostSource;
  estimatedCostMicroUsd: number | null;
  actualCostMicroUsd: number | null;
}> {
  if (
    typeof params.reportedCostUsd === "number" &&
    Number.isFinite(params.reportedCostUsd) &&
    params.reportedCostUsd >= 0
  ) {
    return {
      costSource: "provider_reported",
      estimatedCostMicroUsd: null,
      actualCostMicroUsd: Math.round(params.reportedCostUsd * 1_000_000),
    };
  }

  const provider = params.provider?.trim();
  const model = params.model?.trim();
  if (!provider || !model) {
    return {
      costSource: "unpriced",
      estimatedCostMicroUsd: null,
      actualCostMicroUsd: null,
    };
  }

  const now = params.now ?? new Date();
  const rate = await db.modelPricingRate.findFirst({
    where: {
      provider,
      model,
      isActive: true,
      effectiveFrom: { lte: now },
      OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
    },
    orderBy: [{ effectiveFrom: "desc" }],
  });

  if (!rate) {
    return {
      costSource: "unpriced",
      estimatedCostMicroUsd: null,
      actualCostMicroUsd: null,
    };
  }

  const inTokens = Math.max(0, params.promptTokens ?? 0);
  const outTokens = Math.max(
    0,
    params.completionTokens ??
      (params.promptTokens
        ? Math.max(0, (params.totalTokens ?? 0) - params.promptTokens)
        : (params.totalTokens ?? 0))
  );

  const estimatedCostMicroUsd = Math.round(
    (inTokens * rate.inputMicroUsdPer1kTokens) / 1000 +
      (outTokens * rate.outputMicroUsdPer1kTokens) / 1000 +
      rate.requestMicroUsd
  );

  return {
    costSource: "configured_rate",
    estimatedCostMicroUsd,
    actualCostMicroUsd: null,
  };
}

export async function reserveUsageBudget(
  db: DbClient,
  params: {
    userId: string;
    workspaceId: string;
    referenceType: string;
    referenceId?: string | null;
    idempotencyKey: string;
    estimatedUnits: number;
    ttlMs?: number;
    metadata?: Record<string, unknown>;
    now?: Date;
  }
): Promise<{ reservation: UsageReservation; deduplicated: boolean }> {
  const now = params.now ?? new Date();
  const estimatedUnits = Math.max(1, Math.trunc(params.estimatedUnits));
  const ttlMs = params.ttlMs ?? 15 * 60 * 1000;
  const expiresAt = new Date(now.getTime() + ttlMs);

  // Ensure catalog, subscription lifecycle, credit account, and rolling period exist first
  const preEntitlements = await resolveUserEntitlements(
    db,
    params.userId,
    params.workspaceId,
    now
  );

  return runInTx(db, async (tx) => {
    const account = await ensureCreditAccount(tx, params.userId, params.workspaceId);
    // Canonical lock order: credit_accounts -> allowance_periods
    await lockCreditAccount(tx, account.id);

    const activePeriod = await ensureCurrentAllowancePeriod(tx, {
      userId: params.userId,
      workspaceId: params.workspaceId,
      now,
    });
    await lockAllowancePeriod(tx, activePeriod.id);

    const existing = await tx.usageReservation.findUnique({
      where: {
        userId_idempotencyKey: {
          userId: params.userId,
          idempotencyKey: params.idempotencyKey,
        },
      },
    });
    if (existing) {
      if (existing.workspaceId !== params.workspaceId) {
        throw new AppError(
          403,
          "forbidden",
          "Usage reservation idempotencyKey belongs to another workspace."
        );
      }
      return { reservation: existing, deduplicated: true };
    }

    if (
      params.referenceType === "twin_message" &&
      estimatedUnits > preEntitlements.limits.maxRequestCostUnits
    ) {
      throw new AppError(
        402,
        "request_cost_limit_exceeded",
        `Estimated request cost (${estimatedUnits}) exceeds limit (${preEntitlements.limits.maxRequestCostUnits}).`
      );
    }

    if (
      params.referenceType === "specialist_task" &&
      estimatedUnits > preEntitlements.limits.maxTaskCostUnits
    ) {
      throw new AppError(
        402,
        "task_cost_limit_exceeded",
        `Estimated task cost (${estimatedUnits}) exceeds limit (${preEntitlements.limits.maxTaskCostUnits}).`
      );
    }

    const period = await tx.allowancePeriod.findUniqueOrThrow({
      where: { id: activePeriod.id },
    });

    const utcDayStart = getUtcMidnight(now);
    const [dailySettledAgg, dailyReservedAgg, ledgerSumAgg, activePrepaidResAgg] =
      await Promise.all([
        tx.usageRecord.aggregate({
          where: {
            userId: params.userId,
            workspaceId: params.workspaceId,
            createdAt: { gte: utcDayStart },
          },
          _sum: { billedUnits: true },
        }),
        tx.usageReservation.aggregate({
          where: {
            userId: params.userId,
            workspaceId: params.workspaceId,
            status: "active",
            createdAt: { gte: utcDayStart },
          },
          _sum: { reservedTotalUnits: true },
        }),
        tx.creditLedgerEntry.aggregate({
          where: { accountId: account.id, status: "posted" },
          _sum: { amountUnits: true },
        }),
        tx.usageReservation.aggregate({
          where: { creditAccountId: account.id, status: "active" },
          _sum: { reservedPrepaidUnits: true },
        }),
      ]);

    const dailyUsed =
      (dailySettledAgg._sum.billedUnits ?? 0) +
      (dailyReservedAgg._sum.reservedTotalUnits ?? 0);

    if (dailyUsed + estimatedUnits > preEntitlements.limits.dailyUsageCapUnits) {
      throw new AppError(
        402,
        "daily_usage_cap_exceeded",
        `Daily usage cap (${preEntitlements.limits.dailyUsageCapUnits} units) exceeded.`
      );
    }

    const allowanceAvailable = Math.max(
      0,
      period.grantedUnits + period.rolloverUnits - period.usedUnits - period.reservedUnits
    );
    const prepaidBalance = ledgerSumAgg._sum.amountUnits ?? 0;
    const prepaidReserved = activePrepaidResAgg._sum.reservedPrepaidUnits ?? 0;
    const prepaidAvailable = Math.max(0, prepaidBalance - prepaidReserved);

    if (allowanceAvailable + prepaidAvailable < estimatedUnits) {
      throw new AppError(
        402,
        "usage_allowance_exhausted",
        "Weekly usage allowance and prepaid credits are exhausted."
      );
    }

    const reservedAllowanceUnits = Math.min(estimatedUnits, allowanceAvailable);
    const reservedPrepaidUnits = estimatedUnits - reservedAllowanceUnits;

    const reservation = await tx.usageReservation.create({
      data: {
        userId: params.userId,
        workspaceId: params.workspaceId,
        allowancePeriodId: period.id,
        creditAccountId: account.id,
        referenceType: params.referenceType,
        referenceId: params.referenceId ?? null,
        idempotencyKey: params.idempotencyKey,
        status: "active",
        reservedTotalUnits: estimatedUnits,
        reservedAllowanceUnits,
        reservedPrepaidUnits,
        expiresAt,
        metadataJson: (params.metadata ?? {}) as object,
      },
    });

    if (reservedAllowanceUnits > 0) {
      await tx.allowancePeriod.update({
        where: { id: period.id },
        data: {
          reservedUnits: period.reservedUnits + reservedAllowanceUnits,
        },
      });
    }

    await tx.creditAccount.update({
      where: { id: account.id },
      data: {
        cachedBalanceUnits: prepaidBalance,
        cachedReservedUnits: prepaidReserved + reservedPrepaidUnits,
      },
    });

    return { reservation, deduplicated: false };
  });
}

async function lockReservationDependencies(
  tx: Prisma.TransactionClient,
  reservation: UsageReservation
): Promise<void> {
  if (reservation.creditAccountId) {
    await lockCreditAccount(tx, reservation.creditAccountId);
  }
  if (reservation.allowancePeriodId) {
    await lockAllowancePeriod(tx, reservation.allowancePeriodId);
  }
  await tx.$queryRaw`SELECT id FROM usage_reservations WHERE id = ${reservation.id}::uuid FOR UPDATE`;
}

export async function settleUsageReservation(
  db: DbClient,
  params: {
    reservationId: string;
    usage: UsageTelemetryInput;
    conversationId?: string | null;
    specialistTaskId?: string | null;
    incrementTasksUsed?: boolean;
    metadata?: Record<string, unknown>;
    now?: Date;
  }
): Promise<{
  reservation: UsageReservation;
  alreadyFinalized: boolean;
  usageRecords: UsageRecord[];
}> {
  const now = params.now ?? new Date();
  const initialRes = await db.usageReservation.findUnique({
    where: { id: params.reservationId },
  });
  if (!initialRes) {
    throw new AppError(404, "reservation_not_found", "Usage reservation not found.");
  }

  return runInTx(db, async (tx) => {
    await lockReservationDependencies(tx, initialRes);

    const reservation = await tx.usageReservation.findUniqueOrThrow({
      where: { id: initialRes.id },
    });

    if (reservation.status !== "active") {
      return { reservation, alreadyFinalized: true, usageRecords: [] };
    }

    const breakdown = calculateBilledUnitsFromUsage(params.usage);
    const totalBilled = breakdown.totalBilledUnits;

    const period = reservation.allowancePeriodId
      ? await tx.allowancePeriod.findUnique({
          where: { id: reservation.allowancePeriodId },
        })
      : null;

    const account = reservation.creditAccountId
      ? await tx.creditAccount.findUnique({
          where: { id: reservation.creditAccountId },
        })
      : await ensureCreditAccount(tx, reservation.userId, reservation.workspaceId);

    const periodReservedAfterRelease = period
      ? Math.max(0, period.reservedUnits - reservation.reservedAllowanceUnits)
      : 0;

    const allowanceAvailable = period
      ? Math.max(
          0,
          period.grantedUnits +
            period.rolloverUnits -
            period.usedUnits -
            periodReservedAfterRelease
        )
      : 0;

    const allowanceToUse = Math.min(totalBilled, allowanceAvailable);
    const overflowNeeded = totalBilled - allowanceToUse;

    const [ledgerSumAgg, otherActivePrepaidAgg] = account
      ? await Promise.all([
          tx.creditLedgerEntry.aggregate({
            where: { accountId: account.id, status: "posted" },
            _sum: { amountUnits: true },
          }),
          tx.usageReservation.aggregate({
            where: {
              creditAccountId: account.id,
              status: "active",
              id: { not: reservation.id },
            },
            _sum: { reservedPrepaidUnits: true },
          }),
        ])
      : [{ _sum: { amountUnits: 0 } }, { _sum: { reservedPrepaidUnits: 0 } }];

    const prepaidBalance = ledgerSumAgg._sum.amountUnits ?? 0;
    const otherActivePrepaidReserved = otherActivePrepaidAgg._sum.reservedPrepaidUnits ?? 0;
    const prepaidAvailable = Math.max(0, prepaidBalance - otherActivePrepaidReserved);
    const prepaidToUse = Math.min(overflowNeeded, prepaidAvailable);
    const settledTotalUnits = allowanceToUse + prepaidToUse;

    // Mark reservation settled BEFORE calling debitUsageFromPrepaid so active-reservation sum excludes it
    const updatedReservation = await tx.usageReservation.update({
      where: { id: reservation.id },
      data: {
        status: "settled",
        settledTotalUnits,
        settledAllowanceUnits: allowanceToUse,
        settledPrepaidUnits: prepaidToUse,
        settledAt: now,
      },
    });

    if (period) {
      await tx.allowancePeriod.update({
        where: { id: period.id },
        data: {
          reservedUnits: periodReservedAfterRelease,
          usedUnits: period.usedUnits + allowanceToUse,
          ...(params.incrementTasksUsed ? { tasksUsed: period.tasksUsed + 1 } : {}),
        },
      });
    }

    if (prepaidToUse > 0) {
      await debitUsageFromPrepaid(tx, {
        userId: reservation.userId,
        workspaceId: reservation.workspaceId,
        amountUnits: prepaidToUse,
        idempotencyKey: `settle_res_${reservation.id}`,
        referenceType: reservation.referenceType,
        referenceId: reservation.referenceId ?? reservation.id,
        description: `Prepaid overflow usage for ${reservation.referenceType}`,
        metadata: {
          reservationId: reservation.id,
          totalBilledUnits: totalBilled,
          allowanceUnitsUsed: allowanceToUse,
        },
      });
    } else if (account) {
      await tx.creditAccount.update({
        where: { id: account.id },
        data: {
          cachedBalanceUnits: prepaidBalance,
          cachedReservedUnits: otherActivePrepaidReserved,
        },
      });
    }

    let remainingAllowance = allowanceToUse;
    let remainingPrepaid = prepaidToUse;
    const createdRecords: UsageRecord[] = [];

    for (let idx = 0; idx < breakdown.lines.length; idx++) {
      const line = breakdown.lines[idx]!;
      const lineAllowance = Math.min(line.billedUnits, remainingAllowance);
      remainingAllowance -= lineAllowance;
      const linePrepaid = Math.min(line.billedUnits - lineAllowance, remainingPrepaid);
      remainingPrepaid -= linePrepaid;

      const cost = await resolveUsageCost(tx, {
        provider: line.provider,
        model: line.model,
        promptTokens: line.promptTokens,
        completionTokens: line.completionTokens,
        totalTokens: line.totalTokens,
        reportedCostUsd: line.reportedCostUsd,
        now,
      });

      const unbilledOverageUnits = Math.max(
        0,
        line.billedUnits - lineAllowance - linePrepaid
      );

      const rec = await tx.usageRecord.create({
        data: {
          userId: reservation.userId,
          workspaceId: reservation.workspaceId,
          allowancePeriodId: period?.id ?? null,
          creditAccountId: account?.id ?? null,
          reservationId: reservation.id,
          conversationId: params.conversationId ?? null,
          specialistTaskId: params.specialistTaskId ?? null,
          resourceType: line.resourceType,
          quantity: line.quantity,
          unit: line.unit,
          billedUnits: line.billedUnits,
          allowanceUnitsUsed: lineAllowance,
          prepaidUnitsUsed: linePrepaid,
          provider: line.provider,
          model: line.model,
          promptTokens: line.promptTokens,
          completionTokens: line.completionTokens,
          totalTokens: line.totalTokens,
          costSource: cost.costSource,
          estimatedCostMicroUsd: cost.estimatedCostMicroUsd,
          actualCostMicroUsd: cost.actualCostMicroUsd,
          idempotencyKey: `usage_res_${reservation.id}_${idx}_${line.resourceType}`,
          metadataJson: {
            ...(params.metadata ?? {}),
            ...(unbilledOverageUnits > 0 ? { unbilledOverageUnits } : {}),
          } as object,
        },
      });
      createdRecords.push(rec);
    }

    return {
      reservation: updatedReservation,
      alreadyFinalized: false,
      usageRecords: createdRecords,
    };
  });
}

export async function recordUnbilledUsageEvent(
  db: DbClient,
  params: {
    userId: string;
    workspaceId: string;
    conversationId?: string | null;
    specialistTaskId?: string | null;
    resourceType: UsageResourceType;
    quantity: bigint;
    unit: string;
    provider?: string | null;
    model?: string | null;
    idempotencyKey: string;
    metadata?: Record<string, unknown>;
  }
): Promise<UsageRecord | null> {
  try {
    return await db.usageRecord.create({
      data: {
        userId: params.userId,
        workspaceId: params.workspaceId,
        conversationId: params.conversationId ?? null,
        specialistTaskId: params.specialistTaskId ?? null,
        resourceType: params.resourceType,
        quantity: params.quantity,
        unit: params.unit,
        billedUnits: 0,
        allowanceUnitsUsed: 0,
        prepaidUnitsUsed: 0,
        provider: params.provider ?? null,
        model: params.model ?? null,
        costSource: "unpriced",
        estimatedCostMicroUsd: null,
        actualCostMicroUsd: null,
        idempotencyKey: params.idempotencyKey,
        metadataJson: (params.metadata ?? {}) as object,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return null;
    }
    throw err;
  }
}

export async function releaseUsageReservation(
  db: DbClient,
  reservationId: string,
  reason = "released",
  targetStatus: "released" | "expired" = "released",
  now = new Date()
): Promise<{ reservation: UsageReservation; alreadyFinalized: boolean }> {
  const initialRes = await db.usageReservation.findUnique({
    where: { id: reservationId },
  });
  if (!initialRes) {
    throw new AppError(404, "reservation_not_found", "Usage reservation not found.");
  }

  return runInTx(db, async (tx) => {
    await lockReservationDependencies(tx, initialRes);

    const reservation = await tx.usageReservation.findUniqueOrThrow({
      where: { id: initialRes.id },
    });
    if (reservation.status !== "active") {
      return { reservation, alreadyFinalized: true };
    }

    const updated = await tx.usageReservation.update({
      where: { id: reservation.id },
      data: {
        status: targetStatus,
        releasedAt: now,
        metadataJson: {
          ...((reservation.metadataJson as Record<string, unknown>) ?? {}),
          releaseReason: reason,
        },
      },
    });

    if (reservation.allowancePeriodId && reservation.reservedAllowanceUnits > 0) {
      const period = await tx.allowancePeriod.findUnique({
        where: { id: reservation.allowancePeriodId },
      });
      if (period) {
        await tx.allowancePeriod.update({
          where: { id: period.id },
          data: {
            reservedUnits: Math.max(
              0,
              period.reservedUnits - reservation.reservedAllowanceUnits
            ),
          },
        });
      }
    }

    if (reservation.creditAccountId) {
      const activeReservedAgg = await tx.usageReservation.aggregate({
        where: { creditAccountId: reservation.creditAccountId, status: "active" },
        _sum: { reservedPrepaidUnits: true },
      });
      await tx.creditAccount.update({
        where: { id: reservation.creditAccountId },
        data: {
          cachedReservedUnits: activeReservedAgg._sum.reservedPrepaidUnits ?? 0,
        },
      });
    }

    return { reservation: updated, alreadyFinalized: false };
  });
}

export async function findActiveReservationByReference(
  db: DbClient,
  referenceType: string,
  referenceId: string
): Promise<UsageReservation | null> {
  return db.usageReservation.findFirst({
    where: {
      referenceType,
      referenceId,
      status: "active",
    },
    orderBy: { createdAt: "desc" },
  });
}

export async function releaseUsageReservationByReference(
  db: DbClient,
  referenceType: string,
  referenceId: string,
  reason: string
): Promise<boolean> {
  const active = await findActiveReservationByReference(db, referenceType, referenceId);
  if (!active) return false;
  const res = await releaseUsageReservation(db, active.id, reason, "released");
  return !res.alreadyFinalized;
}

export async function releaseExpiredReservations(
  prisma: PrismaClient,
  now = new Date()
): Promise<{ releasedCount: number }> {
  const expired = await prisma.usageReservation.findMany({
    where: {
      status: "active",
      expiresAt: { lte: now },
    },
    select: { id: true },
  });

  let releasedCount = 0;
  for (const row of expired) {
    const res = await releaseUsageReservation(
      prisma,
      row.id,
      "reservation_expired",
      "expired",
      now
    );
    if (!res.alreadyFinalized) {
      releasedCount += 1;
    }
  }

  return { releasedCount };
}

export async function getUsageSummary(
  prisma: PrismaClient,
  userId: string,
  workspaceId: string,
  filters: { from?: string; to?: string } = {}
) {
  const now = new Date();
  const ent = await resolveUserEntitlements(prisma, userId, workspaceId, now);

  const fromDate = filters.from
    ? new Date(filters.from)
    : new Date(ent.allowance.periodStart);
  const toDate = filters.to ? new Date(filters.to) : now;

  const grouped = await prisma.usageRecord.groupBy({
    by: ["resourceType"],
    where: {
      userId,
      workspaceId,
      createdAt: {
        gte: fromDate,
        lte: toDate,
      },
    },
    _count: { _all: true },
    _sum: {
      quantity: true,
      billedUnits: true,
      allowanceUnitsUsed: true,
      prepaidUnitsUsed: true,
      estimatedCostMicroUsd: true,
      actualCostMicroUsd: true,
    },
  });

  const byResourceType = grouped.map((g) => ({
    resourceType: g.resourceType,
    count: g._count._all,
    totalQuantity: Number(g._sum.quantity ?? 0n),
    billedUnits: g._sum.billedUnits ?? 0,
    allowanceUnitsUsed: g._sum.allowanceUnitsUsed ?? 0,
    prepaidUnitsUsed: g._sum.prepaidUnitsUsed ?? 0,
    estimatedCostMicroUsd: g._sum.estimatedCostMicroUsd ?? null,
    actualCostMicroUsd: g._sum.actualCostMicroUsd ?? null,
  }));

  const totalsRaw = byResourceType.reduce(
    (acc, item) => ({
      recordsCount: acc.recordsCount + item.count,
      billedUnits: acc.billedUnits + item.billedUnits,
      allowanceUnitsUsed: acc.allowanceUnitsUsed + item.allowanceUnitsUsed,
      prepaidUnitsUsed: acc.prepaidUnitsUsed + item.prepaidUnitsUsed,
      estimatedCostMicroUsd:
        acc.estimatedCostMicroUsd + (item.estimatedCostMicroUsd ?? 0),
      actualCostMicroUsd: acc.actualCostMicroUsd + (item.actualCostMicroUsd ?? 0),
      hasEstimated: acc.hasEstimated || item.estimatedCostMicroUsd !== null,
      hasActual: acc.hasActual || item.actualCostMicroUsd !== null,
    }),
    {
      recordsCount: 0,
      billedUnits: 0,
      allowanceUnitsUsed: 0,
      prepaidUnitsUsed: 0,
      estimatedCostMicroUsd: 0,
      actualCostMicroUsd: 0,
      hasEstimated: false,
      hasActual: false,
    }
  );

  const totals = {
    recordsCount: totalsRaw.recordsCount,
    billedUnits: totalsRaw.billedUnits,
    allowanceUnitsUsed: totalsRaw.allowanceUnitsUsed,
    prepaidUnitsUsed: totalsRaw.prepaidUnitsUsed,
    estimatedCostMicroUsd: totalsRaw.hasEstimated
      ? totalsRaw.estimatedCostMicroUsd
      : null,
    actualCostMicroUsd: totalsRaw.hasActual ? totalsRaw.actualCostMicroUsd : null,
  };

  return {
    window: {
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
      periodStart: ent.allowance.periodStart,
      periodEnd: ent.allowance.periodEnd,
    },
    allowance: ent.allowance,
    credits: ent.credits,
    quotas: ent.quotas,
    totals,
    byResourceType,
  };
}

export async function listUsageHistory(
  prisma: PrismaClient,
  userId: string,
  workspaceId: string,
  query: UsageHistoryQueryInput
) {
  const where: Prisma.UsageRecordWhereInput = {
    userId,
    workspaceId,
    ...(query.resourceType ? { resourceType: query.resourceType } : {}),
    ...(query.from || query.to
      ? {
          createdAt: {
            ...(query.from ? { gte: new Date(query.from) } : {}),
            ...(query.to ? { lte: new Date(query.to) } : {}),
          },
        }
      : {}),
  };

  const rows = await prisma.usageRecord.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: query.limit + 1,
    ...(query.cursor
      ? { cursor: { id: query.cursor }, skip: 1 }
      : { skip: query.offset }),
  });

  const hasMore = rows.length > query.limit;
  const items = rows.slice(0, query.limit).map(serializeUsageRecord);
  const nextCursor = hasMore ? items[items.length - 1]?.id ?? null : null;

  return {
    items,
    hasMore,
    nextCursor,
  };
}
