import type { PrismaClient, Workspace, WorkspaceMembership } from "@prisma/client";
import { AppError } from "../../shared/errors.js";
import { containsSensitiveCredential } from "../../shared/secret-guard.js";
import type { AuthContext } from "../auth/auth.guard.js";
import type {
  ListWorkspacesQuery,
  PatchWorkspaceInput,
} from "./workspaces.schemas.js";

export function serializeWorkspace(
  ws: Workspace,
  membership?: Pick<WorkspaceMembership, "role" | "status" | "permissionsJson"> | null
) {
  return {
    id: ws.id,
    slug: ws.slug,
    name: ws.name,
    description: ws.description,
    type: ws.type,
    settings: ws.settingsJson,
    ownerUserId: ws.ownerUserId,
    role: membership?.role ?? null,
    membershipStatus: membership?.status ?? null,
    archivedAt: ws.archivedAt ? ws.archivedAt.toISOString() : null,
    createdAt: ws.createdAt.toISOString(),
    updatedAt: ws.updatedAt.toISOString(),
  };
}

export async function requireActiveWorkspaceMembership(
  prisma: PrismaClient,
  userId: string,
  workspaceId: string
) {
  const membership = await prisma.workspaceMembership.findFirst({
    where: {
      userId,
      workspaceId,
      status: "active",
    },
    include: {
      workspace: true,
    },
  });

  if (!membership) {
    throw new AppError(403, "forbidden", "Active workspace membership not found.");
  }

  return membership;
}

export async function getCurrentWorkspace(prisma: PrismaClient, auth: AuthContext) {
  const membership = await requireActiveWorkspaceMembership(
    prisma,
    auth.userId,
    auth.workspaceId
  );

  return {
    workspace: serializeWorkspace(membership.workspace, membership),
  };
}

export async function listWorkspaces(
  prisma: PrismaClient,
  auth: AuthContext,
  query: ListWorkspacesQuery
) {
  const where = {
    userId: auth.userId,
    status: "active",
    ...(query.includeArchived ? {} : { workspace: { archivedAt: null } }),
  };

  const [total, memberships] = await Promise.all([
    prisma.workspaceMembership.count({ where }),
    prisma.workspaceMembership.findMany({
      where,
      include: { workspace: true },
      orderBy: { createdAt: "asc" },
      skip: query.offset,
      take: query.limit,
    }),
  ]);

  return {
    items: memberships.map((m) => serializeWorkspace(m.workspace, m)),
    pagination: {
      total,
      limit: query.limit,
      offset: query.offset,
      hasMore: query.offset + memberships.length < total,
    },
  };
}

export async function getWorkspaceById(
  prisma: PrismaClient,
  auth: AuthContext,
  workspaceId: string
) {
  const membership = await requireActiveWorkspaceMembership(
    prisma,
    auth.userId,
    workspaceId
  );

  return {
    workspace: serializeWorkspace(membership.workspace, membership),
  };
}

export async function updateWorkspace(
  prisma: PrismaClient,
  auth: AuthContext,
  workspaceId: string,
  input: PatchWorkspaceInput
) {
  const membership = await requireActiveWorkspaceMembership(
    prisma,
    auth.userId,
    workspaceId
  );

  if (membership.role !== "owner" && membership.role !== "admin") {
    throw new AppError(
      403,
      "forbidden",
      "Only workspace owners or admins can update workspace settings."
    );
  }

  if (input.name !== undefined && containsSensitiveCredential(input.name)) {
    throw new AppError(
      400,
      "sensitive_credential_rejected",
      "Workspace name must not contain sensitive credentials."
    );
  }
  if (input.description && containsSensitiveCredential(input.description)) {
    throw new AppError(
      400,
      "sensitive_credential_rejected",
      "Workspace description must not contain sensitive credentials."
    );
  }

  const incomingSettings = input.settings ?? input.settingsJson;
  if (
    incomingSettings !== undefined &&
    containsSensitiveCredential(JSON.stringify(incomingSettings))
  ) {
    throw new AppError(
      400,
      "sensitive_credential_rejected",
      "Workspace settings must not contain raw credentials."
    );
  }

  const existingSettings =
    membership.workspace.settingsJson &&
    typeof membership.workspace.settingsJson === "object" &&
    !Array.isArray(membership.workspace.settingsJson)
      ? (membership.workspace.settingsJson as Record<string, unknown>)
      : {};

  const nextSettings =
    incomingSettings !== undefined
      ? { ...existingSettings, ...incomingSettings }
      : undefined;

  const updated = await prisma.workspace.update({
    where: { id: workspaceId },
    data: {
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.description !== undefined
        ? { description: input.description === null ? null : input.description.trim() || null }
        : {}),
      ...(nextSettings !== undefined ? { settingsJson: nextSettings as object } : {}),
    },
  });

  return {
    workspace: serializeWorkspace(updated, membership),
  };
}
