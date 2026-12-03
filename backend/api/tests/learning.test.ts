import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  registerTestUser,
  resetDatabase,
  setupTestApp,
  type TestContext,
} from "./helpers/test-app.js";

describe("Milestone 4 — Continued Learning & Configurable Check-Ins", () => {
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

  it("rejects unauthenticated requests to learning endpoints", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/v1/learning/check-ins" });
    expect(res.statusCode).toBe(401);
  });

  it("detects natural priority shifts from conversation as inferred facts, supersedes prior facts, and respects privacy controls", async () => {
    const user = await registerTestUser(ctx.app, "learn@example.com", "Lola");

    // Seed initial confirmed priority
    await ctx.app.inject({
      method: "PATCH",
      url: "/api/v1/profile",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        facts: [
          {
            domain: "goals",
            key: "immediate_priorities",
            value: "Explore market positioning",
          },
        ],
      },
    });

    // Natural learning detects priority shift -> inferred fact, never silently confirmed
    const nat = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/learning/natural",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        userMessage:
          "My top priority now is launching enterprise billing before Q2. Also I'm struggling with webhook retries.",
      },
    });
    expect(nat.statusCode).toBe(200);
    expect(nat.json().appliedCount).toBe(2);

    const history = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/profile?includeHistory=true",
      headers: { authorization: `Bearer ${user.token}` },
    });
    const goalFacts = history.json().domains.goals;
    expect(goalFacts).toHaveLength(2);
    const oldFact = goalFacts.find((f: { status: string }) => f.status === "superseded");
    const newInferred = goalFacts.find((f: { status: string }) => f.status === "inferred");
    expect(oldFact).toBeTruthy();
    expect(newInferred).toBeTruthy();
    expect(oldFact.supersededById).toBe(newInferred.id);
    expect(newInferred.source).toBe("conversation");

    // Secret credential is never learned
    const secretLearn = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/learning/natural",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        userMessage: "My top priority now is rotating sk-or-v1-secretkey1234567890.",
      },
    });
    expect(secretLearn.statusCode).toBe(200);
    expect(secretLearn.json().appliedCount).toBe(0);

    // Disable automatic memory -> natural learning skips
    await ctx.app.inject({
      method: "PATCH",
      url: "/api/v1/memories/settings",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { automaticMemoryEnabled: false },
    });
    const skipped = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/learning/natural",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        userMessage: "From now on, please keep architecture notes concise.",
      },
    });
    expect(skipped.statusCode).toBe(200);
    expect(skipped.json().appliedCount).toBe(0);
  });

  it("generates configurable contextual check-ins for inferred/stale/gap facts and enforces cooldown after response", async () => {
    const user = await registerTestUser(ctx.app, "checkin@example.com", "Sam");

    // Seed one confirmed stale fact (>30 days ago) and one inferred fact
    const staleDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    await ctx.prisma.profileFact.create({
      data: {
        userId: user.userId,
        workspaceId: user.workspaceId,
        domain: "identity",
        key: "background_summary",
        value: "Solo founder in Lagos",
        source: "onboarding",
        status: "confirmed",
        lastObservedAt: staleDate,
      },
    });

    await ctx.app.inject({
      method: "POST",
      url: "/api/v1/learning/natural",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        userMessage: "My top priority now is onboarding 10 pilot teams.",
      },
    });

    const checkIn = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/learning/check-ins",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(checkIn.statusCode).toBe(200);
    const body = checkIn.json();
    expect(body.due).toBe(true);
    expect(body.prompts.length).toBeGreaterThanOrEqual(2);
    expect(body.prompts.length).toBeLessThanOrEqual(3);

    const inferredPrompt = body.prompts.find((p: { reason: string }) => p.reason === "confirm_inferred");
    const stalePrompt = body.prompts.find((p: { reason: string }) => p.reason === "stale_fact");
    expect(inferredPrompt).toBeTruthy();
    expect(stalePrompt).toBeTruthy();

    // Confirm inferred fact and update stale fact via check-in response
    const respond = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/learning/check-ins/respond",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        responses: [
          {
            factId: inferredPrompt.factId,
            domain: inferredPrompt.domain,
            key: inferredPrompt.key,
            action: "confirm",
          },
          {
            factId: stalePrompt.factId,
            domain: stalePrompt.domain,
            key: stalePrompt.key,
            action: "update",
            value: "Co-founder leading a 5-person engineering team",
          },
        ],
      },
    });
    expect(respond.statusCode).toBe(200);
    expect(respond.json().applied).toBe(2);

    // Immediately requesting check-ins again respects cooldown (not repetitive)
    const afterCooldown = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/learning/check-ins",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(afterCooldown.statusCode).toBe(200);
    expect(afterCooldown.json().due).toBe(false);
    expect(afterCooldown.json().reason).toBe("cooldown_active");
    expect(afterCooldown.json().prompts).toEqual([]);

    // Disabling check-ins overrides everything
    await ctx.app.inject({
      method: "PATCH",
      url: "/api/v1/memories/settings",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { checkInsEnabled: false },
    });
    const disabled = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/learning/check-ins",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json().due).toBe(false);
    expect(disabled.json().reason).toBe("check_ins_disabled");
  });

  it("enforces cross-user isolation when responding to check-in facts", async () => {
    const userA = await registerTestUser(ctx.app, "la@example.com", "User A");
    const userB = await registerTestUser(ctx.app, "lb@example.com", "User B");

    await ctx.app.inject({
      method: "POST",
      url: "/api/v1/learning/natural",
      headers: { authorization: `Bearer ${userA.token}` },
      payload: { userMessage: "My top priority now is User A private milestone." },
    });

    const aFact = await ctx.prisma.profileFact.findFirstOrThrow({
      where: { userId: userA.userId },
    });

    const bRespond = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/learning/check-ins/respond",
      headers: { authorization: `Bearer ${userB.token}` },
      payload: {
        responses: [
          {
            factId: aFact.id,
            domain: aFact.domain,
            key: aFact.key,
            action: "confirm",
          },
        ],
      },
    });
    expect(bRespond.statusCode).toBe(404);
  });
});
