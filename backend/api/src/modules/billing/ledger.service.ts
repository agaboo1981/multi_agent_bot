import {
  Prisma,
  type CreditAccount,
  type CreditEntryStatus,
  type CreditEntryType,
  type CreditLedgerEntry,
  type PrismaClient,
} from "@prisma/client";
import { AppError } from "../../shared/errors.js";
import type { CreditLedgerQueryInput } from "./billing.schemas.js";
import type { DbClient } from "./plans.service.js";

export async function runInTx<T>(
  db: DbClient,
  fn: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  if ("$transaction" in db && typeof (db as PrismaClient).$transaction === "function") {
    return (db as PrismaClient).$transaction((tx) => fn(tx));
  }
  return fn(db as Prisma.TransactionClient);
}

export async function lockCreditAccount(
  tx: Prisma.TransactionClient,
  accountId: string
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM credit_accounts WHERE id = ${accountId}::uuid FOR UPDATE`;
}

export async function ensureCreditAccount(
  db: DbClient,
  userId: string,
  workspaceId: string
): Promise<CreditAccount> {
  const existing = await db.creditAccount.findUnique({
    where: { userId_workspaceId: { userId, workspaceId } },
  });
  if (existing) {
    return existing;
  }

  await db.creditAccount.createMany({
    data: [{ userId, workspaceId }],
    skipDuplicates: true,
  });

  return db.creditAccount.findUniqueOrThrow({
    where: { userId_workspaceId: { userId, workspaceId } },
  });
}

export interface PostLedgerEntryInput {
  userId: string;
  workspaceId: string;
  entryType: CreditEntryType;
  amountUnits: number;
  idempotencyKey: string;
  status?: CreditEntryStatus;
  referenceType?: string;
  referenceId?: string;
  description?: string;
  expiresAt?: Date | null;
  metadata?: Record<string, unknown>;
}

export interface PostLedgerEntryResult {
  entry: CreditLedgerEntry;
  deduplicated: boolean;
  balanceUnits: number;
  activeReservedUnits: number;
}

export function serializeCreditLedgerEntry(entry: CreditLedgerEntry) {
  return {
    id: entry.id,
    accountId: entry.accountId,
    userId: entry.userId,
    workspaceId: entry.workspaceId,
    entryType: entry.entryType,
    status: entry.status,
    amountUnits: entry.amountUnits,
    balanceAfterUnits: entry.balanceAfterUnits,
    idempotencyKey: entry.idempotencyKey,
    referenceType: entry.referenceType,
    referenceId: entry.referenceId,
    description: entry.description,
    expiresAt: entry.expiresAt?.toISOString() ?? null,
    metadata: entry.metadataJson,
    createdAt: entry.createdAt.toISOString(),
  };
}

function assertValidEntrySign(entryType: CreditEntryType, amountUnits: number): void {
  if (!Number.isInteger(amountUnits) || amountUnits === 0) {
    throw new AppError(
      400,
      "invalid_credit_amount",
      "Ledger entry amountUnits must be a non-zero integer."
    );
  }
  if (
    (entryType === "top_up" || entryType === "bonus_grant" || entryType === "refund") &&
    amountUnits < 0
  ) {
    throw new AppError(
      400,
      "invalid_credit_amount",
      `Ledger entry type '${entryType}' must have a positive amountUnits.`
    );
  }
  if (
    (entryType === "usage_debit" ||
      entryType === "reversal" ||
      entryType === "expiration") &&
    amountUnits > 0
  ) {
    throw new AppError(
      400,
      "invalid_credit_amount",
      `Ledger entry type '${entryType}' must have a negative amountUnits.`
    );
  }
}

export async function postLedgerEntry(
  db: DbClient,
  input: PostLedgerEntryInput
): Promise<PostLedgerEntryResult> {
  assertValidEntrySign(input.entryType, input.amountUnits);
  const status: CreditEntryStatus = input.status ?? "posted";

  // Ensure account row exists before locking inside transaction so skipDuplicates never aborts tx
  const preAccount = await ensureCreditAccount(db, input.userId, input.workspaceId);

  return runInTx(db, async (tx) => {
    await lockCreditAccount(tx, preAccount.id);

    const existing = await tx.creditLedgerEntry.findUnique({
      where: {
        accountId_idempotencyKey: {
          accountId: preAccount.id,
          idempotencyKey: input.idempotencyKey,
        },
      },
    });

    const [sumAgg, activeReservedAgg] = await Promise.all([
      tx.creditLedgerEntry.aggregate({
        where: { accountId: preAccount.id, status: "posted" },
        _sum: { amountUnits: true },
      }),
      tx.usageReservation.aggregate({
        where: { creditAccountId: preAccount.id, status: "active" },
        _sum: { reservedPrepaidUnits: true },
      }),
    ]);

    const currentBalance = sumAgg._sum.amountUnits ?? 0;
    const activeReserved = activeReservedAgg._sum.reservedPrepaidUnits ?? 0;

    if (existing) {
      return {
        entry: existing,
        deduplicated: true,
        balanceUnits: currentBalance,
        activeReservedUnits: activeReserved,
      };
    }

    if (status === "posted" && input.amountUnits < 0) {
      const nextBalance = currentBalance + input.amountUnits;
      if (input.entryType === "usage_debit" || input.entryType === "adjustment") {
        if (nextBalance - activeReserved < 0) {
          throw new AppError(
            402,
            "insufficient_credits",
            "Insufficient prepaid credit balance."
          );
        }
      } else if (nextBalance < 0) {
        throw new AppError(
          409,
          "insufficient_credits",
          "Ledger debit would cause negative credit balance."
        );
      }
    }

    const nextBalance =
      status === "posted" ? currentBalance + input.amountUnits : currentBalance;

    const entry = await tx.creditLedgerEntry.create({
      data: {
        accountId: preAccount.id,
        userId: input.userId,
        workspaceId: input.workspaceId,
        entryType: input.entryType,
        status,
        amountUnits: input.amountUnits,
        balanceAfterUnits: nextBalance,
        idempotencyKey: input.idempotencyKey,
        referenceType: input.referenceType ?? null,
        referenceId: input.referenceId ?? null,
        description: input.description ?? null,
        expiresAt: input.expiresAt ?? null,
        metadataJson: (input.metadata ?? {}) as object,
      },
    });

    await tx.creditAccount.update({
      where: { id: preAccount.id },
      data: {
        cachedBalanceUnits: nextBalance,
        cachedReservedUnits: activeReserved,
      },
    });

    return {
      entry,
      deduplicated: false,
      balanceUnits: nextBalance,
      activeReservedUnits: activeReserved,
    };
  });
}

export async function creditPrepaidTopUp(
  db: DbClient,
  params: {
    userId: string;
    workspaceId: string;
    amountUnits: number;
    idempotencyKey: string;
    entryType?: "top_up" | "bonus_grant";
    referenceType?: string;
    referenceId?: string;
    description?: string;
    expiresAt?: Date | null;
    metadata?: Record<string, unknown>;
  }
): Promise<PostLedgerEntryResult> {
  return postLedgerEntry(db, {
    userId: params.userId,
    workspaceId: params.workspaceId,
    entryType: params.entryType ?? "top_up",
    amountUnits: Math.abs(Math.trunc(params.amountUnits)),
    idempotencyKey: params.idempotencyKey,
    referenceType: params.referenceType,
    referenceId: params.referenceId,
    description: params.description,
    expiresAt: params.expiresAt,
    metadata: params.metadata,
  });
}

export async function debitUsageFromPrepaid(
  db: DbClient,
  params: {
    userId: string;
    workspaceId: string;
    amountUnits: number;
    idempotencyKey: string;
    referenceType?: string;
    referenceId?: string;
    description?: string;
    metadata?: Record<string, unknown>;
  }
): Promise<PostLedgerEntryResult> {
  if (!Number.isInteger(params.amountUnits) || params.amountUnits <= 0) {
    throw new AppError(
      400,
      "invalid_credit_amount",
      "Usage debit amountUnits must be a positive integer."
    );
  }
  return postLedgerEntry(db, {
    userId: params.userId,
    workspaceId: params.workspaceId,
    entryType: "usage_debit",
    amountUnits: -params.amountUnits,
    idempotencyKey: params.idempotencyKey,
    referenceType: params.referenceType,
    referenceId: params.referenceId,
    description: params.description,
    metadata: params.metadata,
  });
}

export async function recordRefundOrReversal(
  db: DbClient,
  params: {
    userId: string;
    workspaceId: string;
    kind: "refund" | "reversal";
    amountUnits: number;
    idempotencyKey: string;
    referenceType?: string;
    referenceId?: string;
    description?: string;
    metadata?: Record<string, unknown>;
  }
): Promise<PostLedgerEntryResult> {
  if (!Number.isInteger(params.amountUnits) || params.amountUnits <= 0) {
    throw new AppError(
      400,
      "invalid_credit_amount",
      "Refund or reversal amountUnits must be a positive integer."
    );
  }
  return postLedgerEntry(db, {
    userId: params.userId,
    workspaceId: params.workspaceId,
    entryType: params.kind,
    amountUnits: params.kind === "refund" ? params.amountUnits : -params.amountUnits,
    idempotencyKey: params.idempotencyKey,
    referenceType: params.referenceType,
    referenceId: params.referenceId,
    description: params.description,
    metadata: params.metadata,
  });
}

export async function getCreditBalance(
  db: DbClient,
  userId: string,
  workspaceId: string
) {
  const account = await ensureCreditAccount(db, userId, workspaceId);
  const [sumAgg, activeReservedAgg] = await Promise.all([
    db.creditLedgerEntry.aggregate({
      where: { accountId: account.id, status: "posted" },
      _sum: { amountUnits: true },
    }),
    db.usageReservation.aggregate({
      where: { creditAccountId: account.id, status: "active" },
      _sum: { reservedPrepaidUnits: true },
    }),
  ]);
  const balanceUnits = sumAgg._sum.amountUnits ?? 0;
  const reservedUnits = activeReservedAgg._sum.reservedPrepaidUnits ?? 0;
  return {
    accountId: account.id,
    userId,
    workspaceId,
    balanceUnits,
    reservedUnits,
    availableUnits: Math.max(0, balanceUnits - reservedUnits),
    cachedBalanceUnits: account.cachedBalanceUnits,
    cachedReservedUnits: account.cachedReservedUnits,
    lastReconciledAt: account.lastReconciledAt?.toISOString() ?? null,
  };
}

export async function reconcileCreditAccount(
  prisma: PrismaClient,
  userId: string,
  workspaceId: string
) {
  const preAccount = await ensureCreditAccount(prisma, userId, workspaceId);
  return prisma.$transaction(async (tx) => {
    await lockCreditAccount(tx, preAccount.id);

    const account = await tx.creditAccount.findUniqueOrThrow({
      where: { id: preAccount.id },
    });

    const [sumAgg, activeReservedAgg] = await Promise.all([
      tx.creditLedgerEntry.aggregate({
        where: { accountId: account.id, status: "posted" },
        _sum: { amountUnits: true },
      }),
      tx.usageReservation.aggregate({
        where: { creditAccountId: account.id, status: "active" },
        _sum: { reservedPrepaidUnits: true },
      }),
    ]);

    const computedBalanceUnits = sumAgg._sum.amountUnits ?? 0;
    const activeReservedUnits = activeReservedAgg._sum.reservedPrepaidUnits ?? 0;
    const driftUnits = computedBalanceUnits - account.cachedBalanceUnits;
    const now = new Date();

    await tx.creditAccount.update({
      where: { id: account.id },
      data: {
        cachedBalanceUnits: computedBalanceUnits,
        cachedReservedUnits: activeReservedUnits,
        lastReconciledAt: now,
      },
    });

    return {
      accountId: account.id,
      userId,
      workspaceId,
      previousCachedBalanceUnits: account.cachedBalanceUnits,
      computedBalanceUnits,
      activeReservedUnits,
      availableUnits: Math.max(0, computedBalanceUnits - activeReservedUnits),
      driftUnits,
      reconciled: true,
      reconciledAt: now.toISOString(),
    };
  });
}

export async function expireDuePrepaidCredits(
  prisma: PrismaClient,
  now = new Date()
): Promise<{
  expiredAccounts: number;
  expiredEntries: number;
  expiredUnits: number;
}> {
  const dueAccountRows = await prisma.creditLedgerEntry.findMany({
    where: {
      entryType: { in: ["top_up", "bonus_grant"] },
      status: "posted",
      expiresAt: { lte: now },
    },
    select: { accountId: true },
    distinct: ["accountId"],
  });

  if (dueAccountRows.length === 0) {
    return { expiredAccounts: 0, expiredEntries: 0, expiredUnits: 0 };
  }

  let expiredAccounts = 0;
  let expiredEntries = 0;
  let expiredUnits = 0;

  for (const row of dueAccountRows) {
    const res = await prisma.$transaction(async (tx) => {
      await lockCreditAccount(tx, row.accountId);

      const account = await tx.creditAccount.findUnique({
        where: { id: row.accountId },
      });
      if (!account) {
        return { entries: 0, units: 0 };
      }

      const [allSumAgg, unexpiredSumAgg, activeReservedAgg, expiredGrants] =
        await Promise.all([
          tx.creditLedgerEntry.aggregate({
            where: { accountId: account.id, status: "posted" },
            _sum: { amountUnits: true },
          }),
          tx.creditLedgerEntry.aggregate({
            where: {
              accountId: account.id,
              status: "posted",
              amountUnits: { gt: 0 },
              OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            },
            _sum: { amountUnits: true },
          }),
          tx.usageReservation.aggregate({
            where: { creditAccountId: account.id, status: "active" },
            _sum: { reservedPrepaidUnits: true },
          }),
          tx.creditLedgerEntry.findMany({
            where: {
              accountId: account.id,
              entryType: { in: ["top_up", "bonus_grant"] },
              status: "posted",
              amountUnits: { gt: 0 },
              expiresAt: { lte: now },
            },
            orderBy: { createdAt: "asc" },
          }),
        ]);

      const currentBalance = allSumAgg._sum.amountUnits ?? 0;
      const unexpiredPositive = unexpiredSumAgg._sum.amountUnits ?? 0;
      const activeReserved = activeReservedAgg._sum.reservedPrepaidUnits ?? 0;

      // FIFO expiration: only credits not backed by unexpired grants and not actively reserved expire
      let remainingToExpire = Math.max(
        0,
        currentBalance - unexpiredPositive - activeReserved
      );

      if (remainingToExpire === 0) {
        return { entries: 0, units: 0 };
      }

      const existingExpirationKeys = new Set(
        (
          await tx.creditLedgerEntry.findMany({
            where: {
              accountId: account.id,
              entryType: "expiration",
              status: "posted",
            },
            select: { idempotencyKey: true },
          })
        ).map((e) => e.idempotencyKey)
      );

      let runningBalance = currentBalance;
      let accountExpiredEntries = 0;
      let accountExpiredUnits = 0;

      for (const grant of expiredGrants) {
        if (remainingToExpire <= 0) break;
        const idemKey = `expire:${grant.id}`;
        if (existingExpirationKeys.has(idemKey)) continue;

        const expireAmt = Math.min(grant.amountUnits, remainingToExpire);
        if (expireAmt <= 0) continue;

        runningBalance -= expireAmt;
        remainingToExpire -= expireAmt;

        await tx.creditLedgerEntry.create({
          data: {
            accountId: account.id,
            userId: account.userId,
            workspaceId: account.workspaceId,
            entryType: "expiration",
            status: "posted",
            amountUnits: -expireAmt,
            balanceAfterUnits: runningBalance,
            idempotencyKey: idemKey,
            referenceType: "credit_expiration",
            referenceId: grant.id,
            description: `Expired unused prepaid credits from ${grant.entryType}`,
            metadataJson: {
              sourceEntryId: grant.id,
              expiredAt: now.toISOString(),
            },
          },
        });

        accountExpiredEntries += 1;
        accountExpiredUnits += expireAmt;
      }

      if (accountExpiredEntries > 0) {
        await tx.creditAccount.update({
          where: { id: account.id },
          data: {
            cachedBalanceUnits: runningBalance,
            cachedReservedUnits: activeReserved,
          },
        });
      }

      return { entries: accountExpiredEntries, units: accountExpiredUnits };
    });

    if (res.entries > 0) {
      expiredAccounts += 1;
      expiredEntries += res.entries;
      expiredUnits += res.units;
    }
  }

  return { expiredAccounts, expiredEntries, expiredUnits };
}

export async function listCreditLedger(
  prisma: PrismaClient,
  userId: string,
  workspaceId: string,
  query: CreditLedgerQueryInput
) {
  const account = await ensureCreditAccount(prisma, userId, workspaceId);
  const where: Prisma.CreditLedgerEntryWhereInput = {
    accountId: account.id,
    userId,
    workspaceId,
    ...(query.entryType ? { entryType: query.entryType } : {}),
    ...(query.status ? { status: query.status } : {}),
  };

  const rows = await prisma.creditLedgerEntry.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: query.limit + 1,
    ...(query.cursor
      ? { cursor: { id: query.cursor }, skip: 1 }
      : { skip: query.offset }),
  });

  const hasMore = rows.length > query.limit;
  const items = rows.slice(0, query.limit).map(serializeCreditLedgerEntry);
  const nextCursor = hasMore ? items[items.length - 1]?.id ?? null : null;

  return {
    items,
    hasMore,
    nextCursor,
  };
}
