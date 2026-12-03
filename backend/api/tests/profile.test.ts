import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  registerTestUser,
  resetDatabase,
  setupTestApp,
  type TestContext,
} from "./helpers/test-app.js";

describe("Milestone 1 — Profile API", () => {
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

  it("rejects unauthenticated profile access", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/v1/profile" });
    expect(res.statusCode).toBe(401);
  });

  it("returns structured 8-domain profile and supersedes prior facts with full history on PATCH", async () => {
    const user = await registerTestUser(ctx.app, "prof@example.com", "Daniel");

    const createFact = await ctx.app.inject({
      method: "PATCH",
      url: "/api/v1/profile",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        displayName: "Daniel O.",
        facts: [
          {
            domain: "goals",
            key: "primary_goal",
            value: "Ship MVP in 4 weeks",
            sensitivity: "low",
          },
          {
            domain: "communication",
            key: "style",
            value: "Concise bullet points",
          },
        ],
      },
    });

    expect(createFact.statusCode).toBe(200);
    expect(createFact.json().displayName).toBe("Daniel O.");
    expect(createFact.json().domains.goals).toHaveLength(1);
    expect(createFact.json().domains.goals[0].value).toBe("Ship MVP in 4 weeks");
    expect(createFact.json().domains.goals[0].source).toBe("explicit_user_update");
    expect(createFact.json().domains.goals[0].status).toBe("confirmed");

    // Update the same (domain, key) and verify history preservation
    const updateFact = await ctx.app.inject({
      method: "PATCH",
      url: "/api/v1/profile",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        facts: [
          {
            domain: "goals",
            key: "primary_goal",
            value: "Ship MVP and onboard 10 pilot customers",
          },
        ],
      },
    });

    expect(updateFact.statusCode).toBe(200);
    expect(updateFact.json().domains.goals).toHaveLength(1);
    expect(updateFact.json().domains.goals[0].value).toBe(
      "Ship MVP and onboard 10 pilot customers"
    );

    const historyRes = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/profile?includeHistory=true",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(historyRes.statusCode).toBe(200);
    const goalFacts = historyRes.json().domains.goals;
    expect(goalFacts).toHaveLength(2);
    const superseded = goalFacts.find((f: { status: string }) => f.status === "superseded");
    const current = goalFacts.find((f: { status: string }) => f.status === "confirmed");
    expect(superseded).toBeTruthy();
    expect(current).toBeTruthy();
    expect(superseded.supersededById).toBe(current.id);

    const events = await ctx.prisma.memoryEvent.findMany({
      where: { userId: user.userId },
    });
    expect(events.length).toBeGreaterThanOrEqual(2);
  });

  it("blocks storing raw secrets or credentials in profile facts", async () => {
    const user = await registerTestUser(ctx.app, "sec@example.com", "SecUser");

    const bad = await ctx.app.inject({
      method: "PATCH",
      url: "/api/v1/profile",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        facts: [
          {
            domain: "resources",
            key: "openai_key",
            value: "sk-or-v1-1234567890abcdef1234567890",
          },
        ],
      },
    });
    expect(bad.statusCode).toBe(400);

    const badPass = await ctx.app.inject({
      method: "PATCH",
      url: "/api/v1/profile",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        facts: [
          {
            domain: "identity",
            key: "note",
            value: "my password=SuperSecretPassword123",
          },
        ],
      },
    });
    expect(badPass.statusCode).toBe(400);
  });

  it("enforces cross-user and cross-workspace isolation on profile reads and writes", async () => {
    const userA = await registerTestUser(ctx.app, "a@example.com", "Alpha");
    const userB = await registerTestUser(ctx.app, "b@example.com", "Beta");

    await ctx.app.inject({
      method: "PATCH",
      url: "/api/v1/profile",
      headers: { authorization: `Bearer ${userA.token}` },
      payload: {
        facts: [{ domain: "identity", key: "bio", value: "Alpha secret bio" }],
      },
    });

    // Even if User B tries passing User A's userId or workspaceId in query/headers, JWT + membership isolates them
    const bGet = await ctx.app.inject({
      method: "GET",
      url: `/api/v1/profile?userId=${userA.userId}&workspaceId=${userA.workspaceId}`,
      headers: { authorization: `Bearer ${userB.token}` },
    });
    expect(bGet.statusCode).toBe(200);
    expect(bGet.json().user.id).toBe(userB.userId);
    expect(bGet.json().domains.identity).toEqual([]);
  });
});
