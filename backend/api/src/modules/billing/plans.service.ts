import type {
  BillingPlan,
  PlanEntitlement,
  Prisma,
  PrismaClient,
  RolloverPolicy,
  TopUpPackage,
} from "@prisma/client";
import { AppError } from "../../shared/errors.js";
import { PREBUILT_TEAM_KEYS } from "../tasks/teams.catalog.js";

export type DbClient = PrismaClient | Prisma.TransactionClient;

export const DEFAULT_FREE_PLAN_CODE = "free";
export const PRO_MONTHLY_PLAN_CODE = "pro_monthly";
export const TOPUP_PACK_SMALL_CODE = "topup_pack_small";
export const TOPUP_PACK_MEDIUM_CODE = "topup_pack_medium";

export interface SerializedPlanEntitlement {
  id: string;
  planId: string;
  weeklyUsageAllowanceUnits: number;
  dailyUsageCapUnits: number;
  weeklySpecialistTaskLimit: number;
  maxConcurrentTasks: number;
  maxFileStorageBytes: number;
  maxExecutionTimeMs: number;
  maxRequestCostUnits: number;
  maxTaskCostUnits: number;
  allowedTeams: string[];
  allowedModelProviders: string[];
  maxModelCostTier: number;
  rolloverPolicy: RolloverPolicy;
  rolloverCapUnits: number;
  gracePeriodDays: number;
}

export interface SerializedBillingPlan {
  id: string;
  code: string;
  name: string;
  description: string | null;
  tier: number;
  currency: string;
  monthlyPriceMinor: number | null;
  billingIntervalDays: number;
  pricingConfigured: boolean;
  isDefault: boolean;
  isActive: boolean;
  entitlements: SerializedPlanEntitlement | null;
  createdAt: string;
  updatedAt: string;
}

export interface SerializedTopUpPackage {
  id: string;
  code: string;
  name: string;
  description: string | null;
  creditUnits: number;
  currency: string;
  priceMinor: number | null;
  pricingConfigured: boolean;
  expiryDays: number | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export type PlanWithEntitlements = BillingPlan & {
  entitlements: PlanEntitlement | null;
};

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function serializePlanEntitlement(ent: PlanEntitlement): SerializedPlanEntitlement {
  return {
    id: ent.id,
    planId: ent.planId,
    weeklyUsageAllowanceUnits: ent.weeklyUsageAllowanceUnits,
    dailyUsageCapUnits: ent.dailyUsageCapUnits,
    weeklySpecialistTaskLimit: ent.weeklySpecialistTaskLimit,
    maxConcurrentTasks: ent.maxConcurrentTasks,
    maxFileStorageBytes: Number(ent.maxFileStorageBytes),
    maxExecutionTimeMs: ent.maxExecutionTimeMs,
    maxRequestCostUnits: ent.maxRequestCostUnits,
    maxTaskCostUnits: ent.maxTaskCostUnits,
    allowedTeams: parseStringArray(ent.allowedTeamsJson),
    allowedModelProviders: parseStringArray(ent.allowedModelProvidersJson),
    maxModelCostTier: ent.maxModelCostTier,
    rolloverPolicy: ent.rolloverPolicy,
    rolloverCapUnits: ent.rolloverCapUnits,
    gracePeriodDays: ent.gracePeriodDays,
  };
}

export function serializeBillingPlan(plan: PlanWithEntitlements): SerializedBillingPlan {
  return {
    id: plan.id,
    code: plan.code,
    name: plan.name,
    description: plan.description,
    tier: plan.tier,
    currency: plan.currency,
    monthlyPriceMinor: plan.monthlyPriceMinor,
    billingIntervalDays: plan.billingIntervalDays,
    pricingConfigured: plan.pricingConfigured,
    isDefault: plan.isDefault,
    isActive: plan.isActive,
    entitlements: plan.entitlements ? serializePlanEntitlement(plan.entitlements) : null,
    createdAt: plan.createdAt.toISOString(),
    updatedAt: plan.updatedAt.toISOString(),
  };
}

export function serializeTopUpPackage(pkg: TopUpPackage): SerializedTopUpPackage {
  return {
    id: pkg.id,
    code: pkg.code,
    name: pkg.name,
    description: pkg.description,
    creditUnits: pkg.creditUnits,
    currency: pkg.currency,
    priceMinor: pkg.priceMinor,
    pricingConfigured: pkg.pricingConfigured,
    expiryDays: pkg.expiryDays,
    isActive: pkg.isActive,
    createdAt: pkg.createdAt.toISOString(),
    updatedAt: pkg.updatedAt.toISOString(),
  };
}

export async function ensureDefaultBillingCatalog(db: DbClient): Promise<void> {
  const [existingPlans, existingPackages] = await Promise.all([
    db.billingPlan.findMany({
      where: { code: { in: [DEFAULT_FREE_PLAN_CODE, PRO_MONTHLY_PLAN_CODE] } },
      include: { entitlements: true },
    }),
    db.topUpPackage.findMany({
      where: { code: { in: [TOPUP_PACK_SMALL_CODE, TOPUP_PACK_MEDIUM_CODE] } },
      select: { code: true },
    }),
  ]);

  const plansByCode = new Map(existingPlans.map((p) => [p.code, p]));
  const hasAllPlansWithEntitlements =
    plansByCode.get(DEFAULT_FREE_PLAN_CODE)?.entitlements != null &&
    plansByCode.get(PRO_MONTHLY_PLAN_CODE)?.entitlements != null;
  const hasAllPackages =
    existingPackages.some((p) => p.code === TOPUP_PACK_SMALL_CODE) &&
    existingPackages.some((p) => p.code === TOPUP_PACK_MEDIUM_CODE);

  if (hasAllPlansWithEntitlements && hasAllPackages) {
    return;
  }

  // Concurrency-safe catalog seeding: skipDuplicates emits ON CONFLICT DO NOTHING
  // so existing plans/configured prices are never overwritten and transactions never abort.
  await db.billingPlan.createMany({
    data: [
      {
        code: DEFAULT_FREE_PLAN_CODE,
        name: "Free",
        description:
          "Default starter plan with weekly rolling allowance across Twin chat and specialist teams.",
        tier: 0,
        currency: "NGN",
        monthlyPriceMinor: 0,
        billingIntervalDays: 30,
        pricingConfigured: true,
        isDefault: true,
        isActive: true,
      },
      {
        code: PRO_MONTHLY_PLAN_CODE,
        name: "Pro Monthly",
        description:
          "Expanded weekly allowance, higher specialist concurrency, capped rollover, and higher model tier access.",
        tier: 1,
        currency: "NGN",
        monthlyPriceMinor: null,
        billingIntervalDays: 30,
        pricingConfigured: false,
        isDefault: false,
        isActive: true,
      },
    ],
    skipDuplicates: true,
  });

  const seededPlans = await db.billingPlan.findMany({
    where: { code: { in: [DEFAULT_FREE_PLAN_CODE, PRO_MONTHLY_PLAN_CODE] } },
    include: { entitlements: true },
  });

  const entitlementCreates: Prisma.PlanEntitlementCreateManyInput[] = [];
  for (const plan of seededPlans) {
    if (plan.entitlements) continue;
    if (plan.code === DEFAULT_FREE_PLAN_CODE) {
      entitlementCreates.push({
        planId: plan.id,
        weeklyUsageAllowanceUnits: 10000,
        dailyUsageCapUnits: 5000,
        weeklySpecialistTaskLimit: 25,
        maxConcurrentTasks: 3,
        maxFileStorageBytes: 10485760n,
        maxExecutionTimeMs: 90000,
        maxRequestCostUnits: 2000,
        maxTaskCostUnits: 5000,
        allowedTeamsJson: [...PREBUILT_TEAM_KEYS] as unknown as object,
        allowedModelProvidersJson: [] as unknown as object,
        maxModelCostTier: 1,
        rolloverPolicy: "none",
        rolloverCapUnits: 0,
        gracePeriodDays: 0,
      });
    } else if (plan.code === PRO_MONTHLY_PLAN_CODE) {
      entitlementCreates.push({
        planId: plan.id,
        weeklyUsageAllowanceUnits: 100000,
        dailyUsageCapUnits: 30000,
        weeklySpecialistTaskLimit: 250,
        maxConcurrentTasks: 10,
        maxFileStorageBytes: 104857600n,
        maxExecutionTimeMs: 180000,
        maxRequestCostUnits: 10000,
        maxTaskCostUnits: 25000,
        allowedTeamsJson: [...PREBUILT_TEAM_KEYS] as unknown as object,
        allowedModelProvidersJson: [] as unknown as object,
        maxModelCostTier: 3,
        rolloverPolicy: "capped",
        rolloverCapUnits: 25000,
        gracePeriodDays: 3,
      });
    }
  }

  if (entitlementCreates.length > 0) {
    await db.planEntitlement.createMany({
      data: entitlementCreates,
      skipDuplicates: true,
    });
  }

  await db.topUpPackage.createMany({
    data: [
      {
        code: TOPUP_PACK_SMALL_CODE,
        name: "Starter Credit Pack",
        description: "Prepaid credit pack for overflow beyond your weekly rolling allowance.",
        creditUnits: 10000,
        currency: "NGN",
        priceMinor: null,
        pricingConfigured: false,
        expiryDays: 90,
        isActive: true,
      },
      {
        code: TOPUP_PACK_MEDIUM_CODE,
        name: "Growth Credit Pack",
        description: "Expanded prepaid credit pack for sustained specialist workflows.",
        creditUnits: 50000,
        currency: "NGN",
        priceMinor: null,
        pricingConfigured: false,
        expiryDays: 180,
        isActive: true,
      },
    ],
    skipDuplicates: true,
  });
}

export async function listActivePlans(prisma: DbClient): Promise<SerializedBillingPlan[]> {
  await ensureDefaultBillingCatalog(prisma);
  const plans = await prisma.billingPlan.findMany({
    where: { isActive: true },
    include: { entitlements: true },
    orderBy: [{ tier: "asc" }, { createdAt: "asc" }],
  });
  return plans.map(serializeBillingPlan);
}

export async function getRawPlanByCode(
  db: DbClient,
  code: string
): Promise<PlanWithEntitlements> {
  await ensureDefaultBillingCatalog(db);
  const plan = await db.billingPlan.findUnique({
    where: { code },
    include: { entitlements: true },
  });
  if (!plan || !plan.isActive) {
    throw new AppError(404, "plan_not_found", `Billing plan '${code}' not found.`);
  }
  return plan;
}

export async function getPlanByCode(
  prisma: DbClient,
  code: string
): Promise<SerializedBillingPlan> {
  const plan = await getRawPlanByCode(prisma, code);
  return serializeBillingPlan(plan);
}

export async function getDefaultFreePlan(db: DbClient): Promise<PlanWithEntitlements> {
  await ensureDefaultBillingCatalog(db);
  const plan = await db.billingPlan.findFirst({
    where: {
      OR: [{ code: DEFAULT_FREE_PLAN_CODE }, { isDefault: true }],
      isActive: true,
    },
    include: { entitlements: true },
    orderBy: { isDefault: "desc" },
  });
  if (!plan || !plan.entitlements) {
    throw new AppError(500, "billing_catalog_unavailable", "Default free billing plan missing.");
  }
  return plan;
}

export async function listActiveTopUpPackages(
  prisma: DbClient
): Promise<SerializedTopUpPackage[]> {
  await ensureDefaultBillingCatalog(prisma);
  const pkgs = await prisma.topUpPackage.findMany({
    where: { isActive: true },
    orderBy: [{ creditUnits: "asc" }, { createdAt: "asc" }],
  });
  return pkgs.map(serializeTopUpPackage);
}

export async function getRawTopUpPackageByCode(
  db: DbClient,
  code: string
): Promise<TopUpPackage> {
  await ensureDefaultBillingCatalog(db);
  const pkg = await db.topUpPackage.findUnique({
    where: { code },
  });
  if (!pkg || !pkg.isActive) {
    throw new AppError(
      404,
      "top_up_package_not_found",
      `Top-up package '${code}' not found.`
    );
  }
  return pkg;
}
