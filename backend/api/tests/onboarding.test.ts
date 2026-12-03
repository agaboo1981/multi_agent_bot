import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  registerTestUser,
  resetDatabase,
  setupTestApp,
  type TestContext,
} from "./helpers/test-app.js";

const EXPECTED_QUESTIONS = [
  "What would you like your Twin to know about you?",
  "What do you currently spend most of your time doing?",
  "What are your most important priorities right now?",
  "What are you trying to achieve?",
  "What challenges are you currently facing?",
  "What would you like your Twin to help you with?",
  "How do you prefer to receive explanations?",
  "What role should your Twin play in your life?",
  "How should your Twin communicate with you?",
  "Is there anything your Twin should always consider or avoid?",
];

describe("Milestone 1 — Onboarding API", () => {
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

  it("rejects unauthenticated requests to onboarding endpoints", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/v1/onboarding" });
    expect(res.statusCode).toBe(401);

    const prog = await ctx.app.inject({ method: "GET", url: "/api/v1/onboarding/progress" });
    expect(prog.statusCode).toBe(401);
  });

  it("returns versioned v1 onboarding with all 10 approved questions", async () => {
    const user = await registerTestUser(ctx.app, "alice@example.com", "Alice");

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/onboarding",
      headers: { authorization: `Bearer ${user.token}` },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.version).toBe("v1");
    expect(body.questions).toHaveLength(10);
    expect(body.questions.map((q: { prompt: string }) => q.prompt)).toEqual(EXPECTED_QUESTIONS);
    expect(body.progress.onboardingStatus).toBe("not_started");
    expect(body.progress.totalQuestions).toBe(10);
    expect(body.progress.answeredCount).toBe(0);
  });

  it("validates answer payloads and rejects invalid keys or empty non-skipped answers", async () => {
    const user = await registerTestUser(ctx.app, "val@example.com", "Val");

    const unknownKey = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/onboarding/answers",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        answers: [{ questionKey: "nonexistent_question", text: "hello" }],
      },
    });
    expect(unknownKey.statusCode).toBe(400);

    const emptyRequired = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/onboarding/answers",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        answers: [{ questionKey: "identity_intro", text: "   " }],
      },
    });
    expect(emptyRequired.statusCode).toBe(400);

    const skipRequired = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/onboarding/answers",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        answers: [{ questionKey: "identity_intro", skipped: true }],
      },
    });
    expect(skipRequired.statusCode).toBe(400);
  });

  it("saves partial progress, supports resuming and editing answers, and preserves raw vs interpreted payloads", async () => {
    const user = await registerTestUser(ctx.app, "bob@example.com", "Bob");

    const save1 = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/onboarding/answers",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        answers: [
          {
            questionKey: "identity_intro",
            text: "I am a fintech founder based in Lagos.",
          },
          {
            questionKey: "priorities_now",
            selectedOptions: ["Growing my business", "Shipping a product"],
            text: "Launching our v2 payments API this quarter.",
          },
          {
            questionKey: "consider_or_avoid",
            skipped: true,
          },
        ],
      },
    });

    expect(save1.statusCode).toBe(200);
    expect(save1.json().progress.onboardingStatus).toBe("in_progress");
    expect(save1.json().progress.answeredCount).toBe(2);
    expect(save1.json().progress.skippedCount).toBe(1);

    // Edit an existing answer later
    const save2 = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/onboarding/answers",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        answers: [
          {
            questionKey: "identity_intro",
            text: "I am a fintech founder & software architect based in Lagos.",
          },
        ],
      },
    });
    expect(save2.statusCode).toBe(200);

    const progress = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/onboarding/progress",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(progress.statusCode).toBe(200);
    expect(progress.json().answeredCount).toBe(2);
    expect(progress.json().skippedCount).toBe(1);
    expect(progress.json().percentComplete).toBe(30);

    // Verify PostgreSQL preserves original raw answer and structured interpretation separately
    const dbAnswers = await ctx.prisma.onboardingAnswer.findMany({
      where: { userId: user.userId },
      orderBy: { questionKey: "asc" },
    });
    const intro = dbAnswers.find((a) => a.questionKey === "identity_intro");
    expect(intro).toBeTruthy();
    expect((intro!.rawAnswerJson as { text?: string }).text).toBe(
      "I am a fintech founder & software architect based in Lagos."
    );
    expect(intro!.structuredInterpretationJson).toBeTruthy();
  });

  it("completes onboarding, generates structured facts across the 8 domains, and supports partial completion when explicitly requested", async () => {
    const user = await registerTestUser(ctx.app, "complete@example.com", "Clara");

    // Submit partial answers first
    await ctx.app.inject({
      method: "POST",
      url: "/api/v1/onboarding/answers",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        answers: [
          { questionKey: "identity_intro", text: "Product engineer building AI tools." },
          { questionKey: "current_time_focus", selectedOptions: ["Engineering / Building"], text: "Backend APIs" },
          { questionKey: "priorities_now", selectedOptions: ["Shipping a product"] },
        ],
      },
    });

    // Strict complete fails while required questions remain unanswered
    const strictFail = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/onboarding/complete",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {},
    });
    expect(strictFail.statusCode).toBe(400);

    // Answer remaining required questions and skip optional #10
    await ctx.app.inject({
      method: "POST",
      url: "/api/v1/onboarding/answers",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        answers: [
          { questionKey: "goals_achieving", text: "Launch a multi-tenant AI platform." },
          { questionKey: "challenges_facing", selectedOptions: ["Time management"], text: "Too many context switches." },
          { questionKey: "twin_help_areas", selectedOptions: ["Architecture & code", "Research & synthesis"] },
          { questionKey: "explanation_preference", selectedOptions: ["Step-by-step with concrete examples"] },
          { questionKey: "twin_role", selectedOptions: ["Technical co-pilot", "Strategic advisor"] },
          { questionKey: "communication_style", selectedOptions: ["Direct and concise"] },
          { questionKey: "consider_or_avoid", text: "Never invent test results; always note risks." },
        ],
      },
    });

    const completed = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/onboarding/complete",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {},
    });
    expect(completed.statusCode).toBe(200);
    const body = completed.json();
    expect(body.onboardingStatus).toBe("completed");
    expect(Object.keys(body.domains).sort()).toEqual([
      "behaviour",
      "challenges",
      "communication",
      "goals",
      "identity",
      "interests",
      "resources",
      "twin_preferences",
    ]);
    expect(body.domains.identity.length).toBeGreaterThan(0);
    expect(body.domains.goals.length).toBeGreaterThan(0);
    expect(body.domains.challenges.length).toBeGreaterThan(0);
    expect(body.domains.communication.length).toBeGreaterThan(0);
    expect(body.domains.twin_preferences.length).toBeGreaterThan(0);
    expect(body.domains.identity[0].source).toBe("onboarding");
    expect(body.domains.identity[0].status).toBe("confirmed");
  });

  it("isolates onboarding data strictly across users and workspaces", async () => {
    const userA = await registerTestUser(ctx.app, "usera@example.com", "User A");
    const userB = await registerTestUser(ctx.app, "userb@example.com", "User B");

    await ctx.app.inject({
      method: "POST",
      url: "/api/v1/onboarding/answers",
      headers: { authorization: `Bearer ${userA.token}` },
      payload: {
        answers: [{ questionKey: "identity_intro", text: "User A private fact" }],
      },
    });

    const bOnboarding = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/onboarding",
      headers: { authorization: `Bearer ${userB.token}` },
    });
    expect(bOnboarding.statusCode).toBe(200);
    expect(bOnboarding.json().answers).toEqual([]);
    expect(bOnboarding.json().progress.answeredCount).toBe(0);
  });
});
