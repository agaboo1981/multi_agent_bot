import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createTestClerkToken,
  registerTestUser,
  resetDatabase,
  setupTestApp,
  type TestContext,
} from "./helpers/test-app.js";

describe("Milestone 1 — Clerk Auth & Local User/Workspace Provisioning", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await setupTestApp();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
  });

  afterAll(async () => {
    await ctx.app.close();
    await ctx.prisma.$disconnect();
  });

  it("rejects unauthenticated requests to /api/v1/auth/me", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/v1/auth/me" });
    expect(res.statusCode).toBe(401);
  });

  it("JIT-provisions a PostgreSQL user with clerk_user_id and personal workspace, and reuses them on subsequent calls", async () => {
    const token = createTestClerkToken({
      clerkUserId: "user_2clerkXYZ123",
      email: "clerkuser@example.com",
      displayName: "Ada",
    });

    const first = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });

    expect(first.statusCode).toBe(200);
    const firstBody = first.json();
    expect(firstBody.user.clerkUserId).toBe("user_2clerkXYZ123");
    expect(firstBody.user.email).toBe("clerkuser@example.com");
    expect(firstBody.user.displayName).toBe("Ada");
    expect(firstBody.workspace.id).toBeTruthy();
    expect(firstBody.role).toBe("owner");

    const dbUser = await ctx.prisma.user.findUnique({
      where: { clerkUserId: "user_2clerkXYZ123" },
    });
    expect(dbUser).toBeTruthy();
    expect(dbUser!.id).toBe(firstBody.user.id);

    const second = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().user.id).toBe(firstBody.user.id);
    expect(second.json().workspace.id).toBe(firstBody.workspace.id);
  });

  it("rejects access when x-workspace-id targets another user's workspace", async () => {
    const userA = await registerTestUser(ctx.app, "ownera@example.com", "Owner A");
    const userB = await registerTestUser(ctx.app, "ownerb@example.com", "Owner B");

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: {
        authorization: `Bearer ${userB.token}`,
        "x-workspace-id": userA.workspaceId,
      },
    });
    expect(res.statusCode).toBe(403);
  });

  it("does not expose custom register or login endpoints (single Clerk auth system)", async () => {
    const reg = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: { email: "x@example.com", password: "Password123!", displayName: "X" },
    });
    expect(reg.statusCode).toBe(404);

    const login = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "x@example.com", password: "Password123!" },
    });
    expect(login.statusCode).toBe(404);
  });
});
