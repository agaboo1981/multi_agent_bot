import {
  Prisma,
  type PrismaClient,
  type Project,
  type ProjectContext,
  type ProjectDecision,
} from "@prisma/client";
import { AppError } from "../../shared/errors.js";
import { containsSensitiveCredential, redactSensitiveText } from "../../shared/secret-guard.js";
import type { AuthContext } from "../auth/auth.guard.js";
import type {
  AssociateResourceInput,
  CreateProjectInput,
  ListProjectsQuery,
  PatchProjectContextInput,
  PatchProjectInput,
  ProjectResourcesQuery,
} from "./projects.schemas.js";

type Db = PrismaClient | Prisma.TransactionClient;

export function slugify(input: string): string {
  const s = input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
  return s.length >= 2 ? s : `project-${Math.random().toString(36).slice(2, 8)}`;
}

export function serializeProject(p: Project) {
  return {
    id: p.id,
    workspaceId: p.workspaceId,
    ownerUserId: p.ownerUserId,
    slug: p.slug,
    name: p.name,
    description: p.description,
    status: p.status,
    instructions: p.instructions,
    archivedAt: p.archivedAt?.toISOString() ?? null,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export function serializeDecision(d: ProjectDecision) {
  return {
    id: d.id,
    projectId: d.projectId,
    title: d.title,
    decision: d.decision,
    rationale: d.rationale,
    status: d.status,
    supersededById: d.supersededById,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}

export function serializeProjectContext(c: ProjectContext | null) {
  return {
    objectives: c?.objectives ?? null,
    background: c?.background ?? null,
    constraints: c?.constraints ?? null,
    requirements: c?.requirements ?? null,
    workingInstructions: c?.workingInstructions ?? null,
    milestones: (c?.milestonesJson as unknown[]) ?? [],
    version: c?.version ?? 0,
    updatedAt: c?.updatedAt.toISOString() ?? null,
  };
}

function rejectSecrets(fields: Array<[string, unknown]>): void {
  for (const [label, value] of fields) {
    if (value === undefined || value === null) continue;
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (containsSensitiveCredential(text)) {
      throw new AppError(
        400,
        "sensitive_credential_rejected",
        `Project ${label} must not contain raw credentials or secrets.`
      );
    }
  }
}

/**
 * Loads a project the caller is allowed to use: same workspace, owned by the caller,
 * not deleted. Foreign / missing projects are indistinguishable (404).
 */
export async function requireOwnedProject(
  db: Db,
  auth: Pick<AuthContext, "userId" | "workspaceId">,
  projectId: string,
  options: { allowArchived?: boolean } = {}
): Promise<Project> {
  const project = await db.project.findFirst({
    where: {
      id: projectId,
      workspaceId: auth.workspaceId,
      ownerUserId: auth.userId,
      deletedAt: null,
    },
  });
  if (!project) {
    throw new AppError(404, "project_not_found", "Project not found.");
  }
  if (!options.allowArchived && project.status === "archived") {
    throw new AppError(409, "project_archived", "Project is archived.");
  }
  return project;
}

async function uniqueSlug(db: Db, workspaceId: string, base: string, excludeId?: string) {
  let candidate = base;
  for (let i = 2; i < 200; i++) {
    const clash = await db.project.findFirst({
      where: { workspaceId, slug: candidate, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
    if (!clash) return candidate;
    candidate = `${base.slice(0, 110)}-${i}`;
  }
  throw new AppError(409, "slug_conflict", "Could not allocate a unique project slug.");
}

export async function createProject(
  prisma: PrismaClient,
  auth: AuthContext,
  input: CreateProjectInput
) {
  rejectSecrets([
    ["name", input.name],
    ["description", input.description],
    ["instructions", input.instructions],
    ["objectives", input.objectives],
    ["background", input.background],
    ["constraints", input.constraints],
    ["requirements", input.requirements],
    ["workingInstructions", input.workingInstructions],
  ]);

  if (input.slug) {
    const clash = await prisma.project.findFirst({
      where: { workspaceId: auth.workspaceId, slug: input.slug },
      select: { id: true },
    });
    if (clash) throw new AppError(409, "slug_conflict", "Project slug already in use.");
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const slug = input.slug ?? (await uniqueSlug(prisma, auth.workspaceId, slugify(input.name)));
    try {
      const project = await prisma.project.create({
        data: {
          workspaceId: auth.workspaceId,
          ownerUserId: auth.userId,
          slug,
          name: input.name,
          description: input.description ?? null,
          instructions: input.instructions ?? null,
          status: input.status,
          context: {
            create: {
              workspaceId: auth.workspaceId,
              userId: auth.userId,
              objectives: input.objectives ?? null,
              background: input.background ?? null,
              constraints: input.constraints ?? null,
              requirements: input.requirements ?? null,
              workingInstructions: input.workingInstructions ?? null,
              updatedByUserId: auth.userId,
            },
          },
        },
        include: { context: true },
      });
      return { project: serializeProject(project), context: serializeProjectContext(project.context) };
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002" &&
        !input.slug
      ) {
        continue;
      }
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw new AppError(409, "slug_conflict", "Project slug already in use.");
      }
      throw err;
    }
  }
  throw new AppError(409, "slug_conflict", "Could not allocate a unique project slug.");
}

export async function listProjects(
  prisma: PrismaClient,
  auth: AuthContext,
  query: ListProjectsQuery
) {
  const where: Prisma.ProjectWhereInput = {
    workspaceId: auth.workspaceId,
    ownerUserId: auth.userId,
    deletedAt: null,
    ...(query.status
      ? { status: query.status }
      : query.includeArchived
        ? {}
        : { status: { not: "archived" } }),
  };
  const [total, rows] = await Promise.all([
    prisma.project.count({ where }),
    prisma.project.findMany({
      where,
      orderBy: [{ updatedAt: "desc" }],
      skip: query.offset,
      take: query.limit,
    }),
  ]);
  return {
    items: rows.map(serializeProject),
    pagination: {
      total,
      limit: query.limit,
      offset: query.offset,
      hasMore: query.offset + rows.length < total,
    },
  };
}

export async function getProject(prisma: PrismaClient, auth: AuthContext, projectId: string) {
  const project = await requireOwnedProject(prisma, auth, projectId, { allowArchived: true });
  const [conversations, tasks, files] = await Promise.all([
    prisma.conversation.count({
      where: { projectId, workspaceId: auth.workspaceId, userId: auth.userId, archivedAt: null },
    }),
    prisma.specialistTask.count({
      where: { projectId, workspaceId: auth.workspaceId, userId: auth.userId },
    }),
    prisma.workspaceFile.count({
      where: {
        projectId,
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        deletedAt: null,
        status: { notIn: ["deleting", "deleted", "pending_upload"] },
      },
    }),
  ]);
  return {
    project: serializeProject(project),
    counts: { conversations, tasks, files },
  };
}

export async function patchProject(
  prisma: PrismaClient,
  auth: AuthContext,
  projectId: string,
  input: PatchProjectInput
) {
  const existing = await requireOwnedProject(prisma, auth, projectId, { allowArchived: true });
  rejectSecrets([
    ["name", input.name],
    ["description", input.description],
    ["instructions", input.instructions],
  ]);

  if (input.slug && input.slug !== existing.slug) {
    const clash = await prisma.project.findFirst({
      where: { workspaceId: auth.workspaceId, slug: input.slug, id: { not: projectId } },
      select: { id: true },
    });
    if (clash) throw new AppError(409, "slug_conflict", "Project slug already in use.");
  }

  const data: Prisma.ProjectUpdateInput = {};
  if (input.name !== undefined) data.name = input.name;
  if (input.slug !== undefined) data.slug = input.slug;
  if (input.description !== undefined) data.description = input.description;
  if (input.instructions !== undefined) data.instructions = input.instructions;
  if (input.status !== undefined && input.status !== existing.status) {
    data.status = input.status;
    if (input.status === "archived") {
      data.previousStatus = existing.status === "archived" ? existing.previousStatus : existing.status;
      data.archivedAt = new Date();
    } else {
      data.previousStatus = null;
      data.archivedAt = null;
    }
  }
  try {
    const updated = await prisma.project.update({ where: { id: projectId }, data });
    return { project: serializeProject(updated) };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError(409, "slug_conflict", "Project slug already in use.");
    }
    throw err;
  }
}

export async function archiveProject(prisma: PrismaClient, auth: AuthContext, projectId: string) {
  return patchProject(prisma, auth, projectId, { status: "archived" });
}

export async function restoreProject(prisma: PrismaClient, auth: AuthContext, projectId: string) {
  const existing = await requireOwnedProject(prisma, auth, projectId, { allowArchived: true });
  if (existing.status !== "archived") {
    return { project: serializeProject(existing) };
  }
  return patchProject(prisma, auth, projectId, { status: existing.previousStatus ?? "active" });
}

/** Soft delete. Detaches conversations, tasks and files (they remain with the user). */
export async function deleteProject(prisma: PrismaClient, auth: AuthContext, projectId: string) {
  await requireOwnedProject(prisma, auth, projectId, { allowArchived: true });
  await prisma.$transaction([
    prisma.conversation.updateMany({ where: { projectId }, data: { projectId: null } }),
    prisma.specialistTask.updateMany({ where: { projectId }, data: { projectId: null } }),
    prisma.workspaceFile.updateMany({ where: { projectId }, data: { projectId: null } }),
    prisma.project.update({
      where: { id: projectId },
      data: { deletedAt: new Date(), status: "archived", archivedAt: new Date() },
    }),
  ]);
  return { deleted: true };
}

export async function getProjectContext(
  prisma: PrismaClient,
  auth: AuthContext,
  projectId: string,
  includeHistory = false
) {
  await requireOwnedProject(prisma, auth, projectId, { allowArchived: true });
  const [context, decisions] = await Promise.all([
    prisma.projectContext.findUnique({ where: { projectId } }),
    prisma.projectDecision.findMany({
      where: { projectId, ...(includeHistory ? {} : { status: "active" }) },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
  ]);
  return {
    context: serializeProjectContext(context),
    decisions: decisions.map(serializeDecision),
  };
}

function normalizeMilestones(items: NonNullable<PatchProjectContextInput["milestones"]>) {
  return items.map((m, i) =>
    typeof m === "string"
      ? { id: `m${i + 1}`, title: m, status: "pending", dueDate: null, notes: null }
      : {
          id: m.id ?? `m${i + 1}`,
          title: m.title,
          status: m.status,
          dueDate: m.dueDate ?? null,
          notes: m.notes ?? null,
        }
  );
}

export async function patchProjectContext(
  prisma: PrismaClient,
  auth: AuthContext,
  projectId: string,
  input: PatchProjectContextInput
) {
  await requireOwnedProject(prisma, auth, projectId);

  const newDecisions = [
    ...(input.addDecision ? [input.addDecision] : []),
    ...(input.decisions ?? []),
  ];
  rejectSecrets([
    ["objectives", input.objectives],
    ["background", input.background],
    ["constraints", input.constraints],
    ["requirements", input.requirements],
    ["workingInstructions", input.workingInstructions],
    ["milestones", input.milestones],
    ["decisions", newDecisions],
    ["decision", input.supersedeDecision],
  ]);

  await prisma.$transaction(async (tx) => {
    const data: Prisma.ProjectContextUpdateInput = { version: { increment: 1 } };
    if (input.objectives !== undefined) data.objectives = input.objectives;
    if (input.background !== undefined) data.background = input.background;
    if (input.constraints !== undefined) data.constraints = input.constraints;
    if (input.requirements !== undefined) data.requirements = input.requirements;
    if (input.workingInstructions !== undefined) data.workingInstructions = input.workingInstructions;
    if (input.milestones !== undefined) {
      data.milestonesJson = normalizeMilestones(input.milestones) as unknown as Prisma.InputJsonValue;
    }
    data.updatedByUser = { connect: { id: auth.userId } };

    await tx.projectContext.upsert({
      where: { projectId },
      update: data,
      create: {
        projectId,
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        objectives: input.objectives ?? null,
        background: input.background ?? null,
        constraints: input.constraints ?? null,
        requirements: input.requirements ?? null,
        workingInstructions: input.workingInstructions ?? null,
        milestonesJson: (input.milestones
          ? normalizeMilestones(input.milestones)
          : []) as unknown as Prisma.InputJsonValue,
        updatedByUserId: auth.userId,
      },
    });

    for (const d of newDecisions) {
      const created = await tx.projectDecision.create({
        data: {
          projectId,
          workspaceId: auth.workspaceId,
          userId: auth.userId,
          title: d.title,
          decision: d.decision,
          rationale: d.rationale ?? null,
        },
      });
      if (d.supersedesDecisionId) {
        await supersede(tx, projectId, d.supersedesDecisionId, created.id);
      }
    }

    if (input.supersedeDecision) {
      const s = input.supersedeDecision;
      const created = await tx.projectDecision.create({
        data: {
          projectId,
          workspaceId: auth.workspaceId,
          userId: auth.userId,
          title: s.title,
          decision: s.decision,
          rationale: s.rationale ?? null,
        },
      });
      await supersede(tx, projectId, s.decisionId, created.id);
    }

    if (input.revokeDecisionIds && input.revokeDecisionIds.length > 0) {
      const res = await tx.projectDecision.updateMany({
        where: { id: { in: input.revokeDecisionIds }, projectId, status: "active" },
        data: { status: "revoked" },
      });
      if (res.count !== new Set(input.revokeDecisionIds).size) {
        throw new AppError(404, "decision_not_found", "Decision not found in this project.");
      }
    }
  });

  return getProjectContext(prisma, auth, projectId);
}

async function supersede(
  tx: Prisma.TransactionClient,
  projectId: string,
  oldId: string,
  newId: string
) {
  const res = await tx.projectDecision.updateMany({
    where: { id: oldId, projectId, status: "active" },
    data: { status: "superseded", supersededById: newId },
  });
  if (res.count !== 1) {
    throw new AppError(404, "decision_not_found", "Active decision not found in this project.");
  }
}

export async function listProjectConversations(
  prisma: PrismaClient,
  auth: AuthContext,
  projectId: string,
  query: ProjectResourcesQuery
) {
  await requireOwnedProject(prisma, auth, projectId, { allowArchived: true });
  const where = {
    projectId,
    workspaceId: auth.workspaceId,
    userId: auth.userId,
    archivedAt: null,
  };
  const [total, rows] = await Promise.all([
    prisma.conversation.count({ where }),
    prisma.conversation.findMany({
      where,
      orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
      skip: query.offset,
      take: query.limit,
    }),
  ]);
  return {
    items: rows.map((c) => ({
      id: c.id,
      projectId: c.projectId,
      title: c.title,
      createdAt: c.createdAt.toISOString(),
      lastMessageAt: c.lastMessageAt?.toISOString() ?? null,
    })),
    pagination: { total, limit: query.limit, offset: query.offset, hasMore: query.offset + rows.length < total },
  };
}

export async function listProjectTasks(
  prisma: PrismaClient,
  auth: AuthContext,
  projectId: string,
  query: ProjectResourcesQuery
) {
  await requireOwnedProject(prisma, auth, projectId, { allowArchived: true });
  const where = { projectId, workspaceId: auth.workspaceId, userId: auth.userId };
  const [total, rows] = await Promise.all([
    prisma.specialistTask.count({ where }),
    prisma.specialistTask.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: query.offset,
      take: query.limit,
    }),
  ]);
  return {
    items: rows.map((t) => ({
      id: t.id,
      projectId: t.projectId,
      teamKey: t.teamKey,
      status: t.status,
      objective: t.objective,
      createdAt: t.createdAt.toISOString(),
      completedAt: t.completedAt?.toISOString() ?? null,
    })),
    pagination: { total, limit: query.limit, offset: query.offset, hasMore: query.offset + rows.length < total },
  };
}

export async function associateResource(
  prisma: PrismaClient,
  auth: AuthContext,
  projectId: string,
  input: AssociateResourceInput
) {
  await requireOwnedProject(prisma, auth, projectId);
  const owned = { id: input.resourceId, userId: auth.userId, workspaceId: auth.workspaceId };
  let count = 0;
  if (input.resourceType === "conversation") {
    count = (
      await prisma.conversation.updateMany({
        where: { ...owned, archivedAt: null },
        data: { projectId },
      })
    ).count;
  } else if (input.resourceType === "task") {
    count = (await prisma.specialistTask.updateMany({ where: owned, data: { projectId } })).count;
  } else {
    count = (
      await prisma.workspaceFile.updateMany({
        where: { ...owned, deletedAt: null, status: { notIn: ["deleting", "deleted"] } },
        data: { projectId },
      })
    ).count;
  }
  if (count !== 1) {
    throw new AppError(404, "resource_not_found", "Resource not found.");
  }
  return { projectId, resourceType: input.resourceType, resourceId: input.resourceId };
}

// ------------------------------------------------------------------
// Context assembly for the AI engine (internal API)
// ------------------------------------------------------------------

const MAX_QUERY_TOKENS = 8;

function queryTokens(query?: string): string[] {
  if (!query) return [];
  return [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3)
    ),
  ].slice(0, MAX_QUERY_TOKENS);
}

function scoreText(haystack: string, tokens: string[]): number {
  if (tokens.length === 0) return 0;
  const h = haystack.toLowerCase();
  return tokens.reduce((n, t) => n + (h.includes(t) ? 1 : 0), 0);
}

function clip(text: string | null | undefined, max: number): string | null {
  if (!text) return null;
  const redacted = redactSensitiveText(text);
  return redacted.length > max ? `${redacted.slice(0, max)}…` : redacted;
}

export async function buildProjectContext(
  prisma: PrismaClient,
  scope: { userId: string; workspaceId: string; projectId: string; query?: string }
) {
  const project = await prisma.project.findFirst({
    where: {
      id: scope.projectId,
      workspaceId: scope.workspaceId,
      ownerUserId: scope.userId,
      deletedAt: null,
    },
  });
  if (!project) {
    throw new AppError(403, "forbidden", "Project is not accessible for this user and workspace.");
  }
  const tokens = queryTokens(scope.query);
  const owner = { projectId: project.id, workspaceId: scope.workspaceId, userId: scope.userId };

  const [context, decisions, conversations, tasks, files] = await Promise.all([
    prisma.projectContext.findUnique({ where: { projectId: project.id } }),
    prisma.projectDecision.findMany({
      where: { projectId: project.id, status: "active" },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
    prisma.conversation.findMany({
      where: { ...owner, archivedAt: null },
      orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
      take: 5,
      include: {
        messages: {
          where: { status: "completed" },
          orderBy: { createdAt: "desc" },
          take: 3,
          select: { role: true, content: true },
        },
      },
    }),
    prisma.specialistTask.findMany({
      where: owner,
      orderBy: { createdAt: "desc" },
      take: 5,
    }),
    prisma.workspaceFile.findMany({
      where: { ...owner, deletedAt: null, status: "processed" },
      orderBy: { createdAt: "desc" },
      take: 30,
    }),
  ]);

  const rankedFiles = files
    .map((f) => ({
      f,
      score: scoreText(`${f.originalFilename} ${f.extractedSummary ?? ""} ${f.extractedText ?? ""}`, tokens),
    }))
    .sort((a, b) => b.score - a.score || b.f.createdAt.getTime() - a.f.createdAt.getTime())
    .slice(0, 8);

  const ctx = serializeProjectContext(context);
  return {
    project: {
      id: project.id,
      slug: project.slug,
      name: project.name,
      description: clip(project.description, 1500),
      status: project.status,
      instructions: clip(project.instructions, 3000),
    },
    context: {
      objectives: clip(ctx.objectives, 2000),
      background: clip(ctx.background, 3000),
      constraints: clip(ctx.constraints, 2000),
      requirements: clip(ctx.requirements, 3000),
      workingInstructions: clip(ctx.workingInstructions, 3000),
      milestones: ctx.milestones,
    },
    decisions: decisions.map((d) => ({
      id: d.id,
      title: d.title,
      decision: clip(d.decision, 800),
      rationale: clip(d.rationale, 400),
      status: d.status,
      createdAt: d.createdAt.toISOString(),
    })),
    recentConversations: conversations.map((c) => ({
      id: c.id,
      title: c.title,
      lastMessageAt: c.lastMessageAt?.toISOString() ?? null,
      recentMessages: c.messages
        .slice()
        .reverse()
        .map((m) => ({ role: m.role, content: clip(m.content, 300) })),
    })),
    recentTasks: tasks.map((t) => ({
      id: t.id,
      teamKey: t.teamKey,
      status: t.status,
      title: clip(t.objective, 200),
      summary: clip(t.consolidatedResponse, 400),
      createdAt: t.createdAt.toISOString(),
    })),
    files: rankedFiles.map(({ f }) => ({
      id: f.id,
      filename: f.sanitizedFilename,
      status: f.status,
      mimeType: f.detectedMimeType ?? f.mimeType,
      summary: clip(f.extractedSummary, 600),
      excerpt: clip(f.extractedText, 1400),
    })),
  };
}
