import { z } from "zod";

export const PAYMENT_PROVIDERS = ["paystack", "flutterwave"] as const;
export const paymentProviderSchema = z.enum(PAYMENT_PROVIDERS);

export const USAGE_RESOURCE_TYPES = [
  "ai_tokens",
  "ai_request",
  "specialist_execution",
  "task_duration",
  "tool_call",
  "file_storage",
] as const;

export const CREDIT_ENTRY_TYPES = [
  "top_up",
  "bonus_grant",
  "usage_debit",
  "adjustment",
  "refund",
  "reversal",
  "expiration",
] as const;

export const CREDIT_ENTRY_STATUSES = ["pending", "posted", "voided"] as const;

export const PAYMENT_PURPOSES = ["subscription", "top_up"] as const;
export const PAYMENT_STATUSES = [
  "initiated",
  "pending",
  "succeeded",
  "failed",
  "cancelled",
  "refunded",
] as const;

export const checkoutInitiateSchema = z.object({
  planCode: z.string().trim().min(1).max(64),
  provider: paymentProviderSchema.optional(),
  callbackUrl: z.string().trim().url().max(500).optional(),
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
});

export type CheckoutInitiateInput = z.infer<typeof checkoutInitiateSchema>;

export const cancelSubscriptionSchema = z.object({
  immediate: z.boolean().default(false),
  reason: z.string().trim().max(500).optional(),
});

export type CancelSubscriptionInput = z.infer<typeof cancelSubscriptionSchema>;

export const changePlanSchema = z.object({
  planCode: z.string().trim().min(1).max(64),
  provider: paymentProviderSchema.optional(),
  callbackUrl: z.string().trim().url().max(500).optional(),
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
});

export type ChangePlanInput = z.infer<typeof changePlanSchema>;

export const topUpInitiateSchema = z.object({
  packageCode: z.string().trim().min(1).max(64),
  provider: paymentProviderSchema.optional(),
  callbackUrl: z.string().trim().url().max(500).optional(),
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
});

export type TopUpInitiateInput = z.infer<typeof topUpInitiateSchema>;

export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
  cursor: z.string().uuid().optional(),
});

export const usageSummaryQuerySchema = z.object({
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});

export const usageHistoryQuerySchema = paginationQuerySchema.extend({
  resourceType: z.enum(USAGE_RESOURCE_TYPES).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});

export type UsageHistoryQueryInput = z.infer<typeof usageHistoryQuerySchema>;

export const creditLedgerQuerySchema = paginationQuerySchema.extend({
  entryType: z.enum(CREDIT_ENTRY_TYPES).optional(),
  status: z.enum(CREDIT_ENTRY_STATUSES).optional(),
});

export type CreditLedgerQueryInput = z.infer<typeof creditLedgerQuerySchema>;

export const transactionsQuerySchema = paginationQuerySchema.extend({
  purpose: z.enum(PAYMENT_PURPOSES).optional(),
  status: z.enum(PAYMENT_STATUSES).optional(),
});

export type TransactionsQueryInput = z.infer<typeof transactionsQuerySchema>;

export const transactionIdParamSchema = z.object({
  transactionId: z.string().uuid(),
});

export const webhookProviderParamSchema = z.object({
  provider: z.string().trim().min(1).max(40),
});
