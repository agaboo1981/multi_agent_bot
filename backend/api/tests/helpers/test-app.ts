import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHmac } from "node:crypto";
import { buildApp, type BuildAppOptions } from "../../src/app.js";

export const TEST_INTERNAL_SECRET = "test-internal-s2s-secret-must-be-32-chars-minimum";

export interface TestContext {
  prisma: PrismaClient;
  app: FastifyInstance;
}

export interface TestClerkPayload {
  clerkUserId: string;
  email?: string | null;
  displayName?: string | null;
}

export function createTestClerkToken(payload: TestClerkPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
}

function testClerkResolver(request: FastifyRequest): TestClerkPayload | null {
  const header = request.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return null;
  }
  const raw = header.slice("Bearer ".length).trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf-8")) as Partial<TestClerkPayload>;
    if (!parsed.clerkUserId || typeof parsed.clerkUserId !== "string") {
      return null;
    }
    return {
      clerkUserId: parsed.clerkUserId,
      email: parsed.email ?? null,
      displayName: parsed.displayName ?? null,
    };
  } catch {
    return null;
  }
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
      connector_tool_executions,
      connector_tool_permissions,
      connector_tools,
      connector_oauth_states,
      connector_credentials,
      connector_connections,
      connector_definitions,
      file_processing_jobs,
      workspace_files,
      project_decisions,
      project_contexts,
      billing_webhook_events,
      payment_transactions,
      usage_records,
      usage_reservations,
      credit_ledger_entries,
      credit_accounts,
      allowance_periods,
      subscription_events,
      subscriptions,
      plan_entitlements,
      top_up_packages,
      billing_plans,
      model_pricing_rates,
      task_collaboration_records,
      task_checkpoints,
      task_output_artifacts,
      task_events,
      task_approvals,
      specialist_tasks,
      messages,
      conversations,
      projects,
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

export async function setupTestApp(
  overrides: Partial<BuildAppOptions> = {}
): Promise<TestContext> {
  const prisma = createTestPrisma();
  await prisma.$connect();
  await resetDatabase(prisma);
  const app = await buildApp({
    prisma,
    clerkAuthResolver: testClerkResolver,
    internalServiceSecret: TEST_INTERNAL_SECRET,
    ...overrides,
  });
  return { prisma, app };
}

export function signTestInternalRequest(
  method: string,
  url: string,
  timestampSeconds = Math.floor(Date.now() / 1000),
  secret = TEST_INTERNAL_SECRET
): Record<string, string> {
  const payload = `${timestampSeconds}.${method.toUpperCase()}.${url}`;
  const signature = createHmac("sha256", secret).update(payload).digest("hex");
  return {
    "x-internal-timestamp": String(timestampSeconds),
    "x-internal-signature": signature,
  };
}

export async function registerTestUser(
  app: FastifyInstance,
  email: string,
  displayName: string,
  clerkUserId = `user_clerk_${email.replace(/[^a-zA-Z0-9]/g, "_")}`
): Promise<{ token: string; userId: string; clerkUserId: string; workspaceId: string }> {
  const token = createTestClerkToken({ clerkUserId, email, displayName });
  const res = await app.inject({
    method: "GET",
    url: "/api/v1/auth/me",
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.statusCode !== 200) {
    throw new Error(`Failed provisioning test Clerk user: ${res.statusCode} ${res.body}`);
  }
  const body = res.json();
  return {
    token,
    userId: body.user.id,
    clerkUserId: body.user.clerkUserId,
    workspaceId: body.workspace.id,
  };
}
