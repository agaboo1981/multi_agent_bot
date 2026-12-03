import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import {
  cancelSubscriptionSchema,
  changePlanSchema,
  checkoutInitiateSchema,
  creditLedgerQuerySchema,
  topUpInitiateSchema,
  transactionIdParamSchema,
  transactionsQuerySchema,
  usageHistoryQuerySchema,
  usageSummaryQuerySchema,
  webhookProviderParamSchema,
} from "./billing.schemas.js";
import { resolveUserEntitlements } from "./entitlements.service.js";
import { getCreditBalance, listCreditLedger } from "./ledger.service.js";
import type { PaymentProviderName } from "./payments/payment-provider.interface.js";
import { createFlutterwaveProvider } from "./payments/flutterwave.provider.js";
import {
  createPaymentsService,
  type PaymentProviderRegistry,
} from "./payments/payments.service.js";
import { createPaystackProvider } from "./payments/paystack.provider.js";
import {
  listActivePlans,
  listActiveTopUpPackages,
} from "./plans.service.js";
import {
  cancelSubscription,
  changePlan,
  getUserSubscriptionWithHistory,
  serializeSubscription,
} from "./subscriptions.service.js";
import { getUsageSummary, listUsageHistory } from "./usage.service.js";

export interface RegisterBillingRoutesOptions {
  paymentProviders?: PaymentProviderRegistry;
  defaultPaymentProvider?: PaymentProviderName;
}

export function buildDefaultPaymentProviders(
  source: NodeJS.ProcessEnv = process.env
): PaymentProviderRegistry {
  const livePaymentsEnabled = source.BILLING_LIVE_PAYMENTS_ENABLED === "true";
  return {
    paystack: createPaystackProvider({
      secretKey: source.PAYSTACK_SECRET_KEY,
      livePaymentsEnabled,
    }),
    flutterwave: createFlutterwaveProvider({
      secretKey: source.FLUTTERWAVE_SECRET_KEY,
      webhookHash: source.FLUTTERWAVE_WEBHOOK_HASH,
      livePaymentsEnabled,
    }),
  };
}

export function registerBillingRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  authenticate: preHandlerHookHandler,
  options: RegisterBillingRoutesOptions = {}
): void {
  const providers = options.paymentProviders ?? buildDefaultPaymentProviders();
  const defaultProvider: PaymentProviderName =
    options.defaultPaymentProvider ??
    (process.env.DEFAULT_PAYMENT_PROVIDER === "flutterwave" ? "flutterwave" : "paystack");

  const paymentsService = createPaymentsService({
    providers,
    defaultProvider,
  });

  app.get("/api/v1/billing/plans", { preHandler: authenticate }, async () => {
    const [plans, topUpPackages] = await Promise.all([
      listActivePlans(prisma),
      listActiveTopUpPackages(prisma),
    ]);
    return { plans, topUpPackages };
  });

  app.get(
    "/api/v1/billing/subscription",
    { preHandler: authenticate },
    async (request) => {
      const auth = request.authContext!;
      return getUserSubscriptionWithHistory(prisma, auth.userId, auth.workspaceId);
    }
  );

  app.post(
    "/api/v1/billing/subscription/checkout",
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.authContext!;
      const body = checkoutInitiateSchema.parse(request.body ?? {});
      const result = await paymentsService.initiateSubscriptionCheckout(
        prisma,
        auth,
        body
      );
      return reply.code(result.deduplicated ? 200 : 201).send(result);
    }
  );

  app.post(
    "/api/v1/billing/subscription/cancel",
    { preHandler: authenticate },
    async (request) => {
      const auth = request.authContext!;
      const body = cancelSubscriptionSchema.parse(request.body ?? {});
      const updated = await cancelSubscription(
        prisma,
        auth.userId,
        auth.workspaceId,
        {
          immediate: body.immediate,
          reason: body.reason,
          actor: "user",
        }
      );
      return { subscription: serializeSubscription(updated) };
    }
  );

  app.post(
    "/api/v1/billing/subscription/change-plan",
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.authContext!;
      const body = changePlanSchema.parse(request.body ?? {});
      const result = await changePlan(
        prisma,
        auth.userId,
        auth.workspaceId,
        body.planCode,
        {
          actor: "user",
          initiatePaidCheckout: async (plan) =>
            paymentsService.initiateSubscriptionCheckout(prisma, auth, {
              planCode: plan.code,
              provider: body.provider,
              callbackUrl: body.callbackUrl,
              idempotencyKey: body.idempotencyKey,
            }),
        }
      );

      if (result.checkoutRequired && !result.checkout.deduplicated) {
        return reply.code(201).send(result);
      }
      return reply.code(200).send(result);
    }
  );

  app.get(
    "/api/v1/billing/entitlements",
    { preHandler: authenticate },
    async (request) => {
      const auth = request.authContext!;
      return resolveUserEntitlements(prisma, auth.userId, auth.workspaceId);
    }
  );

  app.get(
    "/api/v1/billing/usage/summary",
    { preHandler: authenticate },
    async (request) => {
      const auth = request.authContext!;
      const query = usageSummaryQuerySchema.parse(request.query ?? {});
      return getUsageSummary(prisma, auth.userId, auth.workspaceId, query);
    }
  );

  app.get(
    "/api/v1/billing/usage/history",
    { preHandler: authenticate },
    async (request) => {
      const auth = request.authContext!;
      const query = usageHistoryQuerySchema.parse(request.query ?? {});
      return listUsageHistory(prisma, auth.userId, auth.workspaceId, query);
    }
  );

  app.get(
    "/api/v1/billing/credits/balance",
    { preHandler: authenticate },
    async (request) => {
      const auth = request.authContext!;
      return getCreditBalance(prisma, auth.userId, auth.workspaceId);
    }
  );

  app.get(
    "/api/v1/billing/credits/ledger",
    { preHandler: authenticate },
    async (request) => {
      const auth = request.authContext!;
      const query = creditLedgerQuerySchema.parse(request.query ?? {});
      return listCreditLedger(prisma, auth.userId, auth.workspaceId, query);
    }
  );

  app.get(
    "/api/v1/billing/top-ups/packages",
    { preHandler: authenticate },
    async () => {
      const packages = await listActiveTopUpPackages(prisma);
      return { packages };
    }
  );

  app.post(
    "/api/v1/billing/top-ups/initiate",
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.authContext!;
      const body = topUpInitiateSchema.parse(request.body ?? {});
      const result = await paymentsService.initiateTopUp(prisma, auth, body);
      return reply.code(result.deduplicated ? 200 : 201).send(result);
    }
  );

  app.get(
    "/api/v1/billing/transactions",
    { preHandler: authenticate },
    async (request) => {
      const auth = request.authContext!;
      const query = transactionsQuerySchema.parse(request.query ?? {});
      return paymentsService.listTransactions(
        prisma,
        auth.userId,
        auth.workspaceId,
        query
      );
    }
  );

  app.post(
    "/api/v1/billing/transactions/:transactionId/verify",
    { preHandler: authenticate },
    async (request) => {
      const auth = request.authContext!;
      const { transactionId } = transactionIdParamSchema.parse(request.params);
      return paymentsService.verifyAndCompleteTransaction(
        prisma,
        auth,
        transactionId
      );
    }
  );

  app.register(async function paymentWebhookPlugin(scope) {
    // Capture exact raw request body string so HMAC-SHA512 / signature verification is exact
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_req, body, done) => {
        done(null, body);
      }
    );

    scope.post("/api/webhooks/payments/:provider", async (request, reply) => {
      const { provider } = webhookProviderParamSchema.parse(request.params);
      const rawBody =
        typeof request.body === "string"
          ? request.body
          : request.body
            ? JSON.stringify(request.body)
            : "";

      const result = await paymentsService.handlePaymentWebhook(
        prisma,
        provider,
        rawBody,
        request.headers
      );
      return reply.code(200).send(result);
    });
  });
}
