import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Queue } from "bullmq";
import {
  registerTestUser,
  resetDatabase,
  setupTestApp,
  type TestContext,
} from "./helpers/test-app.js";

describe("Milestone 8 — workspaces & projects", () => {
  let ctx: TestContext;
  const taskAdd = vi.fn(async () => ({ id: "job" }));

  beforeAll(async () => {
    ctx = await setupTestApp({
      specialistTaskQueue: { add: taskAdd, close: async () => {} } as unknown as Queue,
    });
  });
  beforeEach(async () => {
    taskAdd.mockClear();
    await resetDatabase(ctx.prisma);
  });
  afterAll(async () => {
    await ctx.app.close();
    await ctx.prisma.$disconnect();
  });

  const call = (
    token: string,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    payload?: unknown
  ) =>
    ctx.app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });

  it("exposes and updates the current workspace (owner only), rejecting secrets", async () => {
    const u = await registerTestUser(ctx.app, "ws@example.com", "Ws");
    const cur = await call(u.token, "GET", "/api/v1/workspaces/current");
    expect(cur.statusCode).toBe(200);
    expect(cur.json().workspace.id).toBe(u.workspaceId);
    expect(cur.json().workspace.role).toBe("owner");

    const list = await call(u.token, "GET", "/api/v1/workspaces");
    expect(list.json().items).toHaveLength(1);
    expect(list.json().pagination.total).toBe(1);

    const patched = await call(u.token, "PATCH", `/api/v1/workspaces/${u.workspaceId}`, {
      name: "My HQ",
      settings: { theme: "dark" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().workspace.name).toBe("My HQ");
    expect(patched.json().workspace.settings.theme).toBe("dark");

    const secret = await call(u.token, "PATCH", `/api/v1/workspaces/${u.workspaceId}`, {
      settings: { apiKey: "sk-live_abcdefghijklmnopqrstuvwxyz123456" },
    });
    expect(secret.statusCode).toBe(400);

    const other = await registerTestUser(ctx.app, "ws2@example.com", "Ws2");
    const foreign = await call(other.token, "GET", `/api/v1/workspaces/${u.workspaceId}`);
    expect(foreign.statusCode).toBe(403);
  });

  it("runs project CRUD, slug uniqueness, archive/restore and soft delete", async () => {
    const u = await registerTestUser(ctx.app, "p@example.com", "P");
    const created = await call(u.token, "POST", "/api/v1/projects", {
      name: "Launch Plan",
      objectives: "Ship v1",
    });
    expect(created.statusCode).toBe(201);
    const project = created.json().project;
    expect(project.slug).toBe("launch-plan");
    expect(created.json().context.objectives).toBe("Ship v1");

    const dup = await call(u.token, "POST", "/api/v1/projects", { name: "Launch Plan" });
    expect(dup.statusCode).toBe(201);
    expect(dup.json().project.slug).toBe("launch-plan-2");

    const clash = await call(u.token, "POST", "/api/v1/projects", {
      name: "X1",
      slug: "launch-plan",
    });
    expect(clash.statusCode).toBe(409);

    const list = await call(u.token, "GET", "/api/v1/projects");
    expect(list.json().items).toHaveLength(2);

    const patched = await call(u.token, "PATCH", `/api/v1/projects/${project.id}`, {
      description: "desc",
      status: "paused",
    });
    expect(patched.json().project.status).toBe("paused");

    const archived = await call(u.token, "POST", `/api/v1/projects/${project.id}/archive`);
    expect(archived.json().project.status).toBe("archived");
    expect(archived.json().project.archivedAt).not.toBeNull();
    expect((await call(u.token, "GET", "/api/v1/projects")).json().items).toHaveLength(1);
    expect(
      (await call(u.token, "GET", "/api/v1/projects?includeArchived=true")).json().items
    ).toHaveLength(2);

    const blocked = await call(u.token, "POST", "/api/v1/conversations", {
      projectId: project.id,
    });
    expect(blocked.statusCode).toBe(409);

    const restored = await call(u.token, "POST", `/api/v1/projects/${project.id}/restore`);
    expect(restored.json().project.status).toBe("paused");

    const detail = await call(u.token, "GET", `/api/v1/projects/${project.id}`);
    expect(detail.json().counts).toEqual({ conversations: 0, tasks: 0, files: 0 });

    const del = await call(u.token, "DELETE", `/api/v1/projects/${project.id}`);
    expect(del.statusCode).toBe(200);
    expect((await call(u.token, "GET", `/api/v1/projects/${project.id}`)).statusCode).toBe(404);
  });

  it("manages project context with versioned decisions (supersede/revoke) and secret rejection", async () => {
    const u = await registerTestUser(ctx.app, "ctx@example.com", "Ctx");
    const { project } = (await call(u.token, "POST", "/api/v1/projects", { name: "Ctx" })).json();

    const p1 = await call(u.token, "PATCH", `/api/v1/projects/${project.id}/context`, {
      constraints: "Budget under $5k",
      milestones: ["Kickoff", { title: "Beta", status: "in_progress" }],
      addDecision: { title: "Database", decision: "Use Postgres", rationale: "Team knows it" },
    });
    expect(p1.statusCode).toBe(200);
    expect(p1.json().context.constraints).toBe("Budget under $5k");
    expect(p1.json().context.milestones).toHaveLength(2);
    expect(p1.json().context.version).toBe(2);
    const d1 = p1.json().decisions[0];

    const p2 = await call(u.token, "PATCH", `/api/v1/projects/${project.id}/context`, {
      supersedeDecision: { decisionId: d1.id, title: "Database", decision: "Use MySQL" },
    });
    expect(p2.json().decisions).toHaveLength(1);
    expect(p2.json().decisions[0].decision).toBe("Use MySQL");

    const hist = await call(
      u.token,
      "GET",
      `/api/v1/projects/${project.id}/context?includeHistory=true`
    );
    expect(hist.json().decisions).toHaveLength(2);
    expect(hist.json().decisions.map((d: { status: string }) => d.status).sort()).toEqual([
      "active",
      "superseded",
    ]);

    const p3 = await call(u.token, "PATCH", `/api/v1/projects/${project.id}/context`, {
      revokeDecisionIds: [p2.json().decisions[0].id],
    });
    expect(p3.json().decisions).toHaveLength(0);

    const bad = await call(u.token, "PATCH", `/api/v1/projects/${project.id}/context`, {
      background: "password: hunter2hunter2 and sk-live_abcdefghijklmnopqrstuvwxyz123456",
    });
    expect(bad.statusCode).toBe(400);

    const empty = await call(u.token, "PATCH", `/api/v1/projects/${project.id}/context`, {});
    expect(empty.statusCode).toBe(400);
  });

  it("associates conversations/tasks to projects and moves them with PATCH .../project", async () => {
    const u = await registerTestUser(ctx.app, "mv@example.com", "Mv");
    const { project: p1 } = (await call(u.token, "POST", "/api/v1/projects", { name: "One" })).json();
    const { project: p2 } = (await call(u.token, "POST", "/api/v1/projects", { name: "Two" })).json();

    const conv = (
      await call(u.token, "POST", "/api/v1/conversations", { title: "c", projectId: p1.id })
    ).json().conversation;
    expect(conv.projectId).toBe(p1.id);

    expect(
      (await call(u.token, "GET", `/api/v1/conversations?projectId=${p1.id}`)).json().items
    ).toHaveLength(1);
    expect(
      (await call(u.token, "GET", `/api/v1/conversations?projectId=${p2.id}`)).json().items
    ).toHaveLength(0);

    const moved = await call(u.token, "PATCH", `/api/v1/conversations/${conv.id}/project`, {
      projectId: p2.id,
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().conversation.projectId).toBe(p2.id);
    const cleared = await call(u.token, "PATCH", `/api/v1/conversations/${conv.id}/project`, {
      projectId: null,
    });
    expect(cleared.json().conversation.projectId).toBeNull();

    // Task created in a project conversation inherits the project.
    await call(u.token, "PATCH", `/api/v1/conversations/${conv.id}/project`, { projectId: p1.id });
    const t = await call(u.token, "POST", "/api/v1/tasks", {
      request:
        "Conduct deep competitive research comparing top 5 vector databases on latency benchmarks and licensing",
      teamKey: "research",
      conversationId: conv.id,
    });
    expect(t.statusCode).toBe(202);
    const task = t.json().task;
    expect(task.projectId).toBe(p1.id);
    expect(task.projectSlug).toBe("one");

    const taskMoved = await call(u.token, "PATCH", `/api/v1/tasks/${task.id}/project`, {
      projectId: p2.id,
    });
    expect(taskMoved.statusCode).toBe(200);
    expect(taskMoved.json().task.projectId).toBe(p2.id);
    expect(
      (await call(u.token, "GET", `/api/v1/projects/${p2.id}/tasks`)).json().items
    ).toHaveLength(1);
    expect(
      (await call(u.token, "GET", `/api/v1/tasks?projectId=${p1.id}`)).json().items
    ).toHaveLength(0);

    const assoc = await call(u.token, "POST", `/api/v1/projects/${p1.id}/resources`, {
      resourceType: "conversation",
      resourceId: conv.id,
    });
    expect(assoc.statusCode).toBe(200);
    expect(
      (await call(u.token, "GET", `/api/v1/projects/${p1.id}/conversations`)).json().items
    ).toHaveLength(1);

    // Deleting a project detaches (does not delete) its resources.
    await call(u.token, "DELETE", `/api/v1/projects/${p2.id}`);
    const after = await call(u.token, "GET", `/api/v1/tasks/${task.id}`);
    expect(after.statusCode).toBe(200);
    expect(after.json().task?.projectId ?? after.json().projectId ?? null).toBeNull();
  });
});
