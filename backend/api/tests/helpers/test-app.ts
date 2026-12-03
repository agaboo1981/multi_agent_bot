import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";

export interface TestContext {
  prisma: PrismaClient;
  app: FastifyInstance;
}

export function createTestPrisma(): PrismaClient {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error("TEST_DATABASE_URL must be configured in backend/api/.env");
  }
  return new PrismaClient({
    datasources: { db: { url } },
  });
}

export async function resetDatabase(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      memory_events,
      memory_items,
      profile_facts,
      onboarding_answers,
      user_memory_settings,
      user_profiles,
      workspace_memberships,
      workspaces,
      users,
      onboarding_versions
    RESTART IDENTITY CASCADE;
  `);
}

export async function setupTestApp(): Promise<TestContext> {
  const prisma = createTestPrisma();
  await prisma.$connect();
  await resetDatabase(prisma);
  const app = await buildApp({
    prisma,
    jwtSecret: process.env.JWT_SECRET || "test-jwt-secret-must-be-at-least-32-chars",
  });
  return { prisma, app };
}

export async function registerTestUser(
  app: FastifyInstance,
  email: string,
  displayName: string,
  password = "StrongPassword123!"
): Promise<{ token: string; userId: string; workspaceId: string }> {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/auth/register",
    payload: { email, displayName, password },
  });
  if (res.statusCode !== 201) {
    throw new Error(`Failed registering test user: ${res.statusCode} ${res.body}`);
  }
  const body = res.json();
  return {
    token: body.token,
    userId: body.user.id,
    workspaceId: body.workspace.id,
  };
}
