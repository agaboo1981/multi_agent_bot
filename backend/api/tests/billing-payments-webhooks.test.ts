import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { createFlutterwaveProvider } from "../src/modules/billing/payments/flutterwave.provider.js";
import { createPaystackProvider } from "../src/modules/billing/payments/paystack.provider.js";
import {
  ensureDefaultBillingCatalog,
  PRO_MONTHLY_PLAN_CODE,
  TOPUP_PACK_SMALL_CODE,
} from "../src/modules/billing/plans.service.js";
import {
  createTestPrisma,
  registerTestUser,
  resetDatabase,
  TEST_INTERNAL_SECRET,
} from "./helpers/test-app.js";

const TEST_PAYSTACK_SECRET = "sk_test_paystack_mock_signing_secret_12345";
const TEST_FLW_SECRET = "FLWSECK_TEST_mock_secret_12345";
const TEST_FLW_WEBHOOK_HASH = "flw_test_webhook_hash_secret_98765";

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

function signPaystackWebhook(rawBody: string, secret = TEST_PAYSTACK_SECRET): string {
  return createHmac("sha512", secret).update(rawBody, "utf8").digest("hex");
}

describe("Milestone 7 — Payment Abstraction, Pricing Guards, Verification & Webhooks", () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;

  // Dynamic mock response registry keyed by reference
  const mockVerifyResponses = new Map<
    string,
    {
      status: string;
      amount: number;
      currency: string;
      id: string | number;
    }
  >();

  const paystackFetchMock: typeof fetch = vi.fn(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/transaction/initialize")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { reference?: string };
      return new Response(
        JSON.stringify({
          status: true,
          message: "Authorization URL created",
          data: {
            authorization_url: `https://checkout.paystack.test/${body.reference}`,
            access_code: `acc_${body.reference}`,
            reference: body.reference,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    if (url.includes("/transaction/verify/")) {
      const ref = decodeURIComponent(url.split("/transaction/verify/")[1] ?? "");
      const mock = mockVerifyResponses.get(ref) ?? {
        status: "pending",
        amount: 0,
        currency: "NGN",
        id: 1,
      };
      return new Response(
        JSON.stringify({
          status: true,
          message: "Verification successful",
          data: {
            id: mock.id,
            reference: ref,
            status: mock.status,
            amount: mock.amount,
            currency: mock.currency,
            paid_at: "2026-12-03T12:00:00Z",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    return new Response("Not found", { status: 404 });
  }) as unknown as typeof fetch;

  const flutterwaveFetchMock: typeof fetch = vi.fn(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/payments")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { tx_ref?: string };
      return new Response(
        JSON.stringify({
          status: "success",
          message: "Hosted Link",
          data: {
            link: `https://checkout.flutterwave.test/${body.tx_ref}`,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    if (url.includes("/transactions/verify_by_reference")) {
      const parsed = new URL(url);
      const ref = parsed.searchParams.get("tx_ref") ?? "";
      const mock = mockVerifyResponses.get(ref) ?? {
        status: "pending",
        amount: 0,
        currency: "NGN",
        id: 2,
      };
      return new Response(
        JSON.stringify({
          status: "success",
          message: "Transaction fetched successfully",
          data: {
            id: mock.id,
            tx_ref: ref,
            status: mock.status,
            // Flutterwave API returns major units
            amount: mock.amount / 100,
            currency: mock.currency,
            created_at: "2026-12-03T12:00:00Z",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    return new Response("Not found", { status: 404 });
  }) as unknown as typeof fetch;

  beforeAll(async () => {
    prisma = createTestPrisma();
    await prisma.$connect();
    await resetDatabase(prisma);

    app = await buildApp({
      prisma,
      clerkAuthResolver: testClerkResolver,
      internalServiceSecret: TEST_INTERNAL_SECRET,
      defaultPaymentProvider: "paystack",
      paymentProviders: {
        paystack: createPaystackProvider({
          secretKey: TEST_PAYSTACK_SECRET,
          livePaymentsEnabled: false,
          fetchImpl: paystackFetchMock,
        }),
        flutterwave: createFlutterwaveProvider({
          secretKey: TEST_FLW_SECRET,
          webhookHash: TEST_FLW_WEBHOOK_HASH,
          livePaymentsEnabled: false,
          fetchImpl: flutterwaveFetchMock,
        }),
      },
    });
  });

  beforeEach(async () => {
    mockVerifyResponses.clear();
    vi.clearAllMocks();
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  it("refuses checkout and top-ups with 422 pricing_not_configured when commercial prices are unset", async () => {
    const user = await registerTestUser(app, "noprice@example.com", "NoPrice");

    const subCheckout = await app.inject({
      method: "POST",
      url: "/api/v1/billing/subscription/checkout",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { planCode: "pro_monthly" },
    });
    expect(subCheckout.statusCode).toBe(422);
    expect(subCheckout.json().error).toBe("pricing_not_configured");

    const changePlan = await app.inject({
      method: "POST",
      url: "/api/v1/billing/subscription/change-plan",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { planCode: "pro_monthly" },
    });
    expect(changePlan.statusCode).toBe(422);
    expect(changePlan.json().error).toBe("pricing_not_configured");

    const topupSmall = await app.inject({
      method: "POST",
      url: "/api/v1/billing/top-ups/initiate",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { packageCode: "topup_pack_small" },
    });
    expect(topupSmall.statusCode).toBe(422);
    expect(topupSmall.json().error).toBe("pricing_not_configured");

    const topupMedium = await app.inject({
      method: "POST",
      url: "/api/v1/billing/top-ups/initiate",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { packageCode: "topup_pack_medium" },
    });
    expect(topupMedium.statusCode).toBe(422);
    expect(topupMedium.json().error).toBe("pricing_not_configured");

    // Checking out default free plan is rejected with 400
    const freeCheckout = await app.inject({
      method: "POST",
      url: "/api/v1/billing/subscription/checkout",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { planCode: "free" },
    });
    expect(freeCheckout.statusCode).toBe(400);
    expect(freeCheckout.json().error).toBe("invalid_checkout_plan");
  });

  it("refuses live external network payment calls when BILLING_LIVE_PAYMENTS_ENABLED=false without mock fetch", async () => {
    const guardedApp = await buildApp({
      prisma,
      clerkAuthResolver: testClerkResolver,
      internalServiceSecret: TEST_INTERNAL_SECRET,
      paymentProviders: {
        paystack: createPaystackProvider({
          secretKey: "sk_test_dummy",
          livePaymentsEnabled: false,
        }),
        flutterwave: createFlutterwaveProvider({
          secretKey: "flw_dummy",
          webhookHash: "hash_dummy",
          livePaymentsEnabled: false,
        }),
      },
    });

    try {
      const user = await registerTestUser(guardedApp, "nolive@example.com", "NoLive");
      await ensureDefaultBillingCatalog(prisma);
      await prisma.billingPlan.update({
        where: { code: PRO_MONTHLY_PLAN_CODE },
        data: { monthlyPriceMinor: 1500000, pricingConfigured: true },
      });

      const res = await guardedApp.inject({
        method: "POST",
        url: "/api/v1/billing/subscription/checkout",
        headers: { authorization: `Bearer ${user.token}` },
        payload: { planCode: "pro_monthly", provider: "paystack" },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe("payment_provider_unavailable");
    } finally {
      await guardedApp.close();
    }
  });

  it("completes Paystack checkout via server-side verify, blocks tampered amounts, prevents premature activation, and supports downgrade to free", async () => {
    const user = await registerTestUser(app, "paystack-sub@example.com", "PaySub");
    await ensureDefaultBillingCatalog(prisma);
    await prisma.billingPlan.update({
      where: { code: PRO_MONTHLY_PLAN_CODE },
      data: { monthlyPriceMinor: 1500000, currency: "NGN", pricingConfigured: true },
    });

    const checkout1 = await app.inject({
      method: "POST",
      url: "/api/v1/billing/subscription/checkout",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        planCode: "pro_monthly",
        provider: "paystack",
        idempotencyKey: "sub-checkout-1",
      },
    });
    expect(checkout1.statusCode).toBe(201);
    const body1 = checkout1.json();
    expect(body1.deduplicated).toBe(false);
    expect(body1.authorizationUrl).toContain("https://checkout.paystack.test/");
    const txId = body1.transaction.id as string;
    const reference = body1.reference as string;

    // Idempotent duplicate checkout returns 200 with exact same transaction
    const checkout2 = await app.inject({
      method: "POST",
      url: "/api/v1/billing/subscription/checkout",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        planCode: "pro_monthly",
        provider: "paystack",
        idempotencyKey: "sub-checkout-1",
      },
    });
    expect(checkout2.statusCode).toBe(200);
    expect(checkout2.json().deduplicated).toBe(true);
    expect(checkout2.json().transaction.id).toBe(txId);

    // Before verification, user MUST still be on free plan!
    let ent = await app.inject({
      method: "GET",
      url: "/api/v1/billing/entitlements",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(ent.json().plan.code).toBe("free");

    // Attempt verify while provider still reports pending -> does not activate
    mockVerifyResponses.set(reference, {
      status: "pending",
      amount: 1500000,
      currency: "NGN",
      id: 1001,
    });
    const pendingVerify = await app.inject({
      method: "POST",
      url: `/api/v1/billing/transactions/${txId}/verify`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(pendingVerify.statusCode).toBe(200);
    expect(pendingVerify.json().verifiedStatus).toBe("pending");
    ent = await app.inject({
      method: "GET",
      url: "/api/v1/billing/entitlements",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(ent.json().plan.code).toBe("free");

    // Amount tampering mismatch -> fails 409 without activating
    const tamperedCheckout = await app.inject({
      method: "POST",
      url: "/api/v1/billing/subscription/checkout",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { planCode: "pro_monthly", provider: "paystack" },
    });
    const tamperedTxId = tamperedCheckout.json().transaction.id as string;
    const tamperedRef = tamperedCheckout.json().reference as string;
    mockVerifyResponses.set(tamperedRef, {
      status: "success",
      amount: 100, // Wrong amount!
      currency: "NGN",
      id: 1002,
    });
    const mismatchVerify = await app.inject({
      method: "POST",
      url: `/api/v1/billing/transactions/${tamperedTxId}/verify`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(mismatchVerify.statusCode).toBe(409);
    expect(mismatchVerify.json().error).toBe("payment_verification_mismatch");

    const failedTamperedTx = await prisma.paymentTransaction.findUniqueOrThrow({
      where: { id: tamperedTxId },
    });
    expect(failedTamperedTx.status).toBe("failed");
    expect(failedTamperedTx.failureReason).toContain("mismatch");

    // Genuine success -> activates pro_monthly cleanly
    mockVerifyResponses.set(reference, {
      status: "success",
      amount: 1500000,
      currency: "NGN",
      id: 1003,
    });
    const okVerify = await app.inject({
      method: "POST",
      url: `/api/v1/billing/transactions/${txId}/verify`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(okVerify.statusCode).toBe(200);
    expect(okVerify.json().verifiedStatus).toBe("succeeded");
    expect(okVerify.json().alreadyCompleted).toBe(false);

    // Repeat verify is idempotent and does not duplicate SubscriptionEvents
    const repeatVerify = await app.inject({
      method: "POST",
      url: `/api/v1/billing/transactions/${txId}/verify`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(repeatVerify.statusCode).toBe(200);
    expect(repeatVerify.json().alreadyCompleted).toBe(true);

    ent = await app.inject({
      method: "GET",
      url: "/api/v1/billing/entitlements",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(ent.json().plan.code).toBe("pro_monthly");
    expect(ent.json().limits.weeklyUsageAllowanceUnits).toBe(100000);

    // Change plan back to free without checkout
    const downgrade = await app.inject({
      method: "POST",
      url: "/api/v1/billing/subscription/change-plan",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { planCode: "free" },
    });
    expect(downgrade.statusCode).toBe(200);
    expect(downgrade.json().checkoutRequired).toBe(false);
    expect(downgrade.json().effectivePlan.code).toBe("free");
  });

  it("verifies Paystack HMAC-SHA512 webhook signatures, credits prepaid ledger once, and deduplicates webhook replays", async () => {
    const user = await registerTestUser(app, "ps-wh@example.com", "PayWebhook");
    const otherUser = await registerTestUser(app, "other-tx@example.com", "OtherTx");
    await ensureDefaultBillingCatalog(prisma);
    await prisma.topUpPackage.update({
      where: { code: TOPUP_PACK_SMALL_CODE },
      data: { priceMinor: 500000, currency: "NGN", pricingConfigured: true },
    });

    const topupRes = await app.inject({
      method: "POST",
      url: "/api/v1/billing/top-ups/initiate",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { packageCode: "topup_pack_small", provider: "paystack" },
    });
    expect(topupRes.statusCode).toBe(201);
    const txId = topupRes.json().transaction.id as string;
    const reference = topupRes.json().reference as string;

    // Cross-user verify isolation -> 404
    const foreignVerify = await app.inject({
      method: "POST",
      url: `/api/v1/billing/transactions/${txId}/verify`,
      headers: { authorization: `Bearer ${otherUser.token}` },
    });
    expect(foreignVerify.statusCode).toBe(404);

    const webhookPayload = JSON.stringify({
      event: "charge.success",
      data: {
        id: 778899,
        reference,
        amount: 500000,
        currency: "NGN",
        status: "success",
      },
    });

    // Reject missing or forged x-paystack-signature
    const missingSig = await app.inject({
      method: "POST",
      url: "/api/webhooks/payments/paystack",
      headers: { "content-type": "application/json" },
      payload: webhookPayload,
    });
    expect(missingSig.statusCode).toBe(400);
    expect(missingSig.json().error).toBe("invalid_webhook_signature");

    const badSig = await app.inject({
      method: "POST",
      url: "/api/webhooks/payments/paystack",
      headers: {
        "content-type": "application/json",
        "x-paystack-signature": "0".repeat(128),
      },
      payload: webhookPayload,
    });
    expect(badSig.statusCode).toBe(400);
    expect(badSig.json().error).toBe("invalid_webhook_signature");
    expect(await prisma.billingWebhookEvent.count()).toBe(0);

    // Valid signature -> verifies with Paystack API -> credits 10000 units
    mockVerifyResponses.set(reference, {
      status: "success",
      amount: 500000,
      currency: "NGN",
      id: 778899,
    });

    const validWh = await app.inject({
      method: "POST",
      url: "/api/webhooks/payments/paystack",
      headers: {
        "content-type": "application/json",
        "x-paystack-signature": signPaystackWebhook(webhookPayload),
      },
      payload: webhookPayload,
    });
    expect(validWh.statusCode).toBe(200);
    expect(validWh.json().deduplicated).toBe(false);
    expect(validWh.json().status).toBe("processed");

    const bal1 = await app.inject({
      method: "GET",
      url: "/api/v1/billing/credits/balance",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(bal1.json().balanceUnits).toBe(10000);

    // Replay exact same webhook -> deduplicated, zero double-credit
    const replayWh = await app.inject({
      method: "POST",
      url: "/api/webhooks/payments/paystack",
      headers: {
        "content-type": "application/json",
        "x-paystack-signature": signPaystackWebhook(webhookPayload),
      },
      payload: webhookPayload,
    });
    expect(replayWh.statusCode).toBe(200);
    expect(replayWh.json().deduplicated).toBe(true);

    // Even a DIFFERENT event ID referencing the same transaction cannot double-credit
    const secondEventPayload = JSON.stringify({
      event: "charge.success",
      data: {
        id: 999999,
        reference,
        amount: 500000,
        currency: "NGN",
        status: "success",
      },
    });
    const secondWh = await app.inject({
      method: "POST",
      url: "/api/webhooks/payments/paystack",
      headers: {
        "content-type": "application/json",
        "x-paystack-signature": signPaystackWebhook(secondEventPayload),
      },
      payload: secondEventPayload,
    });
    expect(secondWh.statusCode).toBe(200);

    const bal2 = await app.inject({
      method: "GET",
      url: "/api/v1/billing/credits/balance",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(bal2.json().balanceUnits).toBe(10000);
    expect(
      await prisma.creditLedgerEntry.count({ where: { userId: user.userId } })
    ).toBe(1);
  });

  it("supports Flutterwave top-up initiation, verif-hash webhook validation, and replay idempotency", async () => {
    const user = await registerTestUser(app, "flw@example.com", "FlwUser");
    await ensureDefaultBillingCatalog(prisma);
    await prisma.topUpPackage.update({
      where: { code: TOPUP_PACK_SMALL_CODE },
      data: { priceMinor: 750000, currency: "NGN", pricingConfigured: true },
    });

    const initRes = await app.inject({
      method: "POST",
      url: "/api/v1/billing/top-ups/initiate",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { packageCode: "topup_pack_small", provider: "flutterwave" },
    });
    expect(initRes.statusCode).toBe(201);
    const reference = initRes.json().reference as string;
    expect(initRes.json().authorizationUrl).toContain(
      `https://checkout.flutterwave.test/${reference}`
    );

    const flwPayload = JSON.stringify({
      event: "charge.completed",
      data: {
        id: 554433,
        tx_ref: reference,
        amount: 7500,
        currency: "NGN",
        status: "successful",
      },
    });

    // Reject wrong verif-hash
    const badHash = await app.inject({
      method: "POST",
      url: "/api/webhooks/payments/flutterwave",
      headers: {
        "content-type": "application/json",
        "verif-hash": "wrong-hash",
      },
      payload: flwPayload,
    });
    expect(badHash.statusCode).toBe(400);
    expect(badHash.json().error).toBe("invalid_webhook_signature");

    // Valid verif-hash -> verifies with Flutterwave verify_by_reference -> credits once
    mockVerifyResponses.set(reference, {
      status: "successful",
      amount: 750000,
      currency: "NGN",
      id: 554433,
    });

    const okWh = await app.inject({
      method: "POST",
      url: "/api/webhooks/payments/flutterwave",
      headers: {
        "content-type": "application/json",
        "verif-hash": TEST_FLW_WEBHOOK_HASH,
      },
      payload: flwPayload,
    });
    expect(okWh.statusCode).toBe(200);
    expect(okWh.json().status).toBe("processed");

    const replayWh = await app.inject({
      method: "POST",
      url: "/api/webhooks/payments/flutterwave",
      headers: {
        "content-type": "application/json",
        "verif-hash": TEST_FLW_WEBHOOK_HASH,
      },
      payload: flwPayload,
    });
    expect(replayWh.statusCode).toBe(200);
    expect(replayWh.json().deduplicated).toBe(true);

    const txList = await app.inject({
      method: "GET",
      url: "/api/v1/billing/transactions?purpose=top_up&status=succeeded",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(txList.statusCode).toBe(200);
    expect(txList.json().items).toHaveLength(1);
    expect(txList.json().items[0].provider).toBe("flutterwave");

    const bal = await app.inject({
      method: "GET",
      url: "/api/v1/billing/credits/balance",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(bal.json().balanceUnits).toBe(10000);
  });
});
