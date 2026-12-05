import type { PrismaClient } from "@prisma/client";
import type { Queue, Worker } from "bullmq";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import {
  createSpecialistTaskQueue,
  createSpecialistTaskWorker,
  processSpecialistTask,
  type SpecialistTaskJobData,
} from "../src/modules/tasks/task.queue.js";
import {
  AiEngineError,
  createAiEngineClient,
  type SpecialistAiEngineClient,
  type SpecialistTaskExecuteRequest,
  type SpecialistTaskExecuteResponse,
} from "../src/modules/twin/ai-engine.client.js";
import {
  createTestPrisma,
  registerTestUser,
  resetDatabase,
  TEST_INTERNAL_SECRET,
} from "./helpers/test-app.js";

function testClerkResolver(request: FastifyRequest) {
  const header = request.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(header.slice("Bearer ".length).trim(), "base64url").toString("utf-8")
    );
    return parsed?.clerkUserId ? parsed : null;
  } catch {
    return null;
  }
}

function makeCompletedResponse(
  teamKey: string,
  assignedAgentRole: string,
  overrides: Partial<SpecialistTaskExecuteResponse> = {}
): SpecialistTaskExecuteResponse {
  return {
    status: "completed",
    teamKey,
    assignedAgentRole,
    consolidatedResponse: "Completed specialist deliverable with verified outputs.",
    result: {
      summary: "Completed specialist deliverable with verified outputs.",
      workCompleted: ["Analyzed requirements", "Produced deliverable"],
      outputReferences: [
        {
          title: "Primary Deliverable",
          kind: "markdown_report",
          storageRef: "workspace://artifacts/report.md",
          mimeType: "text/markdown",
          sizeBytes: 2048,
          checksum: "sha256:abc123",
          metadata: { version: 1 },
        },
      ],
      decisionsMade: ["Used structured approach"],
      outstandingIssues: [],
      errorsOrLimitations: [],
      recommendedNextSteps: ["Review deliverable and approve deployment"],
    },
    toolEvents: [
      {
        toolName: "web_search",
        agentRole: assignedAgentRole,
        status: "ok",
        durationMs: 145,
        details: { queryCount: 2 },
      },
    ],
    collaboration: [],
    ...overrides,
  };
}

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null) return val;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("Timed out waiting for async BullMQ specialist task.");
}

describe("Milestone 6 — Specialist Teams, Task Control Plane & Approvals", () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;
  const addMock = vi.fn(async () => ({ id: "mock-job" }));

  beforeAll(async () => {
    // This suite asserts the expanded web department catalog.
    process.env.WEB_DEV_TEAM_V2_ENABLED = "true";
    prisma = createTestPrisma();
    await prisma.$connect();
    await resetDatabase(prisma);

    const fakeQueue = {
      add: addMock,
      close: async () => {},
    } as unknown as Queue<SpecialistTaskJobData>;

    app = await buildApp({
      prisma,
      clerkAuthResolver: testClerkResolver,
      internalServiceSecret: TEST_INTERNAL_SECRET,
      specialistTaskQueue: fakeQueue,
    });
  });

  beforeEach(async () => {
    addMock.mockClear();
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  it("lists all 5 prebuilt read-only specialist teams with safety bounds and profile domains", async () => {
    const user = await registerTestUser(app, "teams@example.com", "TeamsUser");
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/teams",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(res.statusCode).toBe(200);
    const teams = res.json().teams as Array<{
      key: string;
      name: string;
      agents: Array<{ roleKey: string; isLead: boolean; canDelegateTo: string[] }>;
      limits: { maxAttempts: number; maxDelegationDepth: number; timeoutMs: number };
      allowedTools: string[];
      relevantProfileDomains: string[];
      approvalTriggers: string[];
    }>;

    expect(teams).toHaveLength(5);
    expect(teams.map((t) => t.key)).toEqual([
      "web_development",
      "app_development",
      "marketing_strategy",
      "research",
      "video_production",
    ]);

    const web = teams.find((t) => t.key === "web_development")!;
    expect(web.agents.map((a) => a.roleKey)).toEqual([
      "web_architect_engineer",
      "web_product_manager",
      "web_project_manager",
      "web_business_analyst",
      "web_ui_ux_designer",
      "web_frontend_developer",
      "web_backend_developer",
      "web_qa_engineer",
      "web_devops_engineer",
      "web_seo_content_specialist",
      "web_qa_reviewer",
    ]);
    expect(web.limits).toMatchObject({
      maxDelegationDepth: 2,
      maxStepsPerAgent: 6,
      maxTotalAgentCalls: 12,
      timeoutMs: 90000,
      maxTokenBudget: 64000,
      maxAttempts: 4,
    });
    expect(web.agents.filter((a) => a.isLead)).toHaveLength(1);

    const marketing = teams.find((t) => t.key === "marketing_strategy")!;
    expect(marketing.agents.map((a) => a.roleKey)).toEqual(["marketing_strategist"]);
    expect(marketing.limits.maxDelegationDepth).toBe(0);
    expect(marketing.allowedTools).not.toContain("delegate_specialist_subtask");

    const research = teams.find((t) => t.key === "research")!;
    expect(research.agents.map((a) => a.roleKey)).toEqual([
      "research_analyst",
      "fact_verifier",
    ]);
    expect(research.limits.maxStepsPerAgent).toBe(6);

    const video = teams.find((t) => t.key === "video_production")!;
    expect(video.agents.map((a) => a.roleKey)).toEqual(["video_director_producer"]);
  });

  it("triages requests accurately across all 5 teams, blocks casual chat, and asks clarification for vague imperatives", async () => {
    const user = await registerTestUser(app, "triage@example.com", "TriageUser");

    // 1. Casual greetings & brainstorming -> direct_twin without DB task or BullMQ enqueue
    for (const casual of [
      "Hey, how are you doing today?",
      "Just brainstorming out loud about my week, let's chat.",
      "Can you summarize what we discussed earlier?",
    ]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/tasks",
        headers: { authorization: `Bearer ${user.token}` },
        payload: { request: casual },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().decision).toBe("direct_twin");
    }
    expect(addMock).not.toHaveBeenCalled();
    expect(await prisma.specialistTask.count({ where: { userId: user.userId } })).toBe(0);

    // 2. Underspecified short imperatives -> needs_clarification without DB task or enqueue
    const vagueCases: Array<{ request: string; expectedTeam: string; teamKey?: string }> = [
      { request: "build a website", expectedTeam: "web_development" },
      { request: "create an app", expectedTeam: "app_development" },
      { request: "do marketing", expectedTeam: "marketing_strategy" },
      { request: "do research", expectedTeam: "research" },
      { request: "make a video", expectedTeam: "video_production" },
      {
        request: "build a website",
        teamKey: "web_development",
        expectedTeam: "web_development",
      },
    ];

    for (const item of vagueCases) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/tasks",
        headers: { authorization: `Bearer ${user.token}` },
        payload: {
          request: item.request,
          ...(item.teamKey ? { teamKey: item.teamKey } : {}),
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.decision).toBe("needs_clarification");
      expect(body.suggestedTeamKey).toBe(item.expectedTeam);
      expect(body.clarificationQuestions.length).toBeGreaterThanOrEqual(2);
    }
    expect(addMock).not.toHaveBeenCalled();
    expect(await prisma.specialistTask.count({ where: { userId: user.userId } })).toBe(0);

    // 3. Well-specified requests auto-route to each of the 5 specialist teams
    const validCases: Array<{
      request: string;
      teamKey: string;
      leadRole: string;
    }> = [
      {
        request:
          "Build a responsive Next.js landing page for our developer analytics SaaS with pricing tiers and waitlist form",
        teamKey: "web_development",
        leadRole: "web_architect_engineer",
      },
      {
        request:
          "Create an iOS and Android React Native mobile app for habit tracking with offline sync and reminders",
        teamKey: "app_development",
        leadRole: "mobile_app_engineer",
      },
      {
        request:
          "Develop a Q1 go-to-market marketing strategy and launch campaign targeting fintech engineering leaders",
        teamKey: "marketing_strategy",
        leadRole: "marketing_strategist",
      },
      {
        request:
          "Conduct deep competitive research comparing top 5 vector databases on latency benchmarks and licensing",
        teamKey: "research",
        leadRole: "research_analyst",
      },
      {
        request:
          "Write a 60-second YouTube explainer video script and storyboard with B-roll shot list for our AI launch",
        teamKey: "video_production",
        leadRole: "video_director_producer",
      },
    ];

    for (const c of validCases) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/tasks",
        headers: { authorization: `Bearer ${user.token}` },
        payload: { request: c.request, projectSlug: "launch-q1" },
      });
      expect(res.statusCode).toBe(202);
      const body = res.json();
      expect(body.decision).toBe("delegated");
      expect(body.deduplicated).toBe(false);
      expect(body.task.teamKey).toBe(c.teamKey);
      expect(body.task.assignedAgentRole).toBe(c.leadRole);
      expect(body.task.status).toBe("assigned");

      // Mark task completed so subsequent teams in the triage loop stay within free-plan maxConcurrentTasks=3
      await prisma.specialistTask.update({
        where: { id: body.task.id },
        data: { status: "completed", completedAt: new Date() },
      });
    }

    expect(addMock).toHaveBeenCalledTimes(5);
    const listRes = await app.inject({
      method: "GET",
      url: "/api/v1/tasks?teamKey=research&projectSlug=launch-q1",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().items).toHaveLength(1);
    expect(listRes.json().items[0].teamKey).toBe("research");
  });

  it("executes a delegated task, enforces structured results, deduplicates artifacts, and logs observability events", async () => {
    const user = await registerTestUser(app, "exec@example.com", "ExecUser");
    const convRes = await app.inject({
      method: "POST",
      url: "/api/v1/conversations",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { title: "Website Build" },
    });
    const convId = convRes.json().conversation.id as string;

    await prisma.message.create({
      data: {
        conversationId: convId,
        userId: user.userId,
        workspaceId: user.workspaceId,
        role: "user",
        status: "completed",
        content: "We want a clean dark-mode aesthetic.",
      },
    });

    const mem = await prisma.memoryItem.create({
      data: {
        userId: user.userId,
        workspaceId: user.workspaceId,
        category: "profile",
        title: "design_pref",
        content: "Prefers Tailwind CSS with minimal typography",
        source: "conversation",
        status: "confirmed",
      },
    });

    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Build a responsive Next.js landing page for our dark-mode developer analytics platform with hero and pricing",
        conversationId: convId,
        projectSlug: "analytics-site",
        contextRefs: {
          memoryIds: [mem.id],
          documentRefs: ["docs/brand-guidelines.md"],
          notes: "Focus on fast time-to-first-byte",
        },
      },
    });
    expect(createRes.statusCode).toBe(202);
    const taskId = createRes.json().task.id as string;

    const executeSpy = vi.fn(
      async (req: SpecialistTaskExecuteRequest): Promise<SpecialistTaskExecuteResponse> => {
        expect(req.context.memories).toHaveLength(1);
        expect(req.context.memories[0].id).toBe(mem.id);
        expect(req.context.recentMessages).toHaveLength(1);
        expect(req.context.recentMessages[0].content).toContain("dark-mode aesthetic");
        expect(req.context.documentRefs).toEqual(["docs/brand-guidelines.md"]);
        expect(req.context.allowCollaboration).toBe(true);

        return makeCompletedResponse("web_development", "web_architect_engineer", {
          result: {
            summary: "Built Next.js landing page with hero, features, and pricing table.",
            workCompleted: [
              "Created responsive hero and pricing components",
              "Verified accessibility contrast and keyboard navigation",
            ],
            outputReferences: [
              {
                title: "Landing Page TSX",
                kind: "source_file",
                storageRef: "workspace://analytics-site/src/app/page.tsx",
                mimeType: "text/typescript",
                sizeBytes: 4200,
                checksum: "sha256:page001",
                metadata: { componentCount: 4 },
              },
              {
                // Duplicate storageRef in same response should upsert cleanly without failing or creating 2 rows
                title: "Landing Page TSX (Updated)",
                kind: "source_file",
                storageRef: "workspace://analytics-site/src/app/page.tsx",
                mimeType: "text/typescript",
                sizeBytes: 4250,
                checksum: "sha256:page002",
              },
            ],
            decisionsMade: ["Used CSS grid for 3-tier pricing layout"],
            outstandingIssues: [],
            errorsOrLimitations: [],
            recommendedNextSteps: ["Preview staging build before production deploy"],
          },
          toolEvents: [
            {
              toolName: "workspace_file_write",
              agentRole: "web_architect_engineer",
              status: "ok",
              durationMs: 42,
              details: { path: "src/app/page.tsx" },
            },
          ],
          collaboration: [
            {
              fromAgent: "web_architect_engineer",
              toAgent: "web_qa_reviewer",
              subtaskObjective: "Review pricing page accessibility and responsive breakpoints",
              status: "completed",
              durationMs: 310,
              summary: "All WCAG AA contrast checks passed.",
            },
          ],
        });
      }
    );

    const outcome = await processSpecialistTask(
      prisma,
      { executeSpecialistTask: executeSpy },
      { taskId, approvedActionTypes: [] }
    );
    expect(outcome).toBe("completed");
    expect(executeSpy).toHaveBeenCalledTimes(1);

    const detailRes = await app.inject({
      method: "GET",
      url: `/api/v1/tasks/${taskId}`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(detailRes.statusCode).toBe(200);
    const detail = detailRes.json();
    expect(detail.task.status).toBe("completed");
    expect(detail.task.attempts).toBe(1);
    expect(detail.task.durationMs).toBeGreaterThanOrEqual(0);
    expect(detail.task.completedAt).toBeTruthy();

    expect(detail.artifacts).toHaveLength(1);
    expect(detail.artifacts[0].storageRef).toBe("workspace://analytics-site/src/app/page.tsx");
    expect(detail.artifacts[0].title).toBe("Landing Page TSX (Updated)");
    expect(detail.artifacts[0].sizeBytes).toBe(4250);

    const eventTypes = detail.events.map((e: { eventType: string }) => e.eventType);
    expect(eventTypes).toEqual([
      "task_queued",
      "agent_assigned",
      "task_started",
      "tool_called",
      "agent_collaboration",
      "task_completed",
    ]);

    const resultRes = await app.inject({
      method: "GET",
      url: `/api/v1/tasks/${taskId}/result`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(resultRes.statusCode).toBe(200);
    expect(resultRes.json().result.summary).toContain("Built Next.js landing page");
    expect(resultRes.json().artifacts).toHaveLength(1);
  });

  it("handles retry recovery, bounded maxAttempts limit, and timeouts", async () => {
    const user = await registerTestUser(app, "retry@example.com", "RetryUser");

    // 1. Retry recovery: fails retryably once, succeeds on attempt 2
    const r1 = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Research enterprise observability platforms comparing OpenTelemetry and Datadog pricing",
      },
    });
    const task1Id = r1.json().task.id as string;

    const flakyAi: Pick<SpecialistAiEngineClient, "executeSpecialistTask"> = {
      executeSpecialistTask: vi
        .fn()
        .mockRejectedValueOnce(
          new AiEngineError("ai_engine_unavailable", "Temporary 503", true)
        )
        .mockResolvedValueOnce(
          makeCompletedResponse("research", "research_analyst")
        ),
    };

    await expect(
      processSpecialistTask(
        prisma,
        flakyAi,
        { taskId: task1Id, approvedActionTypes: [] },
        { isFinalAttempt: false }
      )
    ).rejects.toThrow("Temporary 503");

    const afterRetrySchedule = await prisma.specialistTask.findUniqueOrThrow({
      where: { id: task1Id },
    });
    expect(afterRetrySchedule.status).toBe("queued");
    expect(afterRetrySchedule.attempts).toBe(1);

    const secondOutcome = await processSpecialistTask(
      prisma,
      flakyAi,
      { taskId: task1Id, approvedActionTypes: [] },
      { isFinalAttempt: false }
    );
    expect(secondOutcome).toBe("completed");

    const completedTask = await prisma.specialistTask.findUniqueOrThrow({
      where: { id: task1Id },
    });
    expect(completedTask.status).toBe("completed");
    expect(completedTask.attempts).toBe(2);

    // 2. Bounded maxAttempts limit (3 attempts max even if retryable)
    const r2 = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Research GraphQL federation tradeoffs for multi-team microservice architectures",
      },
    });
    const task2Id = r2.json().task.id as string;

    const alwaysRetryableFail: Pick<SpecialistAiEngineClient, "executeSpecialistTask"> = {
      executeSpecialistTask: vi.fn(async () => {
        throw new AiEngineError("ai_engine_unavailable", "Downstream 502", true);
      }),
    };

    // Attempts 1 and 2 reschedule
    await expect(
      processSpecialistTask(
        prisma,
        alwaysRetryableFail,
        { taskId: task2Id, approvedActionTypes: [] },
        { isFinalAttempt: false }
      )
    ).rejects.toThrow();
    await expect(
      processSpecialistTask(
        prisma,
        alwaysRetryableFail,
        { taskId: task2Id, approvedActionTypes: [] },
        { isFinalAttempt: false }
      )
    ).rejects.toThrow();

    // Attempt 3 hits maxAttempts=3 -> terminal failure even if isFinalAttempt=false
    const boundedOutcome = await processSpecialistTask(
      prisma,
      alwaysRetryableFail,
      { taskId: task2Id, approvedActionTypes: [] },
      { isFinalAttempt: false }
    );
    expect(boundedOutcome).toBe("failed");

    const failedTask2 = await prisma.specialistTask.findUniqueOrThrow({
      where: { id: task2Id },
    });
    expect(failedTask2.status).toBe("failed");
    expect(failedTask2.attempts).toBe(3);
    expect(failedTask2.errorCode).toBe("ai_engine_unavailable");

    // 3. Timeout failure -> terminal failure without retry
    const r3 = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Research WebAssembly runtime performance across Wasmtime, Wasmer, and V8 isolates",
        timeoutMs: 10000,
      },
    });
    const task3Id = r3.json().task.id as string;

    const timeoutOutcome = await processSpecialistTask(
      prisma,
      {
        executeSpecialistTask: vi.fn(async () => {
          throw new AiEngineError("ai_engine_timeout", "Timed out after 10000ms", false);
        }),
      },
      { taskId: task3Id, approvedActionTypes: [] },
      { isFinalAttempt: false }
    );
    expect(timeoutOutcome).toBe("failed");
    const failedTask3 = await prisma.specialistTask.findUniqueOrThrow({
      where: { id: task3Id },
    });
    expect(failedTask3.status).toBe("failed");
    expect(failedTask3.errorCode).toBe("ai_engine_timeout");
  });

  it("enforces idempotencyKey deduplication and skips duplicate worker claims", async () => {
    const user = await registerTestUser(app, "idem@example.com", "IdemUser");
    const payload = {
      request:
        "Create a B2B marketing strategy and email nurture sequence for our developer API launch",
      idempotencyKey: "req-idem-001",
    };

    const first = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload,
    });
    expect(first.statusCode).toBe(202);
    expect(first.json().deduplicated).toBe(false);
    const taskId = first.json().task.id as string;
    expect(addMock).toHaveBeenCalledTimes(1);

    const second = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().deduplicated).toBe(true);
    expect(second.json().task.id).toBe(taskId);
    expect(addMock).toHaveBeenCalledTimes(1);

    const execSpy = vi.fn(async () =>
      makeCompletedResponse("marketing_strategy", "marketing_strategist")
    );

    const run1 = await processSpecialistTask(
      prisma,
      { executeSpecialistTask: execSpy },
      { taskId, approvedActionTypes: [] }
    );
    expect(run1).toBe("completed");

    // Duplicate worker invocation must skip without calling AI engine again
    const run2 = await processSpecialistTask(
      prisma,
      { executeSpecialistTask: execSpy },
      { taskId, approvedActionTypes: [] }
    );
    expect(run2).toBe("skipped");
    expect(execSpy).toHaveBeenCalledTimes(1);
  });

  it("supports cancellation for queued/waiting tasks, prevents in-flight completion overwrite, and rejects cancel on completed tasks", async () => {
    const user = await registerTestUser(app, "cancel@example.com", "CancelUser");

    // 1. Cancel assigned/queued task
    const t1 = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Write a 45-second product demo video script for our Chrome extension launch",
      },
    });
    const t1Id = t1.json().task.id as string;

    const c1 = await app.inject({
      method: "POST",
      url: `/api/v1/tasks/${t1Id}/cancel`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(c1.statusCode).toBe(200);
    expect(c1.json().task.status).toBe("cancelled");
    expect(c1.json().task.cancelledAt).toBeTruthy();

    // 2. Cancel waiting_for_approval task cancels pending approval too
    const t2 = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Draft and publish the engineering announcement post to production social channels",
        teamKey: "marketing_strategy",
      },
    });
    const t2Id = t2.json().task.id as string;

    const waitOutcome = await processSpecialistTask(
      prisma,
      { executeSpecialistTask: vi.fn() },
      { taskId: t2Id, approvedActionTypes: [] }
    );
    expect(waitOutcome).toBe("waiting_for_approval");

    const c2 = await app.inject({
      method: "POST",
      url: `/api/v1/tasks/${t2Id}/cancel`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(c2.statusCode).toBe(200);
    expect(c2.json().task.status).toBe("cancelled");

    const approvalsAfterCancel = await prisma.taskApproval.findMany({
      where: { taskId: t2Id },
    });
    expect(approvalsAfterCancel).toHaveLength(1);
    expect(approvalsAfterCancel[0].status).toBe("cancelled");

    // 3. In-flight cancellation race: engine finishes after user cancels -> worker must NOT overwrite 'cancelled'
    const t3 = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Build a React customer onboarding portal with multi-step progress tracker",
      },
    });
    const t3Id = t3.json().task.id as string;

    let releaseEngine!: () => void;
    const engineGate = new Promise<void>((resolve) => {
      releaseEngine = resolve;
    });

    const workerPromise = processSpecialistTask(
      prisma,
      {
        executeSpecialistTask: async () => {
          await engineGate;
          return makeCompletedResponse("web_development", "web_architect_engineer");
        },
      },
      { taskId: t3Id, approvedActionTypes: [] }
    );

    await waitFor(async () => {
      const row = await prisma.specialistTask.findUnique({ where: { id: t3Id } });
      return row?.status === "running" ? row : null;
    });

    const c3 = await app.inject({
      method: "POST",
      url: `/api/v1/tasks/${t3Id}/cancel`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(c3.statusCode).toBe(200);
    expect(c3.json().task.status).toBe("cancelled");

    releaseEngine();
    const raceOutcome = await workerPromise;
    expect(raceOutcome).toBe("skipped");

    const t3After = await prisma.specialistTask.findUniqueOrThrow({ where: { id: t3Id } });
    expect(t3After.status).toBe("cancelled");

    // 4. Completed task cannot be cancelled -> 409 task_not_cancellable
    const t4 = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Research WebRTC SFU architectures comparing LiveKit and mediasoup",
      },
    });
    const t4Id = t4.json().task.id as string;
    await processSpecialistTask(
      prisma,
      {
        executeSpecialistTask: async () =>
          makeCompletedResponse("research", "research_analyst"),
      },
      { taskId: t4Id, approvedActionTypes: [] }
    );

    const c4 = await app.inject({
      method: "POST",
      url: `/api/v1/tasks/${t4Id}/cancel`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(c4.statusCode).toBe(409);
    expect(c4.json().error).toBe("task_not_cancellable");
  });

  it("persists approvals across server restarts, enforces expiration & rejection, and resumes on human approval", async () => {
    const user = await registerTestUser(app, "approve@example.com", "ApproveUser");

    // A. Upfront consequential action (send external email campaign) -> waits for approval without calling AI engine
    const emailTaskRes = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Create and send the product launch email campaign to all newsletter subscribers",
        teamKey: "marketing_strategy",
      },
    });
    expect(emailTaskRes.statusCode).toBe(202);
    const emailTaskId = emailTaskRes.json().task.id as string;

    const engineMock = vi.fn(async (req: SpecialistTaskExecuteRequest) => {
      expect(req.approvedActions).toContain("send_external_message");
      return makeCompletedResponse("marketing_strategy", "marketing_strategist");
    });

    const waitOutcome = await processSpecialistTask(
      prisma,
      { executeSpecialistTask: engineMock },
      { taskId: emailTaskId, approvedActionTypes: [] }
    );
    expect(waitOutcome).toBe("waiting_for_approval");
    expect(engineMock).not.toHaveBeenCalled();

    // Simulate server restart: spin up a fresh buildApp instance against the same PostgreSQL DB
    const restartAddMock = vi.fn(async () => ({ id: "resume-job" }));
    const restartedApp = await buildApp({
      prisma,
      clerkAuthResolver: testClerkResolver,
      internalServiceSecret: TEST_INTERNAL_SECRET,
      specialistTaskQueue: {
        add: restartAddMock,
        close: async () => {},
      } as unknown as Queue<SpecialistTaskJobData>,
    });

    try {
      const approvalsList = await restartedApp.inject({
        method: "GET",
        url: "/api/v1/approvals?status=pending",
        headers: { authorization: `Bearer ${user.token}` },
      });
      expect(approvalsList.statusCode).toBe(200);
      expect(approvalsList.json().items).toHaveLength(1);
      const approval = approvalsList.json().items[0];
      expect(approval.taskId).toBe(emailTaskId);
      expect(approval.actionType).toBe("send_external_message");

      // Human approves -> records decidedByUserId, transitions task waiting_for_approval -> queued, enqueues resume job
      const approveRes = await restartedApp.inject({
        method: "POST",
        url: `/api/v1/approvals/${approval.id}/approve`,
        headers: { authorization: `Bearer ${user.token}` },
        payload: { note: "Approved for Tuesday morning send." },
      });
      expect(approveRes.statusCode).toBe(200);
      expect(approveRes.json().approval.status).toBe("approved");
      expect(approveRes.json().approval.decidedByUserId).toBe(user.userId);
      expect(approveRes.json().approval.decisionNote).toBe(
        "Approved for Tuesday morning send."
      );
      expect(approveRes.json().task.status).toBe("queued");

      expect(restartAddMock).toHaveBeenCalledWith(
        "execute-specialist-task",
        {
          taskId: emailTaskId,
          approvedActionTypes: ["send_external_message"],
        },
        { jobId: `task_${emailTaskId}_resume_${approval.id}` }
      );

      // Re-approving an already resolved approval -> 409 approval_already_resolved
      const dupApprove = await restartedApp.inject({
        method: "POST",
        url: `/api/v1/tasks/${emailTaskId}/approvals/${approval.id}/approve`,
        headers: { authorization: `Bearer ${user.token}` },
        payload: {},
      });
      expect(dupApprove.statusCode).toBe(409);
      expect(dupApprove.json().error).toBe("approval_already_resolved");

      // Resume worker executes with approvedActions and completes task
      const resumeOutcome = await processSpecialistTask(
        prisma,
        { executeSpecialistTask: engineMock },
        { taskId: emailTaskId, approvedActionTypes: ["send_external_message"] }
      );
      expect(resumeOutcome).toBe("completed");
      expect(engineMock).toHaveBeenCalledTimes(1);
    } finally {
      await restartedApp.close();
    }

    // B. Rejection cancels task cleanly with errorCode: approval_rejected
    const rejectTaskRes = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Build and deploy a Next.js marketing microsite to production with custom domain",
      },
    });
    const rejectTaskId = rejectTaskRes.json().task.id as string;

    await processSpecialistTask(
      prisma,
      {
        executeSpecialistTask: async () => ({
          status: "waiting_for_approval",
          teamKey: "web_development",
          assignedAgentRole: "web_architect_engineer",
          approvalRequest: {
            actionType: "external_publication",
            title: "Deploy microsite to production",
            description: "Ready to push build live.",
          },
        }),
      },
      { taskId: rejectTaskId, approvedActionTypes: [] }
    );

    const rejApproval = await prisma.taskApproval.findFirstOrThrow({
      where: { taskId: rejectTaskId },
    });

    const rejectRes = await app.inject({
      method: "POST",
      url: `/api/v1/tasks/${rejectTaskId}/approvals/${rejApproval.id}/reject`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { note: "Hold off until pricing is finalized." },
    });
    expect(rejectRes.statusCode).toBe(200);
    expect(rejectRes.json().approval.status).toBe("rejected");
    expect(rejectRes.json().approval.decidedByUserId).toBe(user.userId);
    expect(rejectRes.json().task.status).toBe("cancelled");
    expect(rejectRes.json().task.errorCode).toBe("approval_rejected");

    // C. Expired approval returns 409 approval_expired and fails task
    const expTaskRes = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        request:
          "Purchase domain and publish the developer showcase website to production",
        teamKey: "web_development",
      },
    });
    const expTaskId = expTaskRes.json().task.id as string;
    await processSpecialistTask(
      prisma,
      { executeSpecialistTask: vi.fn() },
      { taskId: expTaskId, approvedActionTypes: [] }
    );

    const expApproval = await prisma.taskApproval.findFirstOrThrow({
      where: { taskId: expTaskId },
    });
    await prisma.taskApproval.update({
      where: { id: expApproval.id },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    const expApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${expApproval.id}/approve`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: {},
    });
    expect(expApproveRes.statusCode).toBe(409);
    expect(expApproveRes.json().error).toBe("approval_expired");

    const failedExpiredTask = await prisma.specialistTask.findUniqueOrThrow({
      where: { id: expTaskId },
    });
    expect(failedExpiredTask.status).toBe("failed");
    expect(failedExpiredTask.errorCode).toBe("approval_expired");
  });

  it("wires BullMQ worker end-to-end and signs AI engine POST /internal/v1/twin/tasks/execute calls", async () => {
    const queueName = `specialist-tasks-test-${Date.now()}`;
    const redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379";

    let capturedPath = "";
    let capturedBody: SpecialistTaskExecuteRequest | null = null;
    let capturedTimestamp = "";
    let capturedSignature = "";

    const server: Server = createServer((req, res) => {
      capturedPath = req.url || "";
      capturedTimestamp = String(req.headers["x-internal-timestamp"] || "");
      capturedSignature = String(req.headers["x-internal-signature"] || "");
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        capturedBody = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ...makeCompletedResponse("research", "research_analyst"),
            toolEvents: [
              {
                agentRole: "research_analyst",
                toolName: "web_search",
                allowed: true,
                status: "ok",
                durationMs: 14.75,
                details: { allowed: true, query: "pgvector vs FTS" },
              },
            ],
            collaboration: {
              delegations: [
                {
                  fromRole: "research_analyst",
                  toRole: "fact_verifier",
                  objective: "Verify pgvector benchmark claims",
                  allowed: true,
                  depth: 1,
                  success: true,
                },
              ],
              totalAgentCalls: 2,
              maxDepthReached: 1,
            },
          })
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const realQueue = createSpecialistTaskQueue(redisUrl, queueName);
    const aiClient = createAiEngineClient({
      AI_ENGINE_URL: `http://127.0.0.1:${port}`,
      INTERNAL_SERVICE_SECRET: TEST_INTERNAL_SECRET,
      AI_ENGINE_TIMEOUT_MS: 10000,
    });
    const worker: Worker = createSpecialistTaskWorker(
      prisma,
      aiClient,
      redisUrl,
      queueName
    );
    await worker.waitUntilReady();

    const localApp = await buildApp({
      prisma,
      clerkAuthResolver: testClerkResolver,
      internalServiceSecret: TEST_INTERNAL_SECRET,
      specialistTaskQueue: realQueue,
    });

    try {
      const user = await registerTestUser(app, "e2e@example.com", "E2EUser");
      const res = await localApp.inject({
        method: "POST",
        url: "/api/v1/tasks",
        headers: { authorization: `Bearer ${user.token}` },
        payload: {
          request:
            "Research and compare PostgreSQL full-text search vs pgvector hybrid retrieval patterns",
        },
      });
      expect(res.statusCode).toBe(202);
      const taskId = res.json().task.id as string;

      const completed = await waitFor(async () => {
        const row = await prisma.specialistTask.findUnique({ where: { id: taskId } });
        return row?.status === "completed" ? row : null;
      });

      expect(completed.status).toBe("completed");
      expect(capturedPath).toBe("/internal/v1/twin/tasks/execute");
      expect(capturedTimestamp).toMatch(/^\d+$/);
      expect(capturedSignature).toMatch(/^[0-9a-f]{64}$/);
      expect(capturedBody?.taskId).toBe(taskId);
      expect(capturedBody?.teamKey).toBe("research");
      expect(capturedBody?.context.relevantProfileDomains).toContain("interests");

      const events = await prisma.taskEvent.findMany({
        where: { taskId },
        orderBy: { createdAt: "asc" },
      });
      const toolEvent = events.find((e) => e.eventType === "tool_called");
      const collabEvent = events.find((e) => e.eventType === "agent_collaboration");
      expect(toolEvent?.durationMs).toBe(15);
      expect(collabEvent?.actor).toBe("research_analyst");
      expect((collabEvent?.detailsJson as { toAgent?: string }).toAgent).toBe("fact_verifier");
    } finally {
      await worker.close();
      await localApp.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
