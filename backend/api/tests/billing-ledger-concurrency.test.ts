import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { ensureCurrentAllowancePeriod } from "../src/modules/billing/allowances.service.js";
import {
  creditPrepaidTopUp,
  debitUsageFromPrepaid,
  expireDuePrepaidCredits,
  getCreditBalance,
  reconcileCreditAccount,
  recordRefundOrReversal,
} from "../src/modules/billing/ledger.service.js";
import { ensureDefaultBillingCatalog } from "../src/modules/billing/plans.service.js";
import {
  releaseUsageReservation,
  reserveUsageBudget,
  settleUsageReservation,
} from "../src/modules/billing/usage.service.js";
import {
  createTestPrisma,
  registerTestUser,
  resetDatabase,
  TEST_INTERNAL_SECRET,
} from "./helpers/test-app.js";

function testClerkResolver(request: FastifyRequest) {
  const header = request.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(header.slice("Bearer ".length).trim(), "base64url").toString("utf-8")
    );
    return parsed?.clerkUserId ? parsed : null;
  } catch {
    return null;
  }
}

describe("Milestone 7 — Immutable Credit Ledger & Concurrency Stress Tests", () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;

  beforeAll(async () => {
    prisma = createTestPrisma();
    await prisma.$connect();
    await resetDatabase(prisma);
    app = await buildApp({
      prisma,
      clerkAuthResolver: testClerkResolver,
      internalServiceSecret: TEST_INTERNAL_SECRET,
    });
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  it("enforces ledger idempotency, allowance-first then prepaid-overflow settlement, and exact account reconciliation", async () => {
    const user = await registerTestUser(app, "ledger1@example.com", "LedgerOne");
    await ensureDefaultBillingCatalog(prisma);

    // Grant prepaid top-up twice with the same idempotencyKey -> deduplicated!
    const top1 = await creditPrepaidTopUp(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      amountUnits: 500,
      idempotencyKey: "topup-idem-key-1",
      description: "Starter pack",
    });
    const top2 = await creditPrepaidTopUp(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      amountUnits: 500,
      idempotencyKey: "topup-idem-key-1",
      description: "Starter pack",
    });
    expect(top1.deduplicated).toBe(false);
    expect(top2.deduplicated).toBe(true);
    expect(top2.entry.id).toBe(top1.entry.id);

    // Leave only 100 units of weekly allowance available (10000 granted, 9900 used)
    const period = await ensureCurrentAllowancePeriod(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
    });
    await prisma.allowancePeriod.update({
      where: { id: period.id },
      data: { usedUnits: 9900 },
    });

    // Reserve 250 units -> 100 from weekly allowance + 150 from prepaid credits
    const reserved = await reserveUsageBudget(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      referenceType: "specialist_task",
      idempotencyKey: "overflow-res-1",
      estimatedUnits: 250,
    });
    expect(reserved.reservation.reservedAllowanceUnits).toBe(100);
    expect(reserved.reservation.reservedPrepaidUnits).toBe(150);

    // Settle for 180 units (10000 tokens -> 100 units, plus 25*1 + 5*11 = 80? Let's use 15500 tokens + 1 request = 155 + 25 = 180 units)
    const settled = await settleUsageReservation(prisma, {
      reservationId: reserved.reservation.id,
      usage: { totalTokens: 15500, specialistExecutions: 1 },
    });
    expect(settled.reservation.settledTotalUnits).toBe(180);
    expect(settled.reservation.settledAllowanceUnits).toBe(100);
    expect(settled.reservation.settledPrepaidUnits).toBe(80);

    const balAfter = await getCreditBalance(prisma, user.userId, user.workspaceId);
    expect(balAfter.balanceUnits).toBe(420); // 500 - 80
    expect(balAfter.reservedUnits).toBe(0);
    expect(balAfter.availableUnits).toBe(420);

    // Refund +50 units and verify balance updates to 470
    await recordRefundOrReversal(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      kind: "refund",
      amountUnits: 50,
      idempotencyKey: "refund-50",
      description: "Service credit adjustment",
    });

    // Perturb cachedBalanceUnits artificially to verify reconcileCreditAccount repairs drift from SUM(posted)
    await prisma.creditAccount.update({
      where: { id: balAfter.accountId },
      data: { cachedBalanceUnits: 999999 },
    });

    const reconciled = await reconcileCreditAccount(
      prisma,
      user.userId,
      user.workspaceId
    );
    expect(reconciled.computedBalanceUnits).toBe(470);
    expect(reconciled.driftUnits).toBe(470 - 999999);

    const accountAfter = await prisma.creditAccount.findUniqueOrThrow({
      where: { id: balAfter.accountId },
    });
    expect(accountAfter.cachedBalanceUnits).toBe(470);
  });

  it("expires only unspent expired prepaid credits via FIFO without affecting unexpired grants or going negative", async () => {
    const user = await registerTestUser(app, "expire@example.com", "ExpireUser");
    const now = new Date("2026-12-03T12:00:00Z");
    const pastExpiry = new Date("2026-12-01T00:00:00Z");
    const futureExpiry = new Date("2027-01-15T00:00:00Z");

    // Grant 1000 expiring in the past, spend 700, and grant 500 expiring in the future
    await creditPrepaidTopUp(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      amountUnits: 1000,
      idempotencyKey: "exp-grant-1",
      expiresAt: pastExpiry,
    });
    await debitUsageFromPrepaid(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      amountUnits: 700,
      idempotencyKey: "exp-debit-1",
    });
    await creditPrepaidTopUp(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      amountUnits: 500,
      idempotencyKey: "exp-grant-2",
      expiresAt: futureExpiry,
    });

    // Balance is 800 (300 from expired grant + 500 from unexpired grant)
    const expRes1 = await expireDuePrepaidCredits(prisma, now);
    expect(expRes1.expiredEntries).toBe(1);
    expect(expRes1.expiredUnits).toBe(300);

    // Running again is 100% idempotent
    const expRes2 = await expireDuePrepaidCredits(prisma, now);
    expect(expRes2.expiredEntries).toBe(0);
    expect(expRes2.expiredUnits).toBe(0);

    const finalBal = await getCreditBalance(prisma, user.userId, user.workspaceId);
    expect(finalBal.balanceUnits).toBe(500);
  });

  it("prevents negative balances and double-spending under parallel Promise.all reserveUsageBudget stress", async () => {
    const user = await registerTestUser(app, "conc-res@example.com", "ConcRes");
    await ensureDefaultBillingCatalog(prisma);

    // Leave 300 allowance units + 250 prepaid units = 550 total budget
    const period = await ensureCurrentAllowancePeriod(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
    });
    await prisma.allowancePeriod.update({
      where: { id: period.id },
      data: { usedUnits: 9700 },
    });
    await creditPrepaidTopUp(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      amountUnits: 250,
      idempotencyKey: "conc-topup-250",
    });

    // Fire 10 concurrent reservations of 200 units each (total attempted = 2000 vs 550 available)
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, idx) =>
        reserveUsageBudget(prisma, {
          userId: user.userId,
          workspaceId: user.workspaceId,
          referenceType: "twin_message",
          idempotencyKey: `parallel-res-${idx}`,
          estimatedUnits: 200,
        })
      )
    );

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    // Exactly 2 * 200 = 400 <= 550 can succeed; remaining 8 must fail cleanly with 402
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(8);
    for (const rej of rejected) {
      if (rej.status === "rejected") {
        expect((rej.reason as { statusCode?: number }).statusCode).toBe(402);
      }
    }

    const updatedPeriod = await prisma.allowancePeriod.findUniqueOrThrow({
      where: { id: period.id },
    });
    const updatedBal = await getCreditBalance(prisma, user.userId, user.workspaceId);
    expect(updatedPeriod.reservedUnits).toBe(300); // all 300 allowance reserved first
    expect(updatedBal.reservedUnits).toBe(100); // remaining 100 reserved on prepaid
    expect(updatedBal.availableUnits).toBe(150); // 250 - 100 = 150
    expect(updatedPeriod.usedUnits + updatedPeriod.reservedUnits).toBeLessThanOrEqual(
      updatedPeriod.grantedUnits + updatedPeriod.rolloverUnits
    );
  });

  it("prevents negative prepaid balance under parallel Promise.all debitUsageFromPrepaid stress", async () => {
    const user = await registerTestUser(app, "conc-deb@example.com", "ConcDeb");
    await creditPrepaidTopUp(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      amountUnits: 350,
      idempotencyKey: "conc-deb-topup-350",
    });

    // Fire 10 concurrent debits of 100 units each against 350 balance -> ONLY 3 can succeed
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, idx) =>
        debitUsageFromPrepaid(prisma, {
          userId: user.userId,
          workspaceId: user.workspaceId,
          amountUnits: 100,
          idempotencyKey: `parallel-debit-${idx}`,
        })
      )
    );

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(3);
    expect(rejected).toHaveLength(7);

    const bal = await getCreditBalance(prisma, user.userId, user.workspaceId);
    expect(bal.balanceUnits).toBe(50);
    expect(bal.balanceUnits).toBeGreaterThanOrEqual(0);
    expect(bal.cachedBalanceUnits).toBe(50);

    const agg = await prisma.creditLedgerEntry.aggregate({
      where: { accountId: bal.accountId, status: "posted" },
      _sum: { amountUnits: true },
    });
    expect(agg._sum.amountUnits).toBe(50);
  });

  it("guarantees single settlement/release and single rolling period creation under concurrent Promise.all races", async () => {
    const user = await registerTestUser(app, "conc-race@example.com", "ConcRace");
    await ensureDefaultBillingCatalog(prisma);

    const period = await ensureCurrentAllowancePeriod(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
    });
    await prisma.allowancePeriod.update({
      where: { id: period.id },
      data: { usedUnits: 9980 },
    });
    await creditPrepaidTopUp(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      amountUnits: 200,
      idempotencyKey: "race-topup-200",
    });

    const res = await reserveUsageBudget(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      referenceType: "twin_message",
      idempotencyKey: "race-res-1",
      estimatedUnits: 100,
    });

    // Race 5 parallel settlements + 3 parallel releases on the exact same reservation
    const settleOutcomes = await Promise.all([
      settleUsageReservation(prisma, {
        reservationId: res.reservation.id,
        usage: { totalTokens: 6000, aiRequests: 1 }, // 60 + 5 = 65 units
      }),
      settleUsageReservation(prisma, {
        reservationId: res.reservation.id,
        usage: { totalTokens: 6000, aiRequests: 1 },
      }),
      settleUsageReservation(prisma, {
        reservationId: res.reservation.id,
        usage: { totalTokens: 6000, aiRequests: 1 },
      }),
      releaseUsageReservation(prisma, res.reservation.id, "race_release_1"),
      releaseUsageReservation(prisma, res.reservation.id, "race_release_2"),
    ]);

    const finalizedWinners = settleOutcomes.filter((o) => !o.alreadyFinalized);
    expect(finalizedWinners).toHaveLength(1);

    const usageRecordsCount = await prisma.usageRecord.count({
      where: { reservationId: res.reservation.id },
    });
    // Either 2 records (if a settle won: ai_tokens + ai_request) or 0 (if a release won)
    expect([0, 2]).toContain(usageRecordsCount);

    // Concurrent rolling period creation at exact rollover timestamp creates ONLY 1 period
    const nextWeek = new Date(period.periodEnd.getTime() + 5000);
    const createdPeriods = await Promise.all(
      Array.from({ length: 8 }, () =>
        ensureCurrentAllowancePeriod(prisma, {
          userId: user.userId,
          workspaceId: user.workspaceId,
          now: nextWeek,
        })
      )
    );
    const uniqueIds = new Set(createdPeriods.map((p) => p.id));
    expect(uniqueIds.size).toBe(1);
    expect(createdPeriods[0].periodIndex).toBe(period.periodIndex + 1);
  });
});
