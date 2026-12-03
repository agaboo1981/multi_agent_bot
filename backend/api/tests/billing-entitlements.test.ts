import type { PrismaClient } from "@prisma/client";
import type { Queue, Worker } from "bullmq";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import {
  createBillingQueue,
  createBillingWorker,
  processBillingMaintenanceJob,
} from "../src/modules/billing/billing.queue.js";
import {
  computeRollingWindow,
  ensureCurrentAllowancePeriod,
  processDueRollingAllowanceResets,
  WEEK_MS,
} from "../src/modules/billing/allowances.service.js";
import { creditPrepaidTopUp } from "../src/modules/billing/ledger.service.js";
import {
  ensureDefaultBillingCatalog,
  PRO_MONTHLY_PLAN_CODE,
} from "../src/modules/billing/plans.service.js";
import {
  activateOrRenewSubscription,
  markSubscriptionPastDue,
  suspendSubscription,
  sweepExpiredSubscriptions,
} from "../src/modules/billing/subscriptions.service.js";
import {
  reserveUsageBudget,
  settleUsageReservation,
} from "../src/modules/billing/usage.service.js";
import type { SpecialistTaskJobData } from "../src/modules/tasks/task.queue.js";
import { processSpecialistTask } from "../src/modules/tasks/task.queue.js";
import type { TwinReplyJobData } from "../src/modules/twin/twin.queue.js";
import { processTwinReply } from "../src/modules/twin/twin.queue.js";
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

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null) return val;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("Timed out waiting for BullMQ billing maintenance job.");
}

describe("Milestone 7 — Billing Catalog, Entitlements, Rolling Allowances & Usage Metering", () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;
  const twinAddMock = vi.fn(async () => ({ id: "twin-job" }));
  const taskAddMock = vi.fn(async () => ({ id: "task-job" }));

  beforeAll(async () => {
    prisma = createTestPrisma();
    await prisma.$connect();
    await resetDatabase(prisma);

    app = await buildApp({
      prisma,
      clerkAuthResolver: testClerkResolver,
      internalServiceSecret: TEST_INTERNAL_SECRET,
      twinReplyQueue: {
        add: twinAddMock,
        close: async () => {},
      } as unknown as Queue<TwinReplyJobData>,
      specialistTaskQueue: {
        add: taskAddMock,
        close: async () => {},
      } as unknown as Queue<SpecialistTaskJobData>,
    });
  });

  beforeEach(async () => {
    twinAddMock.mockClear();
    taskAddMock.mockClear();
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  it("enforces auth (401) and strict cross-user/workspace isolation across all billing endpoints", async () => {
    const uuid = "00000000-0000-4000-8000-000000000001";
    const routes: Array<{ method: "GET" | "POST"; url: string }> = [
      { method: "GET", url: "/api/v1/billing/plans" },
      { method: "GET", url: "/api/v1/billing/subscription" },
      { method: "POST", url: "/api/v1/billing/subscription/checkout" },
      { method: "POST", url: "/api/v1/billing/subscription/cancel" },
      { method: "POST", url: "/api/v1/billing/subscription/change-plan" },
      { method: "GET", url: "/api/v1/billing/entitlements" },
      { method: "GET", url: "/api/v1/billing/usage/summary" },
      { method: "GET", url: "/api/v1/billing/usage/history" },
      { method: "GET", url: "/api/v1/billing/credits/balance" },
      { method: "GET", url: "/api/v1/billing/credits/ledger" },
      { method: "GET", url: "/api/v1/billing/top-ups/packages" },
      { method: "POST", url: "/api/v1/billing/top-ups/initiate" },
      { method: "GET", url: "/api/v1/billing/transactions" },
      { method: "POST", url: `/api/v1/billing/transactions/${uuid}/verify` },
    ];

    for (const r of routes) {
      const noAuth = await app.inject({ method: r.method, url: r.url });
      expect(noAuth.statusCode).toBe(401);

      const badAuth = await app.inject({
        method: r.method,
        url: r.url,
        headers: { authorization: "Bearer invalid-token" },
      });
      expect(badAuth.statusCode).toBe(401);
    }

    const userA = await registerTestUser(app, "bill-a@example.com", "UserA");
    const userB = await registerTestUser(app, "bill-b@example.com", "UserB");

    // Foreign x-workspace-id rejected with 403
    const crossWs = await app.inject({
      method: "GET",
      url: "/api/v1/billing/entitlements",
      headers: {
        authorization: `Bearer ${userB.token}`,
        "x-workspace-id": userA.workspaceId,
      },
    });
    expect(crossWs.statusCode).toBe(403);

    // Populate User A credit & usage
    await creditPrepaidTopUp(prisma, {
      userId: userA.userId,
      workspaceId: userA.workspaceId,
      amountUnits: 500,
      idempotencyKey: "iso-topup-a",
      description: "User A private top-up",
    });
    const resA = await reserveUsageBudget(prisma, {
      userId: userA.userId,
      workspaceId: userA.workspaceId,
      referenceType: "twin_message",
      idempotencyKey: "iso-res-a",
      estimatedUnits: 50,
    });
    await settleUsageReservation(prisma, {
      reservationId: resA.reservation.id,
      usage: { promptTokens: 200, completionTokens: 100, aiRequests: 1 },
    });

    // User B cannot see User A's credits, ledger, or usage
    const bBal = await app.inject({
      method: "GET",
      url: "/api/v1/billing/credits/balance",
      headers: { authorization: `Bearer ${userB.token}` },
    });
    expect(bBal.statusCode).toBe(200);
    expect(bBal.json().balanceUnits).toBe(0);

    const bLedger = await app.inject({
      method: "GET",
      url: "/api/v1/billing/credits/ledger",
      headers: { authorization: `Bearer ${userB.token}` },
    });
    expect(bLedger.statusCode).toBe(200);
    expect(bLedger.json().items).toEqual([]);

    const bUsage = await app.inject({
      method: "GET",
      url: "/api/v1/billing/usage/history",
      headers: { authorization: `Bearer ${userB.token}` },
    });
    expect(bUsage.statusCode).toBe(200);
    expect(bUsage.json().items).toEqual([]);
  });

  it("lazily seeds free plan and unpriced commercial templates with BigInt-safe JSON serialization", async () => {
    const user = await registerTestUser(app, "cat@example.com", "CatUser");
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/billing/plans",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();

    const free = body.plans.find((p: { code: string }) => p.code === "free");
    expect(free).toBeTruthy();
    expect(free.monthlyPriceMinor).toBe(0);
    expect(free.pricingConfigured).toBe(true);
    expect(free.isDefault).toBe(true);
    expect(free.entitlements).toMatchObject({
      weeklyUsageAllowanceUnits: 10000,
      dailyUsageCapUnits: 5000,
      weeklySpecialistTaskLimit: 25,
      maxConcurrentTasks: 3,
      maxFileStorageBytes: 10485760,
      maxExecutionTimeMs: 90000,
      maxRequestCostUnits: 2000,
      maxTaskCostUnits: 5000,
      allowedModelProviders: [],
      maxModelCostTier: 1,
    });
    expect(typeof free.entitlements.maxFileStorageBytes).toBe("number");
    expect(free.entitlements.allowedTeams).toHaveLength(5);

    const pro = body.plans.find((p: { code: string }) => p.code === "pro_monthly");
    expect(pro).toBeTruthy();
    expect(pro.monthlyPriceMinor).toBeNull();
    expect(pro.pricingConfigured).toBe(false);

    const smallPack = body.topUpPackages.find(
      (p: { code: string }) => p.code === "topup_pack_small"
    );
    const mediumPack = body.topUpPackages.find(
      (p: { code: string }) => p.code === "topup_pack_medium"
    );
    expect(smallPack.priceMinor).toBeNull();
    expect(smallPack.pricingConfigured).toBe(false);
    expect(mediumPack.priceMinor).toBeNull();
    expect(mediumPack.pricingConfigured).toBe(false);
  });

  it("resolves subscription states accurately and falls back to free on expiration, immediate cancel, grace expiry, or suspension", async () => {
    const user = await registerTestUser(app, "sublife@example.com", "SubLife");
    await ensureDefaultBillingCatalog(prisma);
    const proPlan = await prisma.billingPlan.findUniqueOrThrow({
      where: { code: PRO_MONTHLY_PLAN_CODE },
    });

    const t0 = new Date("2026-12-01T10:00:00Z");
    const sub = await activateOrRenewSubscription(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      planId: proPlan.id,
      paymentProvider: "paystack",
      actor: "test",
      now: t0,
    });
    expect(sub.status).toBe("active");

    // 1. Active paid plan grants pro limits & modelPolicy
    let entRes = await app.inject({
      method: "GET",
      url: "/api/v1/billing/entitlements",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(entRes.statusCode).toBe(200);
    expect(entRes.json().plan.code).toBe("pro_monthly");
    expect(entRes.json().retainsPaidPlan).toBe(true);
    expect(entRes.json().modelPolicy.maxCostTier).toBe(3);

    // 2. Cancel at period end (immediate: false) retains paid plan until currentPeriodEnd
    const cancelAtEnd = await app.inject({
      method: "POST",
      url: "/api/v1/billing/subscription/cancel",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { immediate: false, reason: "Testing period end retention" },
    });
    expect(cancelAtEnd.statusCode).toBe(200);
    expect(cancelAtEnd.json().subscription.status).toBe("cancelled");
    expect(cancelAtEnd.json().subscription.cancelAtPeriodEnd).toBe(true);

    entRes = await app.inject({
      method: "GET",
      url: "/api/v1/billing/entitlements",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(entRes.json().plan.code).toBe("pro_monthly");
    expect(entRes.json().retainsPaidPlan).toBe(true);

    // Move currentPeriodEnd into the past -> sync expires cancelled subscription and falls back to free
    await prisma.subscription.update({
      where: { id: sub.id },
      data: { currentPeriodEnd: new Date(Date.now() - 60_000) },
    });
    entRes = await app.inject({
      method: "GET",
      url: "/api/v1/billing/entitlements",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(entRes.json().plan.code).toBe("free");
    expect(entRes.json().retainsPaidPlan).toBe(false);
    expect(entRes.json().subscription.status).toBe("expired");

    // 3. Past-due within grace retains paid plan; past grace expires to free
    await activateOrRenewSubscription(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      planId: proPlan.id,
      actor: "test",
      now: new Date(),
    });
    await markSubscriptionPastDue(prisma, user.userId, user.workspaceId, {
      gracePeriodDays: 3,
    });

    entRes = await app.inject({
      method: "GET",
      url: "/api/v1/billing/entitlements",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(entRes.json().plan.code).toBe("pro_monthly");
    expect(entRes.json().subscription.status).toBe("past_due");

    await prisma.subscription.update({
      where: { id: sub.id },
      data: { gracePeriodEndsAt: new Date(Date.now() - 10_000) },
    });
    const sweep = await sweepExpiredSubscriptions(prisma);
    expect(sweep.expiredCount).toBe(1);

    entRes = await app.inject({
      method: "GET",
      url: "/api/v1/billing/entitlements",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(entRes.json().plan.code).toBe("free");
    expect(entRes.json().subscription.status).toBe("expired");

    // 4. Suspended immediately falls back to free
    await activateOrRenewSubscription(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      planId: proPlan.id,
      actor: "test",
      now: new Date(),
    });
    await suspendSubscription(prisma, user.userId, user.workspaceId, {
      reason: "Chargeback",
    });

    entRes = await app.inject({
      method: "GET",
      url: "/api/v1/billing/entitlements",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(entRes.json().plan.code).toBe("free");
    expect(entRes.json().subscription.status).toBe("suspended");

    // 5. Immediate cancel falls back to free immediately and records immutable SubscriptionEvents
    await activateOrRenewSubscription(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      planId: proPlan.id,
      actor: "test",
      now: new Date(),
    });
    const immCancel = await app.inject({
      method: "POST",
      url: "/api/v1/billing/subscription/cancel",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { immediate: true },
    });
    expect(immCancel.statusCode).toBe(200);
    expect(immCancel.json().subscription.cancelAtPeriodEnd).toBe(false);

    const subDetail = await app.inject({
      method: "GET",
      url: "/api/v1/billing/subscription",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(subDetail.json().effectivePlan.code).toBe("free");
    expect(subDetail.json().retainsPaidPlan).toBe(false);
    expect(subDetail.json().events.length).toBeGreaterThanOrEqual(6);
  });

  it("resets 7-day rolling allowances strictly from rollingAnchorAt with none/capped/full rollover and preserves historical records", async () => {
    const user = await registerTestUser(app, "roll@example.com", "RollUser");
    await ensureDefaultBillingCatalog(prisma);

    // Anchor on a Wednesday 15:23:45 UTC (explicitly not Monday midnight)
    const anchor = new Date("2026-11-04T15:23:45.000Z");
    const w0 = computeRollingWindow(anchor, anchor);
    expect(w0.periodIndex).toBe(0);
    expect(w0.periodStart.toISOString()).toBe("2026-11-04T15:23:45.000Z");
    expect(w0.periodEnd.getTime() - w0.periodStart.getTime()).toBe(WEEK_MS);

    // Before 7*24h elapses (6d 23h 59m 59s later), still period 0
    const beforeEnd = new Date(anchor.getTime() + WEEK_MS - 1000);
    expect(computeRollingWindow(anchor, beforeEnd).periodIndex).toBe(0);

    // At exactly +7*24h, advances to period 1
    const atEnd = new Date(anchor.getTime() + WEEK_MS);
    expect(computeRollingWindow(anchor, atEnd).periodIndex).toBe(1);

    // Configure pro_monthly for user and test capped rollover (100000 granted, 25000 cap)
    const proPlan = await prisma.billingPlan.findUniqueOrThrow({
      where: { code: PRO_MONTHLY_PLAN_CODE },
    });
    await activateOrRenewSubscription(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      planId: proPlan.id,
      actor: "test",
      now: anchor,
    });

    const period0 = await ensureCurrentAllowancePeriod(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      now: anchor,
    });
    expect(period0.periodIndex).toBe(0);
    expect(period0.grantedUnits).toBe(100000);

    // Consume 1000 units in period 0 via reserve + settle
    const res0 = await reserveUsageBudget(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      referenceType: "twin_message",
      idempotencyKey: "roll-usage-0",
      estimatedUnits: 100,
      now: new Date(anchor.getTime() + 60_000),
    });
    await settleUsageReservation(prisma, {
      reservationId: res0.reservation.id,
      usage: { promptTokens: 5000, completionTokens: 5000, aiRequests: 1 },
      now: new Date(anchor.getTime() + 61_000),
    });

    // Advance past period0.periodEnd and run processDueRollingAllowanceResets twice (idempotency check)
    const resetTime = new Date(anchor.getTime() + WEEK_MS + 1000);
    const firstReset = await processDueRollingAllowanceResets(prisma, resetTime);
    expect(firstReset.resetCount).toBe(1);

    const secondReset = await processDueRollingAllowanceResets(prisma, resetTime);
    expect(secondReset.resetCount).toBe(0);

    const allPeriods = await prisma.allowancePeriod.findMany({
      where: { userId: user.userId, workspaceId: user.workspaceId },
      orderBy: { periodIndex: "asc" },
    });
    expect(allPeriods).toHaveLength(2);
    expect(allPeriods[0].status).toBe("closed");
    expect(allPeriods[0].usedUnits).toBeGreaterThan(0);
    expect(allPeriods[1].status).toBe("active");
    expect(allPeriods[1].periodIndex).toBe(1);
    // Remaining in period 0 (>99000) capped at 25000
    expect(allPeriods[1].rolloverUnits).toBe(25000);

    // Historical UsageRecords preserved
    const histRecords = await prisma.usageRecord.findMany({
      where: { userId: user.userId, allowancePeriodId: allPeriods[0].id },
    });
    expect(histRecords.length).toBeGreaterThanOrEqual(1);

    // Verify full rollover policy works too
    await prisma.planEntitlement.update({
      where: { planId: proPlan.id },
      data: { rolloverPolicy: "full" },
    });
    const resetTime2 = new Date(anchor.getTime() + 2 * WEEK_MS + 1000);
    await processDueRollingAllowanceResets(prisma, resetTime2);
    const period2 = await prisma.allowancePeriod.findFirstOrThrow({
      where: { userId: user.userId, periodIndex: 2 },
    });
    expect(period2.rolloverUnits).toBe(125000);

    // Verify none rollover policy resets rollover to 0
    await prisma.planEntitlement.update({
      where: { planId: proPlan.id },
      data: { rolloverPolicy: "none" },
    });
    const resetTime3 = new Date(anchor.getTime() + 3 * WEEK_MS + 1000);
    await processDueRollingAllowanceResets(prisma, resetTime3);
    const period3 = await prisma.allowancePeriod.findFirstOrThrow({
      where: { userId: user.userId, periodIndex: 3 },
    });
    expect(period3.rolloverUnits).toBe(0);
  });

  it("enforces team entitlement (403), concurrent limit (429), weekly task cap (402), timeout cap (403), daily cap (402), storage cap (402), and exhaustion (402)", async () => {
    const user = await registerTestUser(app, "gates@example.com", "Gates");
    await ensureDefaultBillingCatalog(prisma);
    const freePlan = await prisma.billingPlan.findUniqueOrThrow({
      where: { code: "free" },
    });

    // 1. Concurrent limit (3 on free plan -> 4th returns 429)
    const tasksToCreate = [
      "Build a responsive Next.js marketing portal with dark mode and pricing page",
      "Create an iOS React Native habit tracking mobile app with offline sync",
      "Develop a B2B Q1 go-to-market strategy targeting SaaS founders",
    ];
    const createdIds: string[] = [];
    for (const req of tasksToCreate) {
      const r = await app.inject({
        method: "POST",
        url: "/api/v1/tasks",
        headers: { authorization: `Bearer ${user.token}` },
        payload: { request: req },
      });
      expect(r.statusCode).toBe(202);
      createdIds.push(r.json().task.id);
    }

    const fourth = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Conduct competitive research comparing PostgreSQL and CockroachDB for global SaaS",
      },
    });
    expect(fourth.statusCode).toBe(429);
    expect(fourth.json().error).toBe("concurrent_task_limit_exceeded");

    // Cancel all 3 so concurrency clears
    for (const id of createdIds) {
      const c = await app.inject({
        method: "POST",
        url: `/api/v1/tasks/${id}/cancel`,
        headers: { authorization: `Bearer ${user.token}` },
      });
      expect(c.statusCode).toBe(200);
    }

    // 2. Explicit requested timeout cap (403)
    const badTimeout = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Research enterprise caching strategies across Redis, Dragonfly, and Valkey",
        timeoutMs: 120000,
      },
    });
    expect(badTimeout.statusCode).toBe(403);
    expect(badTimeout.json().error).toBe("execution_time_limit_exceeded");

    // 3. Team entitlement denied (403)
    await prisma.planEntitlement.update({
      where: { planId: freePlan.id },
      data: {
        allowedTeamsJson: ["web_development", "research"],
      },
    });
    const deniedTeam = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Write a 60-second YouTube explainer video script and storyboard for our launch",
        teamKey: "video_production",
      },
    });
    expect(deniedTeam.statusCode).toBe(403);
    expect(deniedTeam.json().error).toBe("team_not_entitled");

    // Restore teams
    await prisma.planEntitlement.update({
      where: { planId: freePlan.id },
      data: {
        allowedTeamsJson: [
          "web_development",
          "app_development",
          "marketing_strategy",
          "research",
          "video_production",
        ],
      },
    });

    // 4. File storage cap (402)
    await prisma.taskOutputArtifact.create({
      data: {
        taskId: createdIds[0],
        userId: user.userId,
        workspaceId: user.workspaceId,
        kind: "bundle",
        title: "Large Bundle",
        storageRef: "workspace://large.zip",
        sizeBytes: 10485760, // Exactly 10 MiB limit
      },
    });
    const overStorage = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Research vector index compression tradeoffs for high-dimensional embeddings",
      },
    });
    expect(overStorage.statusCode).toBe(402);
    expect(overStorage.json().error).toBe("storage_limit_exceeded");

    await prisma.taskOutputArtifact.deleteMany({
      where: { userId: user.userId },
    });

    // 5. Weekly task cap (402)
    await prisma.allowancePeriod.updateMany({
      where: { userId: user.userId, status: "active" },
      data: { tasksUsed: 25 },
    });
    const weeklyTaskCap = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Research GraphQL federation vs gRPC gateway architectures for microservices",
      },
    });
    expect(weeklyTaskCap.statusCode).toBe(402);
    expect(weeklyTaskCap.json().error).toBe("weekly_task_limit_exceeded");

    await prisma.allowancePeriod.updateMany({
      where: { userId: user.userId, status: "active" },
      data: { tasksUsed: 0 },
    });

    // 6. Daily usage cap (402)
    await prisma.usageRecord.create({
      data: {
        userId: user.userId,
        workspaceId: user.workspaceId,
        resourceType: "ai_tokens",
        quantity: 500000n,
        unit: "tokens",
        billedUnits: 4950,
        costSource: "unpriced",
      },
    });
    const dailyCapTask = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Research distributed consensus protocols comparing Raft and Multi-Paxos",
      },
    });
    expect(dailyCapTask.statusCode).toBe(402);
    expect(dailyCapTask.json().error).toBe("daily_usage_cap_exceeded");

    // 7. Allowance exhausted blocks new Twin messages too (402), while deduplicating existing clientMessageId
    await prisma.usageRecord.deleteMany({ where: { userId: user.userId } });
    const convRes = await app.inject({
      method: "POST",
      url: "/api/v1/conversations",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { title: "Quota Test" },
    });
    const convId = convRes.json().conversation.id as string;

    // First message succeeds before exhausting allowance
    const okMsg = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { content: "First message", clientMessageId: "idem-ok-msg-1234" },
    });
    expect(okMsg.statusCode).toBe(202);

    // Exhaust allowance completely
    await prisma.allowancePeriod.updateMany({
      where: { userId: user.userId, status: "active" },
      data: { usedUnits: 10000, reservedUnits: 0 },
    });

    // Duplicate clientMessageId still returns 200 without charging
    const dupMsg = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { content: "First message", clientMessageId: "idem-ok-msg-1234" },
    });
    expect(dupMsg.statusCode).toBe(200);

    // Brand new message fails with 402 usage_allowance_exhausted and leaves no orphan message
    const blockedMsg = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { content: "Blocked message", clientMessageId: "blocked-msg-1234" },
    });
    expect(blockedMsg.statusCode).toBe(402);
    expect(blockedMsg.json().error).toBe("usage_allowance_exhausted");

    const msgCount = await prisma.message.count({ where: { conversationId: convId } });
    expect(msgCount).toBe(2); // Only first user+assistant pair
  });

  it("meters Twin replies and Specialist tasks end-to-end, enforces provider cost integrity (no fabricated costs), and releases on failures", async () => {
    const user = await registerTestUser(app, "meter@example.com", "MeterUser");

    // Seed ONE active ModelPricingRate for openrouter / gpt-4o-mini
    await prisma.modelPricingRate.create({
      data: {
        provider: "openrouter",
        model: "gpt-4o-mini",
        costTier: 1,
        inputMicroUsdPer1kTokens: 150,
        outputMicroUsdPer1kTokens: 600,
        requestMicroUsd: 10,
        isActive: true,
      },
    });

    // 1. Twin chat -> reserves -> settles with configured_rate -> releases unused reservation
    const convRes = await app.inject({
      method: "POST",
      url: "/api/v1/conversations",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { title: "Metered Chat" },
    });
    const convId = convRes.json().conversation.id as string;

    const msg1Res = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { content: "Explain CQRS briefly.", clientMessageId: "meter-msg-1" },
    });
    expect(msg1Res.statusCode).toBe(202);
    const assistantMsg1Id = msg1Res.json().assistantMessage.id as string;

    // Verify active reservation exists
    const activeResBefore = await prisma.usageReservation.findFirst({
      where: { referenceId: assistantMsg1Id, status: "active" },
    });
    expect(activeResBefore).toBeTruthy();

    const respondMock = vi.fn(async (req) => {
      expect(req.modelPolicy).toMatchObject({
        maxCostTier: 1,
        allowedProviders: [],
      });
      return {
        content: "CQRS separates read and write models.",
        usage: {
          provider: "openrouter",
          model: "gpt-4o-mini",
          promptTokens: 1000,
          completionTokens: 500,
          totalTokens: 1500,
          aiRequests: 1,
        },
      };
    });

    const outcome1 = await processTwinReply(prisma, { respond: respondMock }, undefined, {
      assistantMessageId: assistantMsg1Id,
    });
    expect(outcome1).toBe("completed");

    const settledRes1 = await prisma.usageReservation.findUniqueOrThrow({
      where: { id: activeResBefore!.id },
    });
    expect(settledRes1.status).toBe("settled");
    // 1500 tokens -> ceil(1500/100)=15 units, 1 request -> 5 units = 20 units total
    expect(settledRes1.settledTotalUnits).toBe(20);

    const periodAfter1 = await prisma.allowancePeriod.findFirstOrThrow({
      where: { userId: user.userId, status: "active" },
    });
    expect(periodAfter1.reservedUnits).toBe(0);
    expect(periodAfter1.usedUnits).toBe(20);

    const tokenRec = await prisma.usageRecord.findFirstOrThrow({
      where: { reservationId: settledRes1.id, resourceType: "ai_tokens" },
    });
    expect(tokenRec.costSource).toBe("configured_rate");
    // (1000*150)/1000 + (500*600)/1000 + 10 = 150 + 300 + 10 = 460 micro-USD
    expect(tokenRec.estimatedCostMicroUsd).toBe(460);
    expect(tokenRec.actualCostMicroUsd).toBeNull();

    // 2. Twin reply with unknown model and no reportedCostUsd -> unpriced & null costs
    const msg2Res = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { content: "What about event sourcing?", clientMessageId: "meter-msg-2" },
    });
    const assistantMsg2Id = msg2Res.json().assistantMessage.id as string;

    await processTwinReply(
      prisma,
      {
        respond: async () => ({
          content: "Event sourcing stores state transitions as an append-only log.",
          usage: {
            provider: "unknown-provider",
            model: "unlisted-model",
            promptTokens: 400,
            completionTokens: 200,
            totalTokens: 600,
          },
        }),
      },
      undefined,
      { assistantMessageId: assistantMsg2Id }
    );

    const unpricedRec = await prisma.usageRecord.findFirstOrThrow({
      where: {
        userId: user.userId,
        provider: "unknown-provider",
        resourceType: "ai_tokens",
      },
    });
    expect(unpricedRec.costSource).toBe("unpriced");
    expect(unpricedRec.estimatedCostMicroUsd).toBeNull();
    expect(unpricedRec.actualCostMicroUsd).toBeNull();

    // 3. Specialist task with provider reportedCostUsd -> provider_reported + increments tasksUsed
    const taskRes = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Research event-driven microservices tradeoffs comparing Kafka and NATS JetStream",
      },
    });
    expect(taskRes.statusCode).toBe(202);
    const taskId = taskRes.json().task.id as string;

    const specOutcome = await processSpecialistTask(
      prisma,
      {
        executeSpecialistTask: async (req) => {
          expect(req.modelPolicy?.maxCostTier).toBe(1);
          return {
            status: "completed",
            teamKey: "research",
            assignedAgentRole: "research_analyst",
            consolidatedResponse: "Comparison completed.",
            result: {
              summary: "Compared Kafka and NATS JetStream.",
              workCompleted: ["Benchmarked throughput"],
              outputReferences: [],
              decisionsMade: ["Recommended NATS for lightweight workloads"],
              outstandingIssues: [],
              errorsOrLimitations: [],
              recommendedNextSteps: ["Run staging test"],
            },
            toolEvents: [{ toolName: "web_search", status: "ok", durationMs: 80 }],
            usage: {
              provider: "anthropic",
              model: "claude-sonnet",
              promptTokens: 2000,
              completionTokens: 1000,
              totalTokens: 3000,
              reportedCostUsd: 0.025,
            },
          };
        },
      },
      { taskId, approvedActionTypes: [] }
    );
    expect(specOutcome).toBe("completed");

    const providerReportedRec = await prisma.usageRecord.findFirstOrThrow({
      where: { specialistTaskId: taskId, resourceType: "ai_tokens" },
    });
    expect(providerReportedRec.costSource).toBe("provider_reported");
    expect(providerReportedRec.actualCostMicroUsd).toBe(25000);
    expect(providerReportedRec.estimatedCostMicroUsd).toBeNull();

    const periodAfterTask = await prisma.allowancePeriod.findFirstOrThrow({
      where: { userId: user.userId, status: "active" },
    });
    expect(periodAfterTask.tasksUsed).toBe(1);
    expect(periodAfterTask.reservedUnits).toBe(0);

    // 4. Usage summary & history endpoints return valid JSON numbers (no BigInt crashes)
    const summaryRes = await app.inject({
      method: "GET",
      url: "/api/v1/billing/usage/summary",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(summaryRes.statusCode).toBe(200);
    expect(summaryRes.json().totals.billedUnits).toBeGreaterThan(0);

    const historyRes = await app.inject({
      method: "GET",
      url: "/api/v1/billing/usage/history?limit=10",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(historyRes.statusCode).toBe(200);
    expect(historyRes.json().items.length).toBeGreaterThanOrEqual(3);
    expect(typeof historyRes.json().items[0].quantity).toBe("number");
  });

  it("executes billing maintenance jobs via BullMQ worker end-to-end", async () => {
    const user = await registerTestUser(app, "bworker@example.com", "BWorker");
    await ensureDefaultBillingCatalog(prisma);

    // Create an expired reservation
    const res = await reserveUsageBudget(prisma, {
      userId: user.userId,
      workspaceId: user.workspaceId,
      referenceType: "twin_message",
      idempotencyKey: "expired-res-worker",
      estimatedUnits: 40,
      ttlMs: 10,
    });
    await prisma.usageReservation.update({
      where: { id: res.reservation.id },
      data: { expiresAt: new Date(Date.now() - 5000) },
    });

    const queueName = `billing-maint-test-${Date.now()}`;
    const redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379";
    const queue = createBillingQueue(redisUrl, queueName);
    const worker: Worker = createBillingWorker(prisma, redisUrl, queueName);
    await worker.waitUntilReady();

    try {
      await queue.add("sweep", { kind: "full_maintenance_sweep" });

      const updatedRes = await waitFor(async () => {
        const row = await prisma.usageReservation.findUnique({
          where: { id: res.reservation.id },
        });
        return row?.status === "expired" ? row : null;
      });
      expect(updatedRes.status).toBe("expired");

      const period = await prisma.allowancePeriod.findFirstOrThrow({
        where: { userId: user.userId, status: "active" },
      });
      expect(period.reservedUnits).toBe(0);

      // Direct processor check returns zero when nothing else is due
      const secondSweep = await processBillingMaintenanceJob(prisma, {
        kind: "full_maintenance_sweep",
      });
      expect(secondSweep.releasedReservations).toBe(0);
    } finally {
      await worker.close();
      await queue.close();
    }
  });

  it("releases usage reservations on Twin reply failure, task cancellation, approval rejection, and approval expiration", async () => {
    const user = await registerTestUser(app, "rel-life@example.com", "ReleaseLife");

    // 1. Twin reply terminal failure releases reservation
    const convRes = await app.inject({
      method: "POST",
      url: "/api/v1/conversations",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { title: "Failure Release" },
    });
    const convId = convRes.json().conversation.id as string;

    const sendRes = await app.inject({
      method: "POST",
      url: `/api/v1/conversations/${convId}/messages`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { content: "Fail cleanly please.", clientMessageId: "fail-rel-msg-1" },
    });
    const assistantId = sendRes.json().assistantMessage.id as string;

    await processTwinReply(
      prisma,
      {
        respond: async () => {
          throw new Error("Upstream failure");
        },
      },
      undefined,
      { assistantMessageId: assistantId }
    );

    const msgResRow = await prisma.usageReservation.findFirstOrThrow({
      where: { referenceId: assistantId },
    });
    expect(msgResRow.status).toBe("released");

    // 2. Task cancellation releases reservation
    const cancelTaskRes = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Build a Next.js billing dashboard prototype with charts and filter controls",
      },
    });
    const cancelTaskId = cancelTaskRes.json().task.id as string;
    await app.inject({
      method: "POST",
      url: `/api/v1/tasks/${cancelTaskId}/cancel`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    const cancelResRow = await prisma.usageReservation.findFirstOrThrow({
      where: { referenceId: cancelTaskId },
    });
    expect(cancelResRow.status).toBe("released");

    // 3. Approval rejection releases reservation
    const rejTaskRes = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Create and send the quarterly launch email campaign to all active subscribers",
        teamKey: "marketing_strategy",
      },
    });
    const rejTaskId = rejTaskRes.json().task.id as string;
    await processSpecialistTask(
      prisma,
      { executeSpecialistTask: vi.fn() },
      { taskId: rejTaskId, approvedActionTypes: [] }
    );
    // Still active while waiting for approval
    const waitingResRow = await prisma.usageReservation.findFirstOrThrow({
      where: { referenceId: rejTaskId },
    });
    expect(waitingResRow.status).toBe("active");

    const rejApp = await prisma.taskApproval.findFirstOrThrow({
      where: { taskId: rejTaskId },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${rejApp.id}/reject`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { note: "Not ready" },
    });
    const rejResRow = await prisma.usageReservation.findUniqueOrThrow({
      where: { id: waitingResRow.id },
    });
    expect(rejResRow.status).toBe("released");

    // 4. Approval expiration releases reservation
    const expTaskRes = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Purchase domain and deploy the showcase web app to production servers",
        teamKey: "web_development",
      },
    });
    const expTaskId = expTaskRes.json().task.id as string;
    await processSpecialistTask(
      prisma,
      { executeSpecialistTask: vi.fn() },
      { taskId: expTaskId, approvedActionTypes: [] }
    );
    const expApp = await prisma.taskApproval.findFirstOrThrow({
      where: { taskId: expTaskId },
    });
    await prisma.taskApproval.update({
      where: { id: expApp.id },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const expRes = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${expApp.id}/approve`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: {},
    });
    expect(expRes.statusCode).toBe(409);

    const expResRow = await prisma.usageReservation.findFirstOrThrow({
      where: { referenceId: expTaskId },
    });
    expect(expResRow.status).toBe("released");

    const finalPeriod = await prisma.allowancePeriod.findFirstOrThrow({
      where: { userId: user.userId, status: "active" },
    });
    expect(finalPeriod.reservedUnits).toBe(0);
    expect(finalPeriod.usedUnits).toBe(0);
  });
});
