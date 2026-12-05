import "dotenv/config";
import { buildApp } from "./app.js";
import { loadEnv } from "./config/env.js";
import { getPrismaClient } from "./infrastructure/prisma.js";
import {
  createBillingQueue,
  createBillingWorker,
} from "./modules/billing/billing.queue.js";
import { createFlutterwaveProvider } from "./modules/billing/payments/flutterwave.provider.js";
import { createPaystackProvider } from "./modules/billing/payments/paystack.provider.js";
import {
  createFileProcessingQueue,
  createFileProcessingWorker,
} from "./modules/files/file-processing.queue.js";
import { createObjectStorage } from "./modules/storage/storage.factory.js";
import {
  createMemoryQueue,
  createMemoryWorker,
  defaultMemoryExtractor,
} from "./modules/memory/memory.queue.js";
import {
  createSpecialistTaskQueue,
  createSpecialistTaskWorker,
} from "./modules/tasks/task.queue.js";
import { createAiEngineClient } from "./modules/twin/ai-engine.client.js";
import {
  createTwinReplyQueue,
  createTwinReplyWorker,
} from "./modules/twin/twin.queue.js";

async function start(): Promise<void> {
  const env = loadEnv();
  const prisma = getPrismaClient();

  const memoryQueue = createMemoryQueue(env.REDIS_URL);
  const twinReplyQueue = createTwinReplyQueue(env.REDIS_URL);
  const specialistTaskQueue = createSpecialistTaskQueue(env.REDIS_URL);
  const billingQueue = createBillingQueue(env.REDIS_URL);
  const fileProcessingQueue = createFileProcessingQueue(env.REDIS_URL);
  const storage = createObjectStorage(env);

  const paymentProviders = {
    paystack: createPaystackProvider({
      secretKey: env.PAYSTACK_SECRET_KEY,
      livePaymentsEnabled: env.BILLING_LIVE_PAYMENTS_ENABLED,
    }),
    flutterwave: createFlutterwaveProvider({
      secretKey: env.FLUTTERWAVE_SECRET_KEY,
      webhookHash: env.FLUTTERWAVE_WEBHOOK_HASH,
      livePaymentsEnabled: env.BILLING_LIVE_PAYMENTS_ENABLED,
    }),
  };

  const app = await buildApp({
    prisma,
    memoryQueue,
    twinReplyQueue,
    specialistTaskQueue,
    billingQueue,
    fileProcessingQueue,
    storage,
    fileMaxUploadBytes: env.FILE_MAX_UPLOAD_BYTES,
    fileSignedUrlTtlSeconds: env.FILE_SIGNED_URL_TTL_SECONDS,
    connectorRuntime: {
      encryptionKey: env.CONNECTOR_ENCRYPTION_KEY,
      defaultRedirectBaseUrl: env.CONNECTOR_OAUTH_REDIRECT_BASE_URL,
      networkPolicy: {
        allowPrivateUrls: env.MCP_ALLOW_PRIVATE_URLS,
        allowHttpUrls: env.MCP_ALLOW_PRIVATE_URLS,
        timeoutMs: env.MCP_REQUEST_TIMEOUT_MS,
        maxResponseBytes: env.MCP_MAX_RESPONSE_BYTES,
      },
    },
    paymentProviders,
    defaultPaymentProvider: env.DEFAULT_PAYMENT_PROVIDER,
    corsOrigins: env.CORS_ORIGINS,
    internalServiceSecret: env.INTERNAL_SERVICE_SECRET,
    clerkWebhookSigningSecret: env.CLERK_WEBHOOK_SIGNING_SECRET,
  });

  const memoryWorker = createMemoryWorker(prisma, defaultMemoryExtractor, env.REDIS_URL);
  const aiClient = createAiEngineClient({
    AI_ENGINE_URL: env.AI_ENGINE_URL,
    INTERNAL_SERVICE_SECRET: env.INTERNAL_SERVICE_SECRET,
    AI_ENGINE_TIMEOUT_MS: env.AI_ENGINE_TIMEOUT_MS,
  });
  const twinReplyWorker = createTwinReplyWorker(
    prisma,
    aiClient,
    memoryQueue,
    env.REDIS_URL
  );
  const specialistTaskWorker = createSpecialistTaskWorker(
    prisma,
    aiClient,
    env.REDIS_URL,
    undefined,
    specialistTaskQueue
  );
  const billingWorker = createBillingWorker(prisma, env.REDIS_URL);
  const fileProcessingWorker = createFileProcessingWorker(prisma, storage, env.REDIS_URL);

  await billingQueue.upsertJobScheduler(
    "billing-maintenance-sweep",
    { every: 5 * 60 * 1000 },
    {
      name: "full-maintenance-sweep",
      data: { kind: "full_maintenance_sweep" },
    }
  );

  const shutdown = async () => {
    await fileProcessingWorker.close();
    await billingWorker.close();
    await specialistTaskWorker.close();
    await twinReplyWorker.close();
    await memoryWorker.close();
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await app.listen({ port: env.PORT, host: env.HOST });
  console.log(`User Twin API listening on http://${env.HOST}:${env.PORT}`);
}

start().catch((err) => {
  console.error("Failed starting User Twin API:", err);
  process.exit(1);
});
