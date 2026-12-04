import type {
  ConnectorConnection,
  ConnectorTool,
  ConnectorToolPermission,
  PrismaClient,
} from "@prisma/client";
import { AppError } from "../../shared/errors.js";
import type { AuthContext } from "../auth/auth.guard.js";
import type { CreatePermissionInput } from "./connectors.schemas.js";

export function serializePermission(p: ConnectorToolPermission) {
  return {
    id: p.id,
    workspaceId: p.workspaceId,
    userId: p.userId,
    connectionId: p.connectionId,
    toolId: p.toolId,
    agentRole: p.agentRole,
    specialistTaskId: p.specialistTaskId,
    effect: p.effect,
    accessMode: p.accessMode,
    requireApproval: p.requireApproval,
    revokedAt: p.revokedAt?.toISOString() ?? null,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export interface PermissionEvaluation {
  allowed: boolean;
  reason?: string;
  requiresApproval: boolean;
  accessMode: "read_only" | "read_write";
}

function defaultRequiresApproval(tool: ConnectorTool): boolean {
  if (tool.requiresApprovalOverride !== null && tool.requiresApprovalOverride !== undefined) {
    return tool.requiresApprovalOverride;
  }
  return tool.riskLevel === "consequential_write" || tool.riskLevel === "destructive";
}

function ruleMatches(
  rule: ConnectorToolPermission,
  toolId: string,
  agentRole: string,
  specialistTaskId?: string | null
): boolean {
  if (rule.revokedAt !== null) return false;
  const toolMatches = rule.toolId === null || rule.toolId === toolId;
  if (!toolMatches) return false;

  const taskMatches =
    rule.specialistTaskId === null ||
    (specialistTaskId !== null &&
      specialistTaskId !== undefined &&
      rule.specialistTaskId === specialistTaskId);
  if (!taskMatches) return false;

  const roleMatches =
    rule.agentRole === null || rule.agentRole === "*" || rule.agentRole === agentRole;
  return roleMatches;
}

export function evaluatePermissionRules(
  rules: ConnectorToolPermission[],
  params: {
    tool: ConnectorTool;
    agentRole: string;
    specialistTaskId?: string | null;
  }
): PermissionEvaluation {
  const matching = rules.filter((r) =>
    ruleMatches(r, params.tool.id, params.agentRole, params.specialistTaskId)
  );

  if (matching.length === 0) {
    return {
      allowed: false,
      reason: `Agent '${params.agentRole}' does not have explicit permission for tool '${params.tool.internalToolId}'.`,
      requiresApproval: true,
      accessMode: "read_only",
    };
  }

  if (matching.some((r) => r.effect === "deny")) {
    return {
      allowed: false,
      reason: `Tool '${params.tool.internalToolId}' is explicitly denied for '${params.agentRole}'.`,
      requiresApproval: true,
      accessMode: "read_only",
    };
  }

  const allows = matching.filter((r) => r.effect === "allow");
  if (allows.length === 0) {
    return {
      allowed: false,
      reason: "No active allow permission found.",
      requiresApproval: true,
      accessMode: "read_only",
    };
  }

  // Prefer the most specific rules (tool-specific or task-specific) when determining write capability.
  allows.sort((a, b) => {
    const score = (x: ConnectorToolPermission) =>
      (x.toolId ? 4 : 0) +
      (x.specialistTaskId ? 2 : 0) +
      (x.agentRole && x.agentRole !== "*" ? 1 : 0);
    return score(b) - score(a);
  });

  const best = allows[0]!;
  const hasReadWrite = allows.some((r) => r.accessMode === "read_write");
  const accessMode: "read_only" | "read_write" =
    best.accessMode === "read_only" && best.toolId !== null
      ? "read_only"
      : hasReadWrite
        ? "read_write"
        : "read_only";

  if (accessMode === "read_only" && params.tool.riskLevel !== "read_only") {
    return {
      allowed: false,
      reason: `Tool '${params.tool.internalToolId}' (${params.tool.riskLevel}) is blocked by read_only permission.`,
      requiresApproval: true,
      accessMode: "read_only",
    };
  }

  const explicitRequireApproval = allows.some((r) => r.requireApproval === true);
  const explicitSkipLowRiskApproval =
    best.requireApproval === false && params.tool.riskLevel === "low_risk_write";

  const requiresApproval =
    explicitRequireApproval ||
    (defaultRequiresApproval(params.tool) && !explicitSkipLowRiskApproval);

  return {
    allowed: true,
    requiresApproval,
    accessMode,
  };
}

export async function createConnectorPermission(
  prisma: PrismaClient,
  auth: AuthContext,
  input: CreatePermissionInput
) {
  const conn = await prisma.connectorConnection.findFirst({
    where: {
      id: input.connectionId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
    },
  });
  if (!conn) {
    throw new AppError(404, "connection_not_found", "Connector connection not found.");
  }

  if (input.toolId) {
    const tool = await prisma.connectorTool.findFirst({
      where: {
        id: input.toolId,
        connectionId: conn.id,
        workspaceId: auth.workspaceId,
      },
    });
    if (!tool) {
      throw new AppError(404, "tool_not_found", "Connector tool not found for this connection.");
    }
  }

  if (input.specialistTaskId) {
    const task = await prisma.specialistTask.findFirst({
      where: {
        id: input.specialistTaskId,
        userId: auth.userId,
        workspaceId: auth.workspaceId,
      },
    });
    if (!task) {
      throw new AppError(404, "task_not_found", "Specialist task not found.");
    }
  }

  const permission = await prisma.connectorToolPermission.create({
    data: {
      workspaceId: auth.workspaceId,
      userId: auth.userId,
      connectionId: conn.id,
      toolId: input.toolId ?? null,
      agentRole: input.agentRole ?? null,
      specialistTaskId: input.specialistTaskId ?? null,
      effect: input.effect,
      accessMode: input.accessMode,
      requireApproval: input.requireApproval ?? null,
    },
  });

  return { permission: serializePermission(permission) };
}

export async function listConnectorPermissions(
  prisma: PrismaClient,
  auth: AuthContext,
  query: {
    connectionId?: string;
    toolId?: string;
    agentRole?: string;
    specialistTaskId?: string;
    includeRevoked?: boolean;
  }
) {
  const rows = await prisma.connectorToolPermission.findMany({
    where: {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      ...(query.connectionId ? { connectionId: query.connectionId } : {}),
      ...(query.toolId ? { toolId: query.toolId } : {}),
      ...(query.agentRole ? { agentRole: query.agentRole } : {}),
      ...(query.specialistTaskId ? { specialistTaskId: query.specialistTaskId } : {}),
      ...(query.includeRevoked ? {} : { revokedAt: null }),
    },
    orderBy: [{ createdAt: "desc" }],
  });

  return { items: rows.map(serializePermission) };
}

export async function revokeConnectorPermission(
  prisma: PrismaClient,
  auth: AuthContext,
  permissionId: string
) {
  const existing = await prisma.connectorToolPermission.findFirst({
    where: {
      id: permissionId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
    },
  });
  if (!existing) {
    throw new AppError(404, "permission_not_found", "Connector permission not found.");
  }

  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    const perm = await tx.connectorToolPermission.update({
      where: { id: existing.id },
      data: { revokedAt: existing.revokedAt ?? now },
    });

    // Also cancel pending/unused approvals scoped to this connection or tool so stale grants cannot be reused.
    await tx.taskApproval.updateMany({
      where: {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        connectorConnectionId: existing.connectionId,
        ...(existing.toolId ? { connectorToolId: existing.toolId } : {}),
        status: "pending",
      },
      data: {
        status: "cancelled",
        decisionNote: "Connector permission revoked.",
        decidedAt: now,
      },
    });

    await tx.connectorToolExecution.updateMany({
      where: {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        connectionId: existing.connectionId,
        ...(existing.toolId ? { toolId: existing.toolId } : {}),
        status: "waiting_for_approval",
      },
      data: {
        status: "cancelled",
        errorCode: "permission_revoked",
        errorMessage: "Pending approval cancelled because connector permission was revoked.",
        cancelledAt: now,
        completedAt: now,
      },
    });

    return perm;
  });

  return { permission: serializePermission(updated) };
}

export async function listAuthorizedToolsForAgent(
  prisma: PrismaClient,
  scope: {
    userId: string;
    workspaceId: string;
    agentRole: string;
    taskId?: string | null;
  }
) {
  const [connections, rules] = await Promise.all([
    prisma.connectorConnection.findMany({
      where: {
        userId: scope.userId,
        workspaceId: scope.workspaceId,
        connectionStatus: { in: ["connected", "degraded"] },
        authStatus: "authenticated",
        disconnectedAt: null,
        revokedAt: null,
      },
      include: {
        tools: {
          where: {
            isEnabled: true,
            isAvailable: true,
          },
          orderBy: { name: "asc" },
        },
      },
    }),
    prisma.connectorToolPermission.findMany({
      where: {
        userId: scope.userId,
        workspaceId: scope.workspaceId,
        revokedAt: null,
      },
    }),
  ]);

  const rulesByConnection = new Map<string, ConnectorToolPermission[]>();
  for (const r of rules) {
    const arr = rulesByConnection.get(r.connectionId) ?? [];
    arr.push(r);
    rulesByConnection.set(r.connectionId, arr);
  }

  const authorized: Array<{
    internalToolId: string;
    connectionId: string;
    providerKey: string;
    category: ConnectorConnection["category"];
    name: string;
    description: string;
    inputSchema: unknown;
    riskLevel: ConnectorTool["riskLevel"];
    requiresApproval: boolean;
    isUntrustedMetadata: boolean;
  }> = [];

  for (const conn of connections) {
    const connRules = rulesByConnection.get(conn.id) ?? [];
    if (connRules.length === 0) continue;

    for (const tool of conn.tools) {
      const verdict = evaluatePermissionRules(connRules, {
        tool,
        agentRole: scope.agentRole,
        specialistTaskId: scope.taskId,
      });
      if (!verdict.allowed) continue;

      authorized.push({
        internalToolId: tool.internalToolId,
        connectionId: conn.id,
        providerKey: conn.providerKey,
        category: conn.category,
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchemaJson,
        riskLevel: tool.riskLevel,
        requiresApproval: verdict.requiresApproval,
        isUntrustedMetadata: tool.isUntrustedMetadata,
      });
    }
  }

  return authorized;
}
