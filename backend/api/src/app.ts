import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import type { PrismaClient } from "@prisma/client";
import Fastify, { type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import { getPrismaClient } from "./infrastructure/prisma.js";
import { registerAuthRoutes } from "./modules/auth/auth.routes.js";
import { registerOnboardingRoutes } from "./modules/onboarding/onboarding.routes.js";
import { registerProfileRoutes } from "./modules/profile/profile.routes.js";
import { AppError } from "./shared/errors.js";

export interface BuildAppOptions {
  prisma?: PrismaClient;
  jwtSecret?: string;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const prisma = options.prisma ?? getPrismaClient();
  const jwtSecret = options.jwtSecret ?? process.env.JWT_SECRET;
  if (!jwtSecret || jwtSecret.length < 32) {
    throw new Error("JWT_SECRET environment variable must be at least 32 characters.");
  }

  const app = Fastify({ logger: false });

  await app.register(cors, { origin: true });
  await app.register(jwt, { secret: jwtSecret });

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
        ? ((err as { statusCode: number }).statusCode)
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

  registerAuthRoutes(app, prisma);
  registerOnboardingRoutes(app, prisma);
  registerProfileRoutes(app, prisma);

  return app;
}
