import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  registerTestUser,
  resetDatabase,
  setupTestApp,
  signTestInternalRequest,
  type TestContext,
} from "./helpers/test-app.js";

describe("Milestone 2 — Internal User Twin Context Endpoint", () => {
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

  it("rejects missing, invalid, or expired internal HMAC signatures with 401", async () => {
    const user = await registerTestUser(ctx.app, "hmac@example.com", "HmacUser");
    const url = `/internal/v1/users/${user.userId}/twin-context?workspaceId=${user.workspaceId}`;

    const missing = await ctx.app.inject({ method: "GET", url });
    expect(missing.statusCode).toBe(401);

    const badSig = await ctx.app.inject({
      method: "GET",
      url,
      headers: {
        "x-internal-timestamp": String(Math.floor(Date.now() / 1000)),
        "x-internal-signature": "0".repeat(64),
      },
    });
    expect(badSig.statusCode).toBe(401);

    const expiredTs = Math.floor(Date.now() / 1000) - 120;
    const expired = await ctx.app.inject({
      method: "GET",
      url,
      headers: signTestInternalRequest("GET", url, expiredTs),
    });
    expect(expired.statusCode).toBe(401);
  });

  it("enforces workspace membership isolation (403 on mismatched userId/workspaceId)", async () => {
    const userA = await registerTestUser(ctx.app, "a-int@example.com", "Alpha");
    const userB = await registerTestUser(ctx.app, "b-int@example.com", "Beta");

    const url = `/internal/v1/users/${userA.userId}/twin-context?workspaceId=${userB.workspaceId}`;
    const res = await ctx.app.inject({
      method: "GET",
      url,
      headers: signTestInternalRequest("GET", url),
    });
    expect(res.statusCode).toBe(403);
  });

  it("returns completed 8-domain User Twin context and onboarding coverage", async () => {
    const user = await registerTestUser(ctx.app, "twin@example.com", "Tunde");

    await ctx.app.inject({
      method: "POST",
      url: "/api/v1/onboarding/answers",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        answers: [
          { questionKey: "identity_intro", text: "Senior backend architect in Lagos." },
          { questionKey: "current_time_focus", selectedOptions: ["Engineering / Building"] },
          { questionKey: "priorities_now", selectedOptions: ["Shipping a product"] },
          { questionKey: "goals_achieving", text: "Launch a commercial multi-tenant AI platform." },
          { questionKey: "challenges_facing", selectedOptions: ["Time management"] },
          { questionKey: "twin_help_areas", selectedOptions: ["Architecture & code"] },
          { questionKey: "explanation_preference", selectedOptions: ["First-principles technical depth"] },
          { questionKey: "twin_role", selectedOptions: ["Technical co-pilot"] },
          { questionKey: "communication_style", selectedOptions: ["Direct and concise"] },
          { questionKey: "consider_or_avoid", text: "Never guess test results." },
        ],
      },
    });

    const comp = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/onboarding/complete",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {},
    });
    expect(comp.statusCode).toBe(200);

    const url = `/internal/v1/users/${user.userId}/twin-context?workspaceId=${user.workspaceId}`;
    const res = await ctx.app.inject({
      method: "GET",
      url,
      headers: signTestInternalRequest("GET", url),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user.id).toBe(user.userId);
    expect(body.workspaceId).toBe(user.workspaceId);
    expect(body.onboarding.status).toBe("completed");
    expect(body.onboarding.missingRequiredKeys).toEqual([]);
    expect(body.onboarding.answeredQuestionKeys).toContain("identity_intro");
    expect(body.domains.identity[0].value).toContain("Senior backend architect in Lagos.");
    expect(body.domains.communication.length).toBeGreaterThanOrEqual(2);
    expect(body.memorySettings.automaticMemoryEnabled).toBe(true);
  });

  it("returns partial onboarding state and missingRequiredKeys for incomplete profiles", async () => {
    const user = await registerTestUser(ctx.app, "partial@example.com", "Pat");

    await ctx.app.inject({
      method: "POST",
      url: "/api/v1/onboarding/answers",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        answers: [{ questionKey: "identity_intro", text: "Indie designer." }],
      },
    });

    const url = `/internal/v1/users/${user.userId}/twin-context?workspaceId=${user.workspaceId}`;
    const res = await ctx.app.inject({
      method: "GET",
      url,
      headers: signTestInternalRequest("GET", url),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.onboarding.status).toBe("in_progress");
    expect(body.onboarding.answeredQuestionKeys).toEqual(["identity_intro"]);
    expect(body.onboarding.missingRequiredKeys.length).toBeGreaterThan(0);
    expect(body.domains.identity).toEqual([]);
  });
});
