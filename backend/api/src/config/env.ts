import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().trim().min(1, "DATABASE_URL is required"),
  REDIS_URL: z.string().trim().min(1, "REDIS_URL is required"),
  CLERK_PUBLISHABLE_KEY: z.string().trim().min(1, "CLERK_PUBLISHABLE_KEY is required"),
  CLERK_SECRET_KEY: z.string().trim().min(1, "CLERK_SECRET_KEY is required"),
  CLERK_WEBHOOK_SIGNING_SECRET: z.string().trim().optional(),
  INTERNAL_SERVICE_SECRET: z
    .string()
    .trim()
    .min(32, "INTERNAL_SERVICE_SECRET must be at least 32 characters"),
  AI_ENGINE_URL: z.string().trim().url("AI_ENGINE_URL must be a valid URL").default("http://127.0.0.1:8100"),
  AI_ENGINE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(90000),
  CORS_ORIGINS: z
    .string()
    .default("http://localhost:3000")
    .transform((raw) =>
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    )
    .refine((arr) => arr.length > 0, "CORS_ORIGINS must include at least one origin"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().trim().min(1).default("0.0.0.0"),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  BILLING_LIVE_PAYMENTS_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  DEFAULT_PAYMENT_PROVIDER: z.enum(["paystack", "flutterwave"]).default("paystack"),
  PAYSTACK_SECRET_KEY: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  FLUTTERWAVE_SECRET_KEY: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  FLUTTERWAVE_WEBHOOK_HASH: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
});

export type AppEnv = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  return envSchema.parse(source);
}

export function parseCorsOrigins(raw: string | undefined): string[] {
  const origins = (raw ?? "http://localhost:3000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return origins.length > 0 ? origins : ["http://localhost:3000"];
}
