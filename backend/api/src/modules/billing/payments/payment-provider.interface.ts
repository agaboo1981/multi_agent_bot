export type PaymentProviderName = "paystack" | "flutterwave";

export interface InitiatePaymentInput {
  reference: string;
  amountMinor: number;
  currency: string;
  email: string;
  callbackUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface InitiatePaymentResult {
  provider: PaymentProviderName;
  reference: string;
  authorizationUrl: string;
  accessCode?: string | null;
  providerTransactionId?: string | null;
}

export interface VerifyPaymentResult {
  provider: PaymentProviderName;
  reference: string;
  providerTransactionId: string | null;
  status: "succeeded" | "failed" | "pending" | "cancelled";
  amountMinor: number;
  currency: string;
  paidAt?: Date | null;
  rawPayload?: Record<string, unknown>;
}

export interface ParsedPaymentWebhookEvent {
  provider: PaymentProviderName;
  providerEventId: string;
  eventType: string;
  reference: string | null;
  providerTransactionId: string | null;
  status?: string | null;
  payload: Record<string, unknown>;
}

export interface PaymentProviderAdapter {
  readonly name: PaymentProviderName;
  isConfigured(): boolean;
  initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentResult>;
  verifyPayment(reference: string): Promise<VerifyPaymentResult>;
  verifyAndParseWebhook(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>
  ): ParsedPaymentWebhookEvent;
}
