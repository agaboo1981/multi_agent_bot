import {
  type PaymentTransaction,
  Prisma,
  type PrismaClient,
} from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";
import { AppError } from "../../../shared/errors.js";
import { redactSensitiveText } from "../../../shared/secret-guard.js";
import type { AuthContext } from "../../auth/auth.guard.js";
import { ensureCurrentAllowancePeriod } from "../allowances.service.js";
import type { TransactionsQueryInput } from "../billing.schemas.js";
import { creditPrepaidTopUp, ensureCreditAccount } from "../ledger.service.js";
import {
  ensureDefaultBillingCatalog,
  getRawPlanByCode,
  getRawTopUpPackageByCode,
} from "../plans.service.js";
import { activateOrRenewSubscription } from "../subscriptions.service.js";
import type {
  PaymentProviderAdapter,
  PaymentProviderName,
} from "./payment-provider.interface.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export type PaymentProviderRegistry = Partial<
  Record<PaymentProviderName, PaymentProviderAdapter>
>;

export function serializePaymentTransaction(tx: PaymentTransaction) {
  return {
    id: tx.id,
    userId: tx.userId,
    workspaceId: tx.workspaceId,
    purpose: tx.purpose,
    status: tx.status,
    provider: tx.provider,
    reference: tx.reference,
    providerTransactionId: tx.providerTransactionId,
    planId: tx.planId,
    topUpPackageId: tx.topUpPackageId,
    subscriptionId: tx.subscriptionId,
    creditAccountId: tx.creditAccountId,
    amountMinor: tx.amountMinor,
    currency: tx.currency,
    authorizationUrl: tx.authorizationUrl,
    failureReason: tx.failureReason ? redactSensitiveText(tx.failureReason) : null,
    verifiedAt: tx.verifiedAt?.toISOString() ?? null,
    completedAt: tx.completedAt?.toISOString() ?? null,
    createdAt: tx.createdAt.toISOString(),
    updatedAt: tx.updatedAt.toISOString(),
  };
}

export function createPaymentsService(options: {
  providers: PaymentProviderRegistry;
  defaultProvider?: PaymentProviderName;
}) {
  const defaultProvider: PaymentProviderName = options.defaultProvider ?? "paystack";

  function resolveAdapter(provider?: PaymentProviderName): PaymentProviderAdapter {
    const chosen = provider ?? defaultProvider;
    const adapter = options.providers[chosen];
    if (!adapter) {
      throw new AppError(
        400,
        "unsupported_payment_provider",
        `Payment provider '${chosen}' is not supported.`
      );
    }
    return adapter;
  }

  async function initiateSubscriptionCheckout(
    prisma: PrismaClient,
    auth: AuthContext,
    input: {
      planCode: string;
      provider?: PaymentProviderName;
      callbackUrl?: string;
      idempotencyKey?: string;
    }
  ) {
    await ensureDefaultBillingCatalog(prisma);
    const plan = await getRawPlanByCode(prisma, input.planCode);

    if (plan.isDefault || plan.monthlyPriceMinor === 0) {
      throw new AppError(
        400,
        "invalid_checkout_plan",
        "Default free plan does not require payment checkout."
      );
    }

    if (
      !plan.pricingConfigured ||
      plan.monthlyPriceMinor === null ||
      plan.monthlyPriceMinor <= 0
    ) {
      throw new AppError(
        422,
        "pricing_not_configured",
        `Pricing is not configured for plan '${plan.code}'.`
      );
    }

    if (input.idempotencyKey) {
      const existing = await prisma.paymentTransaction.findUnique({
        where: {
          userId_idempotencyKey: {
            userId: auth.userId,
            idempotencyKey: input.idempotencyKey,
          },
        },
      });
      if (existing) {
        if (existing.workspaceId !== auth.workspaceId) {
          throw new AppError(
            403,
            "forbidden",
            "Payment idempotency key belongs to another workspace."
          );
        }
        return {
          transaction: serializePaymentTransaction(existing),
          authorizationUrl: existing.authorizationUrl,
          reference: existing.reference,
          deduplicated: true,
        };
      }
    }

    const adapter = resolveAdapter(input.provider);
    const user = await prisma.user.findUnique({
      where: { id: auth.userId },
      select: { email: true },
    });
    const email = user?.email ?? `${auth.userId}@users.local`;
    const reference = `sub_${randomUUID().replace(/-/g, "")}`;

    let txRow = await prisma.paymentTransaction.create({
      data: {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        purpose: "subscription",
        status: "initiated",
        provider: adapter.name,
        reference,
        idempotencyKey: input.idempotencyKey ?? null,
        planId: plan.id,
        amountMinor: plan.monthlyPriceMinor,
        currency: plan.currency,
        metadataJson: {
          planCode: plan.code,
          workspaceId: auth.workspaceId,
        },
      },
    });

    try {
      const initiated = await adapter.initiatePayment({
        reference,
        amountMinor: plan.monthlyPriceMinor,
        currency: plan.currency,
        email,
        callbackUrl: input.callbackUrl,
        metadata: {
          transactionId: txRow.id,
          purpose: "subscription",
          planCode: plan.code,
          userId: auth.userId,
          workspaceId: auth.workspaceId,
        },
      });

      txRow = await prisma.paymentTransaction.update({
        where: { id: txRow.id },
        data: {
          status: "pending",
          authorizationUrl: initiated.authorizationUrl,
          providerTransactionId: initiated.providerTransactionId ?? null,
        },
      });

      return {
        transaction: serializePaymentTransaction(txRow),
        authorizationUrl: txRow.authorizationUrl,
        reference: txRow.reference,
        deduplicated: false,
      };
    } catch (err) {
      const safeReason = redactSensitiveText(
        err instanceof Error ? err.message : "Payment initiation failed."
      );
      await prisma.paymentTransaction.update({
        where: { id: txRow.id },
        data: {
          status: "failed",
          failureReason: safeReason,
        },
      });
      throw err;
    }
  }

  async function initiateTopUp(
    prisma: PrismaClient,
    auth: AuthContext,
    input: {
      packageCode: string;
      provider?: PaymentProviderName;
      callbackUrl?: string;
      idempotencyKey?: string;
    }
  ) {
    await ensureDefaultBillingCatalog(prisma);
    const pkg = await getRawTopUpPackageByCode(prisma, input.packageCode);

    if (!pkg.pricingConfigured || pkg.priceMinor === null || pkg.priceMinor <= 0) {
      throw new AppError(
        422,
        "pricing_not_configured",
        `Pricing is not configured for top-up package '${pkg.code}'.`
      );
    }

    if (input.idempotencyKey) {
      const existing = await prisma.paymentTransaction.findUnique({
        where: {
          userId_idempotencyKey: {
            userId: auth.userId,
            idempotencyKey: input.idempotencyKey,
          },
        },
      });
      if (existing) {
        if (existing.workspaceId !== auth.workspaceId) {
          throw new AppError(
            403,
            "forbidden",
            "Payment idempotency key belongs to another workspace."
          );
        }
        return {
          transaction: serializePaymentTransaction(existing),
          authorizationUrl: existing.authorizationUrl,
          reference: existing.reference,
          deduplicated: true,
        };
      }
    }

    const adapter = resolveAdapter(input.provider);
    const account = await ensureCreditAccount(prisma, auth.userId, auth.workspaceId);
    const user = await prisma.user.findUnique({
      where: { id: auth.userId },
      select: { email: true },
    });
    const email = user?.email ?? `${auth.userId}@users.local`;
    const reference = `top_${randomUUID().replace(/-/g, "")}`;

    let txRow = await prisma.paymentTransaction.create({
      data: {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        purpose: "top_up",
        status: "initiated",
        provider: adapter.name,
        reference,
        idempotencyKey: input.idempotencyKey ?? null,
        topUpPackageId: pkg.id,
        creditAccountId: account.id,
        amountMinor: pkg.priceMinor,
        currency: pkg.currency,
        metadataJson: {
          packageCode: pkg.code,
          creditUnits: pkg.creditUnits,
          workspaceId: auth.workspaceId,
        },
      },
    });

    try {
      const initiated = await adapter.initiatePayment({
        reference,
        amountMinor: pkg.priceMinor,
        currency: pkg.currency,
        email,
        callbackUrl: input.callbackUrl,
        metadata: {
          transactionId: txRow.id,
          purpose: "top_up",
          packageCode: pkg.code,
          creditUnits: pkg.creditUnits,
          userId: auth.userId,
          workspaceId: auth.workspaceId,
        },
      });

      txRow = await prisma.paymentTransaction.update({
        where: { id: txRow.id },
        data: {
          status: "pending",
          authorizationUrl: initiated.authorizationUrl,
          providerTransactionId: initiated.providerTransactionId ?? null,
        },
      });

      return {
        transaction: serializePaymentTransaction(txRow),
        authorizationUrl: txRow.authorizationUrl,
        reference: txRow.reference,
        deduplicated: false,
      };
    } catch (err) {
      const safeReason = redactSensitiveText(
        err instanceof Error ? err.message : "Payment initiation failed."
      );
      await prisma.paymentTransaction.update({
        where: { id: txRow.id },
        data: {
          status: "failed",
          failureReason: safeReason,
        },
      });
      throw err;
    }
  }

  async function completeTransactionByReference(
    prisma: PrismaClient,
    providerName: PaymentProviderName,
    reference: string
  ) {
    const adapter = resolveAdapter(providerName);
    const verification = await adapter.verifyPayment(reference);

    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM payment_transactions WHERE reference = ${reference} FOR UPDATE`;

      const txRow = await tx.paymentTransaction.findUnique({
        where: { reference },
        include: {
          plan: { include: { entitlements: true } },
          topUpPackage: true,
        },
      });

      if (!txRow) {
        throw new AppError(404, "transaction_not_found", "Payment transaction not found.");
      }

      if (txRow.provider !== providerName) {
        throw new AppError(
          409,
          "payment_provider_mismatch",
          "Transaction payment provider mismatch."
        );
      }

      if (txRow.status === "succeeded") {
        return {
          mismatch: false as const,
          transaction: serializePaymentTransaction(txRow),
          alreadyCompleted: true,
          verifiedStatus: "succeeded" as const,
        };
      }

      if (verification.status === "pending") {
        return {
          mismatch: false as const,
          transaction: serializePaymentTransaction(txRow),
          alreadyCompleted: false,
          verifiedStatus: "pending" as const,
        };
      }

      if (verification.status === "failed" || verification.status === "cancelled") {
        const failedTx = await tx.paymentTransaction.update({
          where: { id: txRow.id },
          data: {
            status: verification.status,
            providerTransactionId:
              verification.providerTransactionId ?? txRow.providerTransactionId,
            failureReason: `Provider reported status '${verification.status}'.`,
          },
        });
        return {
          mismatch: false as const,
          transaction: serializePaymentTransaction(failedTx),
          alreadyCompleted: false,
          verifiedStatus: verification.status,
        };
      }

      // Strictly verify verified amountMinor and currency match stored transaction expectations
      if (
        verification.amountMinor !== txRow.amountMinor ||
        verification.currency.toUpperCase() !== txRow.currency.toUpperCase()
      ) {
        await tx.paymentTransaction.update({
          where: { id: txRow.id },
          data: {
            status: "failed",
            failureReason: `Amount/currency mismatch: expected ${txRow.amountMinor} ${txRow.currency}, got ${verification.amountMinor} ${verification.currency}.`,
          },
        });
        return { mismatch: true as const };
      }

      const now = new Date();
      let subscriptionId = txRow.subscriptionId;

      if (txRow.purpose === "subscription" && txRow.planId) {
        const sub = await activateOrRenewSubscription(tx, {
          userId: txRow.userId,
          workspaceId: txRow.workspaceId,
          planId: txRow.planId,
          paymentProvider: txRow.provider,
          providerSubscriptionRef:
            verification.providerTransactionId ?? txRow.reference,
          actor: "payment_verification",
          reason: `Activated via verified ${txRow.provider} payment ${txRow.reference}.`,
          now,
        });
        subscriptionId = sub.id;
        await ensureCurrentAllowancePeriod(tx, {
          userId: txRow.userId,
          workspaceId: txRow.workspaceId,
          effectivePlan: sub.plan,
          subscriptionId: sub.id,
          rollingAnchorAt: sub.rollingAnchorAt,
          anchorKey: `sub:${sub.id}:${sub.rollingAnchorAt.getTime()}`,
          now,
        });
      }

      if (txRow.purpose === "top_up" && txRow.topUpPackage) {
        const pkg = txRow.topUpPackage;
        const expiresAt =
          pkg.expiryDays && pkg.expiryDays > 0
            ? new Date(now.getTime() + pkg.expiryDays * DAY_MS)
            : null;
        await creditPrepaidTopUp(tx, {
          userId: txRow.userId,
          workspaceId: txRow.workspaceId,
          amountUnits: pkg.creditUnits,
          idempotencyKey: `payment_topup_${txRow.id}`,
          referenceType: "payment_transaction",
          referenceId: txRow.id,
          description: `Prepaid top-up: ${pkg.name}`,
          expiresAt,
          metadata: {
            packageCode: pkg.code,
            provider: txRow.provider,
            reference: txRow.reference,
          },
        });
      }

      const completedTx = await tx.paymentTransaction.update({
        where: { id: txRow.id },
        data: {
          status: "succeeded",
          providerTransactionId:
            verification.providerTransactionId ?? txRow.providerTransactionId,
          subscriptionId,
          verifiedAt: now,
          completedAt: now,
          failureReason: null,
        },
      });

      return {
        mismatch: false as const,
        transaction: serializePaymentTransaction(completedTx),
        alreadyCompleted: false,
        verifiedStatus: "succeeded" as const,
      };
    });

    if (outcome.mismatch) {
      throw new AppError(
        409,
        "payment_verification_mismatch",
        "Verified payment amount or currency does not match transaction."
      );
    }

    return {
      transaction: outcome.transaction,
      alreadyCompleted: outcome.alreadyCompleted,
      verifiedStatus: outcome.verifiedStatus,
    };
  }

  async function verifyAndCompleteTransaction(
    prisma: PrismaClient,
    auth: AuthContext,
    transactionId: string
  ) {
    const txRow = await prisma.paymentTransaction.findFirst({
      where: {
        id: transactionId,
        userId: auth.userId,
        workspaceId: auth.workspaceId,
      },
    });
    if (!txRow) {
      throw new AppError(404, "transaction_not_found", "Payment transaction not found.");
    }

    return completeTransactionByReference(
      prisma,
      txRow.provider as PaymentProviderName,
      txRow.reference
    );
  }

  async function handlePaymentWebhook(
    prisma: PrismaClient,
    rawProvider: string,
    rawBody: string,
    headers: Record<string, string | string[] | undefined>
  ) {
    if (rawProvider !== "paystack" && rawProvider !== "flutterwave") {
      throw new AppError(
        400,
        "unsupported_payment_provider",
        `Unsupported payment provider '${rawProvider}'.`
      );
    }
    const providerName: PaymentProviderName = rawProvider;
    const adapter = resolveAdapter(providerName);

    // Must verify signature BEFORE creating any webhook or billing record
    const parsed = adapter.verifyAndParseWebhook(rawBody, headers);
    const payloadHash = createHash("sha256").update(rawBody).digest("hex");

    let webhookRecord;
    try {
      webhookRecord = await prisma.billingWebhookEvent.create({
        data: {
          provider: providerName,
          providerEventId: parsed.providerEventId,
          eventType: parsed.eventType,
          reference: parsed.reference,
          status: "received",
          payloadHash,
          payloadJson: parsed.payload as object,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        const existing = await prisma.billingWebhookEvent.findUniqueOrThrow({
          where: {
            provider_providerEventId: {
              provider: providerName,
              providerEventId: parsed.providerEventId,
            },
          },
        });
        if (existing.status === "processed" || existing.status === "ignored") {
          return {
            received: true,
            deduplicated: true,
            status: existing.status,
            eventId: existing.id,
          };
        }
        webhookRecord = existing;
      } else {
        throw err;
      }
    }

    if (!parsed.reference) {
      await prisma.billingWebhookEvent.update({
        where: { id: webhookRecord.id },
        data: { status: "ignored", processedAt: new Date() },
      });
      return {
        received: true,
        deduplicated: false,
        status: "ignored" as const,
        eventId: webhookRecord.id,
      };
    }

    const txRow = await prisma.paymentTransaction.findUnique({
      where: { reference: parsed.reference },
      select: { id: true, provider: true },
    });

    if (!txRow || txRow.provider !== providerName) {
      await prisma.billingWebhookEvent.update({
        where: { id: webhookRecord.id },
        data: { status: "ignored", processedAt: new Date() },
      });
      return {
        received: true,
        deduplicated: false,
        status: "ignored" as const,
        eventId: webhookRecord.id,
      };
    }

    try {
      const result = await completeTransactionByReference(
        prisma,
        providerName,
        parsed.reference
      );
      await prisma.billingWebhookEvent.update({
        where: { id: webhookRecord.id },
        data: {
          paymentTransactionId: txRow.id,
          status: "processed",
          processedAt: new Date(),
          errorMessage: null,
        },
      });
      return {
        received: true,
        deduplicated: false,
        status: "processed" as const,
        eventId: webhookRecord.id,
        transaction: result.transaction,
      };
    } catch (err) {
      const safeErr = redactSensitiveText(
        err instanceof Error ? err.message : "Webhook processing error."
      );
      await prisma.billingWebhookEvent.update({
        where: { id: webhookRecord.id },
        data: {
          paymentTransactionId: txRow.id,
          status: "failed",
          errorMessage: safeErr,
        },
      });
      throw err;
    }
  }

  async function listTransactions(
    prisma: PrismaClient,
    userId: string,
    workspaceId: string,
    query: TransactionsQueryInput
  ) {
    const where: Prisma.PaymentTransactionWhereInput = {
      userId,
      workspaceId,
      ...(query.purpose ? { purpose: query.purpose } : {}),
      ...(query.status ? { status: query.status } : {}),
    };

    const rows = await prisma.paymentTransaction.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: query.limit + 1,
      ...(query.cursor
        ? { cursor: { id: query.cursor }, skip: 1 }
        : { skip: query.offset }),
    });

    const hasMore = rows.length > query.limit;
    const items = rows.slice(0, query.limit).map(serializePaymentTransaction);
    const nextCursor = hasMore ? items[items.length - 1]?.id ?? null : null;

    return {
      items,
      hasMore,
      nextCursor,
    };
  }

  return {
    defaultProvider,
    initiateSubscriptionCheckout,
    initiateTopUp,
    completeTransactionByReference,
    verifyAndCompleteTransaction,
    handlePaymentWebhook,
    listTransactions,
  };
}

export type PaymentsService = ReturnType<typeof createPaymentsService>;
