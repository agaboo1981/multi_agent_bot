import type { PrismaClient } from "@prisma/client";
import { Queue, Worker, type ConnectionOptions } from "bullmq";
import { processDueRollingAllowanceResets } from "./allowances.service.js";
import { expireDuePrepaidCredits } from "./ledger.service.js";
import { sweepExpiredSubscriptions } from "./subscriptions.service.js";
import { releaseExpiredReservations } from "./usage.service.js";

export const BILLING_QUEUE_NAME = "billing-maintenance";

export interface BillingMaintenanceJobData {
  kind:
    | "rolling_allowance_resets"
    | "expire_subscriptions"
    | "release_expired_reservations"
    | "expire_prepaid_credits"
    | "full_maintenance_sweep";
  asOfIso?: string;
}

export interface BillingMaintenanceSummary {
  expiredSubscriptions: number;
  resetAllowances: number;
  releasedReservations: number;
  expiredCreditAccounts: number;
  expiredCreditEntries: number;
  expiredCreditUnits: number;
}

function parseRedisConnection(redisUrl: string): ConnectionOptions {
  const parsed = new URL(redisUrl);
  return {
    host: parsed.hostname || "127.0.0.1",
    port: Number(parsed.port || 6379),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    maxRetriesPerRequest: null,
  };
}

export function createBillingQueue(
  redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379",
  queueName = BILLING_QUEUE_NAME
): Queue<BillingMaintenanceJobData> {
  return new Queue<BillingMaintenanceJobData>(queueName, {
    connection: parseRedisConnection(redisUrl),
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: 200,
      removeOnFail: 200,
    },
  });
}

export async function processBillingMaintenanceJob(
  prisma: PrismaClient,
  data: BillingMaintenanceJobData,
  nowOverride?: Date
): Promise<BillingMaintenanceSummary> {
  const now =
    nowOverride ?? (data.asOfIso ? new Date(data.asOfIso) : new Date());

  const summary: BillingMaintenanceSummary = {
    expiredSubscriptions: 0,
    resetAllowances: 0,
    releasedReservations: 0,
    expiredCreditAccounts: 0,
    expiredCreditEntries: 0,
    expiredCreditUnits: 0,
  };

  if (
    data.kind === "release_expired_reservations" ||
    data.kind === "full_maintenance_sweep"
  ) {
    const released = await releaseExpiredReservations(prisma, now);
    summary.releasedReservations = released.releasedCount;
  }

  if (
    data.kind === "expire_subscriptions" ||
    data.kind === "full_maintenance_sweep"
  ) {
    const expiredSubs = await sweepExpiredSubscriptions(prisma, now);
    summary.expiredSubscriptions = expiredSubs.expiredCount;
  }

  if (
    data.kind === "rolling_allowance_resets" ||
    data.kind === "full_maintenance_sweep"
  ) {
    const resets = await processDueRollingAllowanceResets(prisma, now);
    summary.resetAllowances = resets.resetCount;
  }

  if (
    data.kind === "expire_prepaid_credits" ||
    data.kind === "full_maintenance_sweep"
  ) {
    const exp = await expireDuePrepaidCredits(prisma, now);
    summary.expiredCreditAccounts = exp.expiredAccounts;
    summary.expiredCreditEntries = exp.expiredEntries;
    summary.expiredCreditUnits = exp.expiredUnits;
  }

  return summary;
}

export function createBillingWorker(
  prisma: PrismaClient,
  redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379",
  queueName = BILLING_QUEUE_NAME
): Worker<BillingMaintenanceJobData> {
  return new Worker<BillingMaintenanceJobData>(
    queueName,
    async (job) => {
      return processBillingMaintenanceJob(prisma, job.data);
    },
    {
      connection: parseRedisConnection(redisUrl),
      concurrency: 1,
    }
  );
}
