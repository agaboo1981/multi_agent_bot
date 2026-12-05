import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Queue } from "bullmq";
import type { AuthContext } from "../src/modules/auth/auth.guard.js";
import type { SpecialistTaskJobData } from "../src/modules/tasks/task.queue.js";
import { resumeTask } from "../src/modules/tasks/tasks.service.js";
import {
  registerTestUser,
  resetDatabase,
  setupTestApp,
  signTestInternalRequest,
  type TestContext,
} from "./helpers/test-app.js";

describe("Web department checkpoints, collaboration, and resume", () => {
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

  async function seedTask(
    userId: string,
    workspaceId: string,
    status: "running" | "failed" = "running"
  ) {
    return ctx.prisma.specialistTask.create({
      data: {
        userId,
        workspaceId,
        teamKey: "web_development",
        assignedAgentRole: "web_architect_engineer",
        objective: "Build the pricing page",
        status,
        attempts: 1,
        maxAttempts: 4,
        timeoutMs: 90000,
      },
    });
  }

  it("persists a checkpoint and returns the latest one", async () => {
    const user = await registerTestUser(ctx.app, "checkpoint@example.com", "Checkpoint");
    const task = await seedTask(user.userId, user.workspaceId);

    const url = `/internal/v1/tasks/${task.id}/checkpoints`;
    const res = await ctx.app.inject({
      method: "POST",
      url,
      headers: signTestInternalRequest("POST", url),
      payload: {
        userId: user.userId,
        workspaceId: user.workspaceId,
        attempt: 1,
        phase: "TRIAGE",
        stepIndex: 0,
        state: { tier: 2, planRoles: ["web_frontend_developer"] },
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().checkpointId).toBeTruthy();

    const latestUrl = `/internal/v1/tasks/${task.id}/checkpoints/latest?workspaceId=${user.workspaceId}&userId=${user.userId}`;
    const latest = await ctx.app.inject({
      method: "GET",
      url: latestUrl,
      headers: signTestInternalRequest("GET", latestUrl),
    });
    expect(latest.statusCode).toBe(200);
    expect(latest.json().checkpoint.phase).toBe("TRIAGE");
    expect(latest.json().checkpoint.state).toMatchObject({ tier: 2 });

    const detail = await ctx.app.inject({
      method: "GET",
      url: `/api/v1/tasks/${task.id}`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().latestCheckpoint.phase).toBe("TRIAGE");
  });

  it("rejects internal checkpoint writes for another workspace", async () => {
    const owner = await registerTestUser(ctx.app, "owner-cp@example.com", "Owner");
    const other = await registerTestUser(ctx.app, "other-cp@example.com", "Other");
    const task = await seedTask(owner.userId, owner.workspaceId);
    const url = `/internal/v1/tasks/${task.id}/checkpoints`;

    const res = await ctx.app.inject({
      method: "POST",
      url,
      headers: signTestInternalRequest("POST", url),
      payload: {
        userId: other.userId,
        workspaceId: other.workspaceId,
        attempt: 1,
        phase: "TRIAGE",
        stepIndex: 0,
        state: {},
      },
    });
    expect(res.statusCode).toBe(404);
  });

  it("records a meeting and links a resolved decision to the project", async () => {
    const user = await registerTestUser(ctx.app, "collab@example.com", "Collab");
    const project = await ctx.prisma.project.create({
      data: {
        workspaceId: user.workspaceId,
        ownerUserId: user.userId,
        name: "Pricing",
        slug: `pricing-${Date.now()}`,
      },
    });
    const task = await seedTask(user.userId, user.workspaceId);
    const url = `/internal/v1/tasks/${task.id}/collaborations`;

    const meeting = await ctx.app.inject({
      method: "POST",
      url,
      headers: signTestInternalRequest("POST", url),
      payload: {
        userId: user.userId,
        workspaceId: user.workspaceId,
        projectId: project.id,
        kind: "meeting",
        round: 3,
        participants: ["web_backend_developer", "web_qa_engineer"],
        payload: {
          decisions: ["Adopt two-phase migration"],
          objections: [{ claim: "No migration plan", severity: "blocking" }],
        },
      },
    });
    expect(meeting.statusCode).toBe(201);
    expect(meeting.json().projectDecisionId).toBeNull();

    const decided = await ctx.app.inject({
      method: "POST",
      url,
      headers: signTestInternalRequest("POST", url),
      payload: {
        userId: user.userId,
        workspaceId: user.workspaceId,
        projectId: project.id,
        kind: "decision",
        round: 3,
        participants: ["web_architect_engineer"],
        payload: { decisions: ["Adopt two-phase migration"] },
        decision: {
          title: "Two-phase migration",
          decision: "Ship expand/contract migration instead of a destructive ALTER.",
          rationale: "Preserves existing rows with zero downtime.",
        },
      },
    });
    expect(decided.statusCode).toBe(201);
    expect(decided.json().projectDecisionId).toBeTruthy();

    const decisions = await ctx.prisma.projectDecision.findMany({
      where: { projectId: project.id },
    });
    expect(decisions).toHaveLength(1);

    const detail = await ctx.app.inject({
      method: "GET",
      url: `/api/v1/tasks/${task.id}`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(detail.json().collaborationRecords).toHaveLength(2);
  });

  it("resumes a failed task from its latest checkpoint", async () => {
    const user = await registerTestUser(ctx.app, "resume@example.com", "Resume");
    const task = await seedTask(user.userId, user.workspaceId, "failed");
    await ctx.prisma.taskCheckpoint.create({
      data: {
        taskId: task.id,
        userId: user.userId,
        workspaceId: user.workspaceId,
        attempt: 1,
        phase: "EXECUTION",
        stepIndex: 1,
        stateJson: { pendingSubtasks: ["independent_qa_gate"] },
      },
    });

    const auth: AuthContext = {
      userId: user.userId,
      clerkUserId: user.clerkUserId,
      workspaceId: user.workspaceId,
      role: "owner",
      email: "resume@example.com",
    };
    const add = vi.fn().mockResolvedValue(undefined);
    const queue = { add } as unknown as Queue<SpecialistTaskJobData>;

    const result = await resumeTask(ctx.prisma, auth, task.id, queue);
    expect(result.task.status).toBe("queued");
    expect(result.task.attempts).toBe(1);
    expect(result.task.maxAttempts).toBe(5);
    expect(add).toHaveBeenCalledWith("specialist-task", {
      taskId: task.id,
      approvedActionTypes: [],
    });

    const events = await ctx.prisma.taskEvent.findMany({
      where: { taskId: task.id, eventType: "task_resumed" },
    });
    expect(events).toHaveLength(1);
  });
});
