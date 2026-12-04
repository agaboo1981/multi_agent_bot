import { clerkPlugin } from "@clerk/fastify";
import cors from "@fastify/cors";
import type { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import Fastify, { type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import { loadEnv, parseCorsOrigins } from "./config/env.js";
import { getPrismaClient } from "./infrastructure/prisma.js";
import {
  createAuthGuard,
  defaultClerkAuthResolver,
  defaultClerkUserLookup,
  type ClerkAuthResolver,
  type ClerkUserLookup,
} from "./modules/auth/auth.guard.js";
import { registerAuthRoutes } from "./modules/auth/auth.routes.js";
import {
  createBillingQueue,
  type BillingMaintenanceJobData,
} from "./modules/billing/billing.queue.js";
import { registerBillingRoutes } from "./modules/billing/billing.routes.js";
import type { PaymentProviderName } from "./modules/billing/payments/payment-provider.interface.js";
import type { PaymentProviderRegistry } from "./modules/billing/payments/payments.service.js";
import { registerConnectorRoutes } from "./modules/connectors/connectors.routes.js";
import type { ConnectorRuntimeOptions } from "./modules/connectors/connectors.service.js";
import { registerConversationRoutes } from "./modules/conversations/conversations.routes.js";
import { registerFileRoutes } from "./modules/files/files.routes.js";
import type { FileProcessingJobData } from "./modules/files/file-processing.queue.js";
import { registerProjectRoutes } from "./modules/projects/projects.routes.js";
import { registerWorkspaceRoutes } from "./modules/workspaces/workspaces.routes.js";
import {
  createLocalDevStorage,
  registerLocalStorageRoutes,
  type LocalDevStorage,
} from "./modules/storage/local-dev.storage.js";
import { createObjectStorage } from "./modules/storage/storage.factory.js";
import type { ObjectStorage } from "./modules/storage/storage.interface.js";
import { createInternalAuthGuard } from "./modules/internal/internal-auth.guard.js";
import { registerInternalRoutes } from "./modules/internal/internal.routes.js";
import { registerLearningRoutes } from "./modules/learning/learning.routes.js";
import {
  createMemoryQueue,
  type ConversationMemoryJobData,
} from "./modules/memory/memory.queue.js";
import { registerMemoryRoutes } from "./modules/memory/memory.routes.js";
import { registerOnboardingRoutes } from "./modules/onboarding/onboarding.routes.js";
import { registerProfileRoutes } from "./modules/profile/profile.routes.js";
import {
  createSpecialistTaskQueue,
  type SpecialistTaskJobData,
} from "./modules/tasks/task.queue.js";
import { registerTaskRoutes } from "./modules/tasks/tasks.routes.js";
import {
  createTwinReplyQueue,
  type TwinReplyJobData,
} from "./modules/twin/twin.queue.js";
import {
  registerClerkWebhookRoutes,
  type WebhookVerifier,
} from "./modules/webhooks/clerk.webhook.js";
import { AppError } from "./shared/errors.js";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

export interface BuildAppOptions {
  prisma?: PrismaClient;
  clerkAuthResolver?: ClerkAuthResolver;
  clerkUserLookup?: ClerkUserLookup;
  internalServiceSecret?: string;
  memoryQueue?: Queue<ConversationMemoryJobData>;
  twinReplyQueue?: Queue<TwinReplyJobData>;
  specialistTaskQueue?: Queue<SpecialistTaskJobData>;
  billingQueue?: Queue<BillingMaintenanceJobData>;
  paymentProviders?: PaymentProviderRegistry;
  defaultPaymentProvider?: PaymentProviderName;
  fileProcessingQueue?: Queue<FileProcessingJobData>;
  storage?: ObjectStorage;
  fileMaxUploadBytes?: number;
  fileSignedUrlTtlSeconds?: number;
  connectorRuntime?: ConnectorRuntimeOptions;
  corsOrigins?: string[];
  clerkWebhookSigningSecret?: string;
  clerkWebhookVerifier?: WebhookVerifier;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const prisma = options.prisma ?? getPrismaClient();
  const app = Fastify({ logger: false });

  const allowedOrigins = options.corsOrigins ?? parseCorsOrigins(process.env.CORS_ORIGINS);
  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) {
        cb(null, false);
        return;
      }
      if (allowedOrigins.includes(origin)) {
        cb(null, origin);
        return;
      }
      cb(null, false);
    },
    credentials: false,
    allowedHeaders: ["authorization", "content-type", "x-workspace-id"],
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
  });

  if (!options.clerkAuthResolver) {
    const publishableKey = process.env.CLERK_PUBLISHABLE_KEY;
    const secretKey = process.env.CLERK_SECRET_KEY;
    if (!publishableKey || !secretKey) {
      throw new Error(
        "CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY environment variables are required."
      );
    }
    await app.register(clerkPlugin, {
      publishableKey,
      secretKey,
    });
  }

  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({
        error: err.code,
        message: err.message,
      });
    }
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: "validation_error",
        message: "Invalid request payload.",
        issues: err.issues,
      });
    }
    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 500;
    return reply.code(statusCode).send({
      error: statusCode >= 500 ? "internal_error" : "bad_request",
      message: statusCode >= 500 ? "Internal server error." : (err as Error).message,
    });
  });

  const memoryQueue =
    options.memoryQueue ??
    (process.env.REDIS_URL ? createMemoryQueue(process.env.REDIS_URL) : undefined);
  if (memoryQueue) {
    app.addHook("onClose", async () => {
      await memoryQueue.close();
    });
  }

  const twinReplyQueue =
    options.twinReplyQueue ??
    (process.env.REDIS_URL ? createTwinReplyQueue(process.env.REDIS_URL) : undefined);
  if (twinReplyQueue) {
    app.addHook("onClose", async () => {
      await twinReplyQueue.close();
    });
  }

  const specialistTaskQueue =
    options.specialistTaskQueue ??
    (process.env.REDIS_URL
      ? createSpecialistTaskQueue(process.env.REDIS_URL)
      : undefined);
  if (specialistTaskQueue) {
    app.addHook("onClose", async () => {
      await specialistTaskQueue.close();
    });
  }

  const billingQueue =
    options.billingQueue ??
    (process.env.REDIS_URL ? createBillingQueue(process.env.REDIS_URL) : undefined);
  if (options.fileProcessingQueue) {
    const fq = options.fileProcessingQueue;
    app.addHook("onClose", async () => {
      await fq.close();
    });
  }
  if (billingQueue) {
    app.addHook("onClose", async () => {
      await billingQueue.close();
    });
  }

  app.get("/healthz", async () => {
    await prisma.$queryRaw`SELECT 1`;
    let redis: "ok" | "down" = "down";
    const probeQueue = (twinReplyQueue ??
      specialistTaskQueue ??
      memoryQueue ??
      billingQueue) as
      | { client?: Promise<unknown>; backend?: { client?: Promise<unknown> } }
      | undefined;
    const clientPromise = probeQueue?.backend?.client ?? probeQueue?.client;
    if (clientPromise) {
      try {
        const client = (await clientPromise) as { ping?: () => Promise<string> };
        if (client && typeof client.ping === "function") {
          const pong = await client.ping();
          if (pong === "PONG") redis = "ok";
        }
      } catch {
        redis = "down";
      }
    }
    return { status: "ok", db: "ok", redis };
  });

  const userLookup =
    options.clerkUserLookup ??
    (options.clerkAuthResolver ? undefined : defaultClerkUserLookup);

  const authenticate = createAuthGuard(
    prisma,
    options.clerkAuthResolver ?? defaultClerkAuthResolver,
    userLookup
  );
  const authenticateInternal = createInternalAuthGuard(
    options.internalServiceSecret ?? process.env.INTERNAL_SERVICE_SECRET
  );

  registerClerkWebhookRoutes(app, prisma, {
    signingSecret: options.clerkWebhookSigningSecret,
    verifier: options.clerkWebhookVerifier,
  });
  registerAuthRoutes(app, prisma, authenticate);
  registerOnboardingRoutes(app, prisma, authenticate);
  registerProfileRoutes(app, prisma, authenticate);
  registerMemoryRoutes(app, prisma, authenticate, memoryQueue);
  registerLearningRoutes(app, prisma, authenticate);
  registerConversationRoutes(app, prisma, authenticate, twinReplyQueue);
  registerTaskRoutes(app, prisma, authenticate, specialistTaskQueue);
  registerBillingRoutes(app, prisma, authenticate, {
    paymentProviders: options.paymentProviders,
    defaultPaymentProvider: options.defaultPaymentProvider,
  });
  registerWorkspaceRoutes(app, prisma, authenticate);
  registerProjectRoutes(app, prisma, authenticate);

  let envFileConfig = { maxUploadBytes: 10485760, signedUrlTtlSeconds: 300 };
  let storage = options.storage;
  if (!storage) {
    try {
      const env = loadEnv();
      envFileConfig = {
        maxUploadBytes: env.FILE_MAX_UPLOAD_BYTES,
        signedUrlTtlSeconds: env.FILE_SIGNED_URL_TTL_SECONDS,
      };
      storage = createObjectStorage(env);
    } catch {
      storage = createLocalDevStorage({
        rootDir: path.join(tmpdir(), "user-twin-local-storage"),
        signingSecret: randomBytes(32).toString("hex"),
      });
    }
  }
  const fileConfig = {
    maxUploadBytes: options.fileMaxUploadBytes ?? envFileConfig.maxUploadBytes,
    signedUrlTtlSeconds: options.fileSignedUrlTtlSeconds ?? envFileConfig.signedUrlTtlSeconds,
  };
  if (storage.provider === "local_dev") {
    registerLocalStorageRoutes(app, storage as LocalDevStorage, fileConfig.maxUploadBytes);
  }
  registerFileRoutes(
    app,
    prisma,
    authenticate,
    storage,
    fileConfig,
    options.fileProcessingQueue
  );
  const connectorRuntime: ConnectorRuntimeOptions = options.connectorRuntime ?? {};
  registerConnectorRoutes(app, prisma, authenticate, connectorRuntime);
  registerInternalRoutes(app, prisma, authenticateInternal, connectorRuntime);

  return app;
}
