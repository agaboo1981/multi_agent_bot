import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { AppError } from "../../../shared/errors.js";
import type {
  InitiatePaymentInput,
  InitiatePaymentResult,
  ParsedPaymentWebhookEvent,
  PaymentProviderAdapter,
  VerifyPaymentResult,
} from "./payment-provider.interface.js";

export interface PaystackProviderOptions {
  secretKey?: string;
  livePaymentsEnabled?: boolean;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

function getHeaderCaseInsensitive(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      if (typeof v === "string") return v;
      if (Array.isArray(v)) return v[0];
    }
  }
  return undefined;
}

export function createPaystackProvider(
  options: PaystackProviderOptions = {}
): PaymentProviderAdapter {
  const secretKey = options.secretKey?.trim() || undefined;
  const livePaymentsEnabled = Boolean(options.livePaymentsEnabled);
  const baseUrl = (options.baseUrl ?? "https://api.paystack.co").replace(/\/+$/, "");
  const customFetch = options.fetchImpl;

  function ensureNetworkAllowed(): typeof fetch {
    if (!secretKey) {
      throw new AppError(
        503,
        "payment_provider_unavailable",
        "Paystack credentials are not configured."
      );
    }
    if (!livePaymentsEnabled && !customFetch) {
      throw new AppError(
        503,
        "payment_provider_unavailable",
        "Live payments are disabled (BILLING_LIVE_PAYMENTS_ENABLED=false)."
      );
    }
    return customFetch ?? fetch;
  }

  return {
    name: "paystack",

    isConfigured(): boolean {
      return Boolean(secretKey) && (livePaymentsEnabled || Boolean(customFetch));
    },

    async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentResult> {
      const fetchFn = ensureNetworkAllowed();
      const res = await fetchFn(`${baseUrl}/transaction/initialize`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${secretKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: input.email,
          amount: input.amountMinor,
          currency: input.currency.toUpperCase(),
          reference: input.reference,
          ...(input.callbackUrl ? { callback_url: input.callbackUrl } : {}),
          ...(input.metadata ? { metadata: input.metadata } : {}),
        }),
        signal: AbortSignal.timeout(15000),
      });

      const body = (await res.json().catch(() => ({}))) as {
        status?: boolean;
        message?: string;
        data?: {
          authorization_url?: string;
          access_code?: string;
          reference?: string;
        };
      };

      if (!res.ok || !body.status || !body.data?.authorization_url) {
        throw new AppError(
          502,
          "payment_initiation_failed",
          `Paystack payment initiation failed (HTTP ${res.status}).`
        );
      }

      return {
        provider: "paystack",
        reference: body.data.reference || input.reference,
        authorizationUrl: body.data.authorization_url,
        accessCode: body.data.access_code ?? null,
      };
    },

    async verifyPayment(reference: string): Promise<VerifyPaymentResult> {
      const fetchFn = ensureNetworkAllowed();
      const res = await fetchFn(
        `${baseUrl}/transaction/verify/${encodeURIComponent(reference)}`,
        {
          method: "GET",
          headers: {
            authorization: `Bearer ${secretKey}`,
          },
          signal: AbortSignal.timeout(15000),
        }
      );

      const body = (await res.json().catch(() => ({}))) as {
        status?: boolean;
        message?: string;
        data?: {
          id?: number | string;
          reference?: string;
          status?: string;
          amount?: number;
          currency?: string;
          paid_at?: string | null;
        };
      };

      if (!res.ok || !body.status || !body.data) {
        throw new AppError(
          502,
          "payment_verification_failed",
          `Paystack payment verification failed (HTTP ${res.status}).`
        );
      }

      const rawStatus = String(body.data.status ?? "").toLowerCase();
      let normalizedStatus: VerifyPaymentResult["status"] = "pending";
      if (rawStatus === "success") {
        normalizedStatus = "succeeded";
      } else if (rawStatus === "failed") {
        normalizedStatus = "failed";
      } else if (rawStatus === "abandoned" || rawStatus === "reversed") {
        normalizedStatus = "cancelled";
      }

      return {
        provider: "paystack",
        reference: body.data.reference || reference,
        providerTransactionId:
          body.data.id !== undefined && body.data.id !== null
            ? String(body.data.id)
            : null,
        status: normalizedStatus,
        amountMinor:
          typeof body.data.amount === "number" && Number.isFinite(body.data.amount)
            ? Math.round(body.data.amount)
            : 0,
        currency: String(body.data.currency ?? "NGN").toUpperCase(),
        paidAt: body.data.paid_at ? new Date(body.data.paid_at) : null,
        rawPayload: body.data as unknown as Record<string, unknown>,
      };
    },

    verifyAndParseWebhook(
      rawBody: string,
      headers: Record<string, string | string[] | undefined>
    ): ParsedPaymentWebhookEvent {
      if (!secretKey) {
        throw new AppError(
          400,
          "invalid_webhook_signature",
          "Paystack webhook signing secret is not configured."
        );
      }

      const signature = getHeaderCaseInsensitive(headers, "x-paystack-signature")?.trim();
      if (!signature || !/^[0-9a-f]{128}$/i.test(signature)) {
        throw new AppError(
          400,
          "invalid_webhook_signature",
          "Missing or malformed Paystack webhook signature."
        );
      }

      const expectedHex = createHmac("sha512", secretKey)
        .update(rawBody, "utf8")
        .digest("hex");

      const expectedBuf = Buffer.from(expectedHex, "hex");
      const providedBuf = Buffer.from(signature.toLowerCase(), "hex");
      if (
        expectedBuf.length !== providedBuf.length ||
        !timingSafeEqual(expectedBuf, providedBuf)
      ) {
        throw new AppError(
          400,
          "invalid_webhook_signature",
          "Invalid Paystack webhook signature."
        );
      }

      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        throw new AppError(400, "invalid_webhook_payload", "Malformed JSON webhook body.");
      }

      const eventType =
        typeof payload.event === "string" && payload.event.trim()
          ? payload.event.trim()
          : "unknown";
      const data =
        payload.data && typeof payload.data === "object"
          ? (payload.data as Record<string, unknown>)
          : {};
      const reference =
        typeof data.reference === "string" && data.reference.trim()
          ? data.reference.trim()
          : null;
      const providerTransactionId =
        data.id !== undefined && data.id !== null ? String(data.id) : null;
      const payloadHash = createHash("sha256").update(rawBody).digest("hex");
      const providerEventId =
        payload.id !== undefined && payload.id !== null
          ? String(payload.id)
          : providerTransactionId
            ? `${eventType}:${providerTransactionId}`
            : `${eventType}:${payloadHash}`;

      return {
        provider: "paystack",
        providerEventId,
        eventType,
        reference,
        providerTransactionId,
        status: typeof data.status === "string" ? data.status : null,
        payload,
      };
    },
  };
}
