import type {
  BillingPlan,
  PlanEntitlement,
  PrismaClient,
  Subscription,
  SubscriptionEvent,
  SubscriptionStatus,
} from "@prisma/client";
import { AppError } from "../../shared/errors.js";
import { runInTx } from "./ledger.service.js";
import {
  type DbClient,
  ensureDefaultBillingCatalog,
  getDefaultFreePlan,
  getRawPlanByCode,
  type PlanWithEntitlements,
  serializeBillingPlan,
} from "./plans.service.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export type SubscriptionWithPlan = Subscription & {
  plan: PlanWithEntitlements;
};

export function serializeSubscription(sub: SubscriptionWithPlan) {
  return {
    id: sub.id,
    userId: sub.userId,
    workspaceId: sub.workspaceId,
    planId: sub.planId,
    planCode: sub.plan.code,
    planName: sub.plan.name,
    status: sub.status,
    rollingAnchorAt: sub.rollingAnchorAt.toISOString(),
    currentPeriodStart: sub.currentPeriodStart.toISOString(),
    currentPeriodEnd: sub.currentPeriodEnd.toISOString(),
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    cancelledAt: sub.cancelledAt?.toISOString() ?? null,
    gracePeriodEndsAt: sub.gracePeriodEndsAt?.toISOString() ?? null,
    suspendedAt: sub.suspendedAt?.toISOString() ?? null,
    expiredAt: sub.expiredAt?.toISOString() ?? null,
    paymentProvider: sub.paymentProvider,
    providerSubscriptionRef: sub.providerSubscriptionRef,
    plan: serializeBillingPlan(sub.plan),
    createdAt: sub.createdAt.toISOString(),
    updatedAt: sub.updatedAt.toISOString(),
  };
}

export function serializeSubscriptionEvent(ev: SubscriptionEvent) {
  return {
    id: ev.id,
    subscriptionId: ev.subscriptionId,
    eventType: ev.eventType,
    fromStatus: ev.fromStatus,
    toStatus: ev.toStatus,
    fromPlanId: ev.fromPlanId,
    toPlanId: ev.toPlanId,
    actor: ev.actor,
    reason: ev.reason,
    metadata: ev.metadataJson,
    createdAt: ev.createdAt.toISOString(),
  };
}

export function isSubscriptionEntitledToPlan(
  sub: Pick<
    Subscription,
    "status" | "currentPeriodEnd" | "cancelAtPeriodEnd" | "gracePeriodEndsAt"
  > | null,
  now = new Date()
): boolean {
  if (!sub) return false;
  if (sub.status === "active") {
    return sub.currentPeriodEnd > now;
  }
  if (sub.status === "cancelled") {
    return sub.cancelAtPeriodEnd && sub.currentPeriodEnd > now;
  }
  if (sub.status === "past_due") {
    return sub.gracePeriodEndsAt
      ? sub.gracePeriodEndsAt > now
      : sub.currentPeriodEnd > now;
  }
  return false;
}

export async function syncSubscriptionLifecycle(
  db: DbClient,
  userId: string,
  workspaceId: string,
  now = new Date()
): Promise<SubscriptionWithPlan | null> {
  const existing = await db.subscription.findUnique({
    where: { userId_workspaceId: { userId, workspaceId } },
    include: { plan: { include: { entitlements: true } } },
  });

  if (!existing) {
    return null;
  }

  let transitionReason: string | null = null;
  let eventType: string | null = null;

  if (existing.status === "active" && existing.currentPeriodEnd <= now) {
    eventType = "subscription_expired";
    transitionReason = "Billing period ended without renewal.";
  } else if (
    existing.status === "cancelled" &&
    existing.cancelAtPeriodEnd &&
    existing.currentPeriodEnd <= now
  ) {
    eventType = "subscription_expired";
    transitionReason = "Cancelled subscription reached end of billing period.";
  } else if (existing.status === "past_due") {
    const deadline = existing.gracePeriodEndsAt ?? existing.currentPeriodEnd;
    if (deadline <= now) {
      eventType = "grace_period_expired";
      transitionReason = "Past-due grace period elapsed.";
    }
  }

  if (!eventType) {
    return existing;
  }

  return runInTx(db, async (tx) => {
    const updated = await tx.subscription.updateMany({
      where: {
        id: existing.id,
        status: existing.status,
      },
      data: {
        status: "expired",
        cancelAtPeriodEnd: false,
        expiredAt: now,
      },
    });

    if (updated.count > 0) {
      await tx.subscriptionEvent.create({
        data: {
          subscriptionId: existing.id,
          userId: existing.userId,
          workspaceId: existing.workspaceId,
          eventType,
          fromStatus: existing.status,
          toStatus: "expired",
          fromPlanId: existing.planId,
          toPlanId: existing.planId,
          actor: "system",
          reason: transitionReason,
          metadataJson: {
            syncedAt: now.toISOString(),
            previousPeriodEnd: existing.currentPeriodEnd.toISOString(),
          },
        },
      });
    }

    return tx.subscription.findUniqueOrThrow({
      where: { id: existing.id },
      include: { plan: { include: { entitlements: true } } },
    });
  });
}

export async function activateOrRenewSubscription(
  db: DbClient,
  params: {
    userId: string;
    workspaceId: string;
    planId: string;
    paymentProvider?: string;
    providerSubscriptionRef?: string;
    actor?: string;
    reason?: string;
    now?: Date;
  }
): Promise<SubscriptionWithPlan> {
  await ensureDefaultBillingCatalog(db);
  const now = params.now ?? new Date();
  const plan = await db.billingPlan.findUnique({
    where: { id: params.planId },
    include: { entitlements: true },
  });
  if (!plan) {
    throw new AppError(404, "plan_not_found", "Target billing plan not found.");
  }

  const intervalMs = Math.max(1, plan.billingIntervalDays) * DAY_MS;

  return runInTx(db, async (tx) => {
    const existing = await tx.subscription.findUnique({
      where: { userId_workspaceId: { userId: params.userId, workspaceId: params.workspaceId } },
    });

    const isSameActiveRenewal =
      existing &&
      existing.status === "active" &&
      existing.planId === plan.id &&
      existing.currentPeriodEnd > now;

    const periodStart = isSameActiveRenewal ? existing.currentPeriodStart : now;
    const periodEnd = isSameActiveRenewal
      ? new Date(existing.currentPeriodEnd.getTime() + intervalMs)
      : new Date(now.getTime() + intervalMs);
    const rollingAnchorAt =
      isSameActiveRenewal ||
      (existing &&
        existing.planId === plan.id &&
        isSubscriptionEntitledToPlan(existing, now))
        ? existing.rollingAnchorAt
        : now;

    let saved: SubscriptionWithPlan;
    if (!existing) {
      saved = await tx.subscription.create({
        data: {
          userId: params.userId,
          workspaceId: params.workspaceId,
          planId: plan.id,
          status: "active",
          rollingAnchorAt,
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          cancelAtPeriodEnd: false,
          cancelledAt: null,
          gracePeriodEndsAt: null,
          suspendedAt: null,
          expiredAt: null,
          paymentProvider: params.paymentProvider ?? null,
          providerSubscriptionRef: params.providerSubscriptionRef ?? null,
        },
        include: { plan: { include: { entitlements: true } } },
      });

      await tx.subscriptionEvent.create({
        data: {
          subscriptionId: saved.id,
          userId: params.userId,
          workspaceId: params.workspaceId,
          eventType: "subscription_activated",
          fromStatus: null,
          toStatus: "active",
          fromPlanId: null,
          toPlanId: plan.id,
          actor: params.actor ?? "system",
          reason: params.reason ?? "Subscription activated.",
          metadataJson: {
            planCode: plan.code,
            periodStart: periodStart.toISOString(),
            periodEnd: periodEnd.toISOString(),
          },
        },
      });
    } else {
      const eventType =
        existing.planId !== plan.id
          ? "plan_changed"
          : existing.status === "active"
            ? "subscription_renewed"
            : "subscription_activated";

      saved = await tx.subscription.update({
        where: { id: existing.id },
        data: {
          planId: plan.id,
          status: "active",
          rollingAnchorAt,
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          cancelAtPeriodEnd: false,
          cancelledAt: null,
          gracePeriodEndsAt: null,
          suspendedAt: null,
          expiredAt: null,
          ...(params.paymentProvider !== undefined
            ? { paymentProvider: params.paymentProvider }
            : {}),
          ...(params.providerSubscriptionRef !== undefined
            ? { providerSubscriptionRef: params.providerSubscriptionRef }
            : {}),
        },
        include: { plan: { include: { entitlements: true } } },
      });

      await tx.subscriptionEvent.create({
        data: {
          subscriptionId: saved.id,
          userId: params.userId,
          workspaceId: params.workspaceId,
          eventType,
          fromStatus: existing.status,
          toStatus: "active",
          fromPlanId: existing.planId,
          toPlanId: plan.id,
          actor: params.actor ?? "system",
          reason: params.reason ?? `Subscription transitioned via ${eventType}.`,
          metadataJson: {
            planCode: plan.code,
            periodStart: periodStart.toISOString(),
            periodEnd: periodEnd.toISOString(),
          },
        },
      });
    }

    return saved;
  });
}

export async function markSubscriptionPastDue(
  db: DbClient,
  userId: string,
  workspaceId: string,
  options: {
    reason?: string;
    actor?: string;
    gracePeriodDays?: number;
    now?: Date;
  } = {}
): Promise<SubscriptionWithPlan> {
  const now = options.now ?? new Date();
  const sub = await syncSubscriptionLifecycle(db, userId, workspaceId, now);
  if (!sub) {
    throw new AppError(404, "subscription_not_found", "Subscription not found.");
  }
  if (sub.status !== "active" && sub.status !== "past_due") {
    throw new AppError(
      409,
      "invalid_subscription_transition",
      `Cannot mark subscription in status '${sub.status}' as past_due.`
    );
  }

  const graceDays =
    options.gracePeriodDays ?? sub.plan.entitlements?.gracePeriodDays ?? 3;
  const graceEndsAt = new Date(now.getTime() + Math.max(0, graceDays) * DAY_MS);

  return runInTx(db, async (tx) => {
    const updated = await tx.subscription.update({
      where: { id: sub.id },
      data: {
        status: "past_due",
        gracePeriodEndsAt: graceEndsAt,
      },
      include: { plan: { include: { entitlements: true } } },
    });

    await tx.subscriptionEvent.create({
      data: {
        subscriptionId: sub.id,
        userId,
        workspaceId,
        eventType: "subscription_past_due",
        fromStatus: sub.status,
        toStatus: "past_due",
        fromPlanId: sub.planId,
        toPlanId: sub.planId,
        actor: options.actor ?? "system",
        reason: options.reason ?? "Subscription renewal payment failed or overdue.",
        metadataJson: { gracePeriodEndsAt: graceEndsAt.toISOString() },
      },
    });

    return updated;
  });
}

export async function cancelSubscription(
  db: DbClient,
  userId: string,
  workspaceId: string,
  options: {
    immediate?: boolean;
    reason?: string;
    actor?: string;
    now?: Date;
  } = {}
): Promise<SubscriptionWithPlan> {
  const now = options.now ?? new Date();
  const immediate = Boolean(options.immediate);
  const sub = await syncSubscriptionLifecycle(db, userId, workspaceId, now);

  if (!sub) {
    throw new AppError(404, "subscription_not_found", "No subscription found to cancel.");
  }

  if (sub.status === "expired" || sub.status === "suspended" || sub.status === "pending") {
    throw new AppError(
      409,
      "subscription_not_cancellable",
      `Subscription in status '${sub.status}' cannot be cancelled.`
    );
  }

  if (sub.status === "cancelled" && !sub.cancelAtPeriodEnd) {
    throw new AppError(
      409,
      "subscription_already_cancelled",
      "Subscription has already been cancelled immediately."
    );
  }

  if (sub.status === "cancelled" && sub.cancelAtPeriodEnd && !immediate) {
    return sub;
  }

  return runInTx(db, async (tx) => {
    const updated = await tx.subscription.update({
      where: { id: sub.id },
      data: {
        status: "cancelled",
        cancelAtPeriodEnd: !immediate,
        cancelledAt: sub.cancelledAt ?? now,
        ...(immediate ? { expiredAt: now } : {}),
      },
      include: { plan: { include: { entitlements: true } } },
    });

    await tx.subscriptionEvent.create({
      data: {
        subscriptionId: sub.id,
        userId,
        workspaceId,
        eventType: immediate
          ? "subscription_cancelled_immediately"
          : "subscription_cancel_scheduled",
        fromStatus: sub.status,
        toStatus: "cancelled",
        fromPlanId: sub.planId,
        toPlanId: sub.planId,
        actor: options.actor ?? "user",
        reason:
          options.reason ??
          (immediate
            ? "Immediate subscription cancellation."
            : "Subscription scheduled to cancel at end of current billing period."),
        metadataJson: {
          immediate,
          cancelAtPeriodEnd: !immediate,
          effectiveEnd: immediate ? now.toISOString() : sub.currentPeriodEnd.toISOString(),
        },
      },
    });

    return updated;
  });
}

export async function suspendSubscription(
  db: DbClient,
  userId: string,
  workspaceId: string,
  options: {
    reason?: string;
    actor?: string;
    now?: Date;
  } = {}
): Promise<SubscriptionWithPlan> {
  const now = options.now ?? new Date();
  const sub = await syncSubscriptionLifecycle(db, userId, workspaceId, now);
  if (!sub) {
    throw new AppError(404, "subscription_not_found", "Subscription not found.");
  }
  if (sub.status === "expired" || sub.status === "suspended") {
    throw new AppError(
      409,
      "invalid_subscription_transition",
      `Subscription in status '${sub.status}' cannot be suspended.`
    );
  }

  return runInTx(db, async (tx) => {
    const updated = await tx.subscription.update({
      where: { id: sub.id },
      data: {
        status: "suspended",
        cancelAtPeriodEnd: false,
        suspendedAt: now,
      },
      include: { plan: { include: { entitlements: true } } },
    });

    await tx.subscriptionEvent.create({
      data: {
        subscriptionId: sub.id,
        userId,
        workspaceId,
        eventType: "subscription_suspended",
        fromStatus: sub.status,
        toStatus: "suspended",
        fromPlanId: sub.planId,
        toPlanId: sub.planId,
        actor: options.actor ?? "system",
        reason: options.reason ?? "Subscription suspended.",
      },
    });

    return updated;
  });
}

export async function downgradeToFreePlan(
  db: DbClient,
  userId: string,
  workspaceId: string,
  options: {
    reason?: string;
    actor?: string;
    now?: Date;
  } = {}
) {
  const now = options.now ?? new Date();
  const freePlan = await getDefaultFreePlan(db);
  const sub = await syncSubscriptionLifecycle(db, userId, workspaceId, now);

  if (!sub) {
    return {
      changed: false,
      effectivePlan: serializeBillingPlan(freePlan),
      subscription: null,
    };
  }

  return runInTx(db, async (tx) => {
    const updated = await tx.subscription.update({
      where: { id: sub.id },
      data: {
        planId: freePlan.id,
        status: "cancelled",
        cancelAtPeriodEnd: false,
        cancelledAt: sub.cancelledAt ?? now,
        expiredAt: now,
      },
      include: { plan: { include: { entitlements: true } } },
    });

    await tx.subscriptionEvent.create({
      data: {
        subscriptionId: sub.id,
        userId,
        workspaceId,
        eventType: "plan_changed",
        fromStatus: sub.status,
        toStatus: "cancelled",
        fromPlanId: sub.planId,
        toPlanId: freePlan.id,
        actor: options.actor ?? "user",
        reason: options.reason ?? "Downgraded to Free plan.",
        metadataJson: { targetPlanCode: freePlan.code },
      },
    });

    return {
      changed: true,
      effectivePlan: serializeBillingPlan(freePlan),
      subscription: serializeSubscription(updated),
    };
  });
}

export async function sweepExpiredSubscriptions(
  prisma: PrismaClient,
  now = new Date()
): Promise<{ expiredCount: number }> {
  const overdue = await prisma.subscription.findMany({
    where: {
      OR: [
        { status: "active", currentPeriodEnd: { lte: now } },
        {
          status: "cancelled",
          cancelAtPeriodEnd: true,
          currentPeriodEnd: { lte: now },
        },
        {
          status: "past_due",
          gracePeriodEndsAt: { lte: now },
        },
        {
          status: "past_due",
          gracePeriodEndsAt: null,
          currentPeriodEnd: { lte: now },
        },
      ],
    },
    select: { userId: true, workspaceId: true },
  });

  let expiredCount = 0;
  for (const row of overdue) {
    const synced = await syncSubscriptionLifecycle(
      prisma,
      row.userId,
      row.workspaceId,
      now
    );
    if (synced?.status === "expired") {
      expiredCount += 1;
    }
  }

  return { expiredCount };
}

export async function getUserSubscriptionWithHistory(
  prisma: PrismaClient,
  userId: string,
  workspaceId: string,
  now = new Date()
) {
  await ensureDefaultBillingCatalog(prisma);
  const sub = await syncSubscriptionLifecycle(prisma, userId, workspaceId, now);
  const freePlan = await getDefaultFreePlan(prisma);

  const retainsPaidPlan = isSubscriptionEntitledToPlan(sub, now);
  const effectivePlan = retainsPaidPlan && sub ? sub.plan : freePlan;

  const events = sub
    ? await prisma.subscriptionEvent.findMany({
        where: { subscriptionId: sub.id, userId, workspaceId },
        orderBy: { createdAt: "desc" },
        take: 50,
      })
    : [];

  return {
    subscription: sub ? serializeSubscription(sub) : null,
    effectivePlan: serializeBillingPlan(effectivePlan),
    retainsPaidPlan,
    events: events.map(serializeSubscriptionEvent),
  };
}

export async function changePlan(
  prisma: PrismaClient,
  userId: string,
  workspaceId: string,
  targetPlanCode: string,
  options: {
    actor?: string;
    reason?: string;
    now?: Date;
    initiatePaidCheckout: (plan: BillingPlan & { entitlements: PlanEntitlement | null }) => Promise<{
      transaction: unknown;
      authorizationUrl: string | null;
      reference: string;
      deduplicated: boolean;
    }>;
  }
) {
  const now = options.now ?? new Date();
  const targetPlan = await getRawPlanByCode(prisma, targetPlanCode);

  if (targetPlan.isDefault || targetPlan.monthlyPriceMinor === 0) {
    const result = await downgradeToFreePlan(prisma, userId, workspaceId, {
      actor: options.actor ?? "user",
      reason: options.reason ?? `Changed plan to '${targetPlan.code}'.`,
      now,
    });
    return {
      action: "updated" as const,
      checkoutRequired: false as const,
      ...result,
    };
  }

  if (!targetPlan.pricingConfigured || targetPlan.monthlyPriceMinor === null) {
    throw new AppError(
      422,
      "pricing_not_configured",
      `Pricing is not configured for plan '${targetPlan.code}'.`
    );
  }

  const checkout = await options.initiatePaidCheckout(targetPlan);
  return {
    action: "checkout_required" as const,
    checkoutRequired: true as const,
    targetPlan: serializeBillingPlan(targetPlan),
    checkout,
  };
}
