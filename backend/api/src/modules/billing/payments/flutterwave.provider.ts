import { createHash, timingSafeEqual } from "node:crypto";
import { AppError } from "../../../shared/errors.js";
import type {
  InitiatePaymentInput,
  InitiatePaymentResult,
  ParsedPaymentWebhookEvent,
  PaymentProviderAdapter,
  VerifyPaymentResult,
} from "./payment-provider.interface.js";

export interface FlutterwaveProviderOptions {
  secretKey?: string;
  webhookHash?: string;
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

export function createFlutterwaveProvider(
  options: FlutterwaveProviderOptions = {}
): PaymentProviderAdapter {
  const secretKey = options.secretKey?.trim() || undefined;
  const webhookHash = options.webhookHash?.trim() || undefined;
  const livePaymentsEnabled = Boolean(options.livePaymentsEnabled);
  const baseUrl = (options.baseUrl ?? "https://api.flutterwave.com/v3").replace(/\/+$/, "");
  const customFetch = options.fetchImpl;

  function ensureNetworkAllowed(): typeof fetch {
    if (!secretKey) {
      throw new AppError(
        503,
        "payment_provider_unavailable",
        "Flutterwave credentials are not configured."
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
    name: "flutterwave",

    isConfigured(): boolean {
      return Boolean(secretKey) && (livePaymentsEnabled || Boolean(customFetch));
    },

    async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentResult> {
      const fetchFn = ensureNetworkAllowed();
      const majorAmount = Number((input.amountMinor / 100).toFixed(2));
      const res = await fetchFn(`${baseUrl}/payments`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${secretKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          tx_ref: input.reference,
          amount: majorAmount,
          currency: input.currency.toUpperCase(),
          redirect_url: input.callbackUrl ?? "https://localhost/billing/callback",
          customer: {
            email: input.email,
          },
          ...(input.metadata ? { meta: input.metadata } : {}),
        }),
        signal: AbortSignal.timeout(15000),
      });

      const body = (await res.json().catch(() => ({}))) as {
        status?: string;
        message?: string;
        data?: {
          link?: string;
        };
      };

      if (!res.ok || body.status !== "success" || !body.data?.link) {
        throw new AppError(
          502,
          "payment_initiation_failed",
          `Flutterwave payment initiation failed (HTTP ${res.status}).`
        );
      }

      return {
        provider: "flutterwave",
        reference: input.reference,
        authorizationUrl: body.data.link,
      };
    },

    async verifyPayment(reference: string): Promise<VerifyPaymentResult> {
      const fetchFn = ensureNetworkAllowed();
      const res = await fetchFn(
        `${baseUrl}/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
        {
          method: "GET",
          headers: {
            authorization: `Bearer ${secretKey}`,
          },
          signal: AbortSignal.timeout(15000),
        }
      );

      const body = (await res.json().catch(() => ({}))) as {
        status?: string;
        message?: string;
        data?: {
          id?: number | string;
          tx_ref?: string;
          status?: string;
          amount?: number;
          currency?: string;
          created_at?: string | null;
        };
      };

      if (!res.ok || body.status !== "success" || !body.data) {
        throw new AppError(
          502,
          "payment_verification_failed",
          `Flutterwave payment verification failed (HTTP ${res.status}).`
        );
      }

      const rawStatus = String(body.data.status ?? "").toLowerCase();
      let normalizedStatus: VerifyPaymentResult["status"] = "pending";
      if (rawStatus === "successful" || rawStatus === "completed") {
        normalizedStatus = "succeeded";
      } else if (rawStatus === "failed") {
        normalizedStatus = "failed";
      } else if (rawStatus === "cancelled") {
        normalizedStatus = "cancelled";
      }

      return {
        provider: "flutterwave",
        reference: body.data.tx_ref || reference,
        providerTransactionId:
          body.data.id !== undefined && body.data.id !== null
            ? String(body.data.id)
            : null,
        status: normalizedStatus,
        amountMinor:
          typeof body.data.amount === "number" && Number.isFinite(body.data.amount)
            ? Math.round(body.data.amount * 100)
            : 0,
        currency: String(body.data.currency ?? "NGN").toUpperCase(),
        paidAt: body.data.created_at ? new Date(body.data.created_at) : null,
        rawPayload: body.data as unknown as Record<string, unknown>,
      };
    },

    verifyAndParseWebhook(
      rawBody: string,
      headers: Record<string, string | string[] | undefined>
    ): ParsedPaymentWebhookEvent {
      if (!webhookHash) {
        throw new AppError(
          400,
          "invalid_webhook_signature",
          "Flutterwave webhook verification hash is not configured."
        );
      }

      const providedHash = getHeaderCaseInsensitive(headers, "verif-hash")?.trim();
      if (!providedHash) {
        throw new AppError(
          400,
          "invalid_webhook_signature",
          "Missing Flutterwave verif-hash header."
        );
      }

      const expectedBuf = Buffer.from(webhookHash, "utf8");
      const providedBuf = Buffer.from(providedHash, "utf8");
      if (
        expectedBuf.length !== providedBuf.length ||
        !timingSafeEqual(expectedBuf, providedBuf)
      ) {
        throw new AppError(
          400,
          "invalid_webhook_signature",
          "Invalid Flutterwave webhook signature."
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
          : "charge.completed";
      const data =
        payload.data && typeof payload.data === "object"
          ? (payload.data as Record<string, unknown>)
          : {};
      const reference =
        typeof data.tx_ref === "string" && data.tx_ref.trim()
          ? data.tx_ref.trim()
          : typeof payload.txRef === "string" && payload.txRef.trim()
            ? payload.txRef.trim()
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
        provider: "flutterwave",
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
