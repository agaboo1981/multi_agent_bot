import { clerkPlugin } from "@clerk/fastify";
import cors from "@fastify/cors";
import type { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import Fastify, { type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import { getPrismaClient } from "./infrastructure/prisma.js";
import {
  createAuthGuard,
  defaultClerkAuthResolver,
  type ClerkAuthResolver,
} from "./modules/auth/auth.guard.js";
import { registerAuthRoutes } from "./modules/auth/auth.routes.js";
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
import { AppError } from "./shared/errors.js";

export interface BuildAppOptions {
  prisma?: PrismaClient;
  clerkAuthResolver?: ClerkAuthResolver;
  internalServiceSecret?: string;
  memoryQueue?: Queue<ConversationMemoryJobData>;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const prisma = options.prisma ?? getPrismaClient();
  const app = Fastify({ logger: false });

  await app.register(cors, { origin: true });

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

  app.get("/healthz", async () => {
    await prisma.$queryRaw`SELECT 1`;
    return { status: "ok" };
  });

  const authenticate = createAuthGuard(
    prisma,
    options.clerkAuthResolver ?? defaultClerkAuthResolver
  );
  const authenticateInternal = createInternalAuthGuard(
    options.internalServiceSecret ?? process.env.INTERNAL_SERVICE_SECRET
  );

  const memoryQueue =
    options.memoryQueue ??
    (process.env.REDIS_URL ? createMemoryQueue(process.env.REDIS_URL) : undefined);
  if (memoryQueue) {
    app.addHook("onClose", async () => {
      await memoryQueue.close();
    });
  }

  registerAuthRoutes(app, prisma, authenticate);
  registerOnboardingRoutes(app, prisma, authenticate);
  registerProfileRoutes(app, prisma, authenticate);
  registerMemoryRoutes(app, prisma, authenticate, memoryQueue);
  registerLearningRoutes(app, prisma, authenticate);
  registerInternalRoutes(app, prisma, authenticateInternal);

  return app;
}
