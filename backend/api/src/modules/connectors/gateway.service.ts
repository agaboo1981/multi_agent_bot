import {
  Prisma,
  type ApprovalActionType,
  type ConnectorConnection,
  type ConnectorRiskLevel,
  type ConnectorTool,
  type ConnectorToolExecution,
  type PrismaClient,
} from "@prisma/client";
import { randomUUID } from "node:crypto";
import { AppError } from "../../shared/errors.js";
import {
  redactJsonDetails,
  redactSensitiveText,
} from "../../shared/secret-guard.js";
import type { AuthContext } from "../auth/auth.guard.js";
import {
  recordUnbilledUsageEvent,
  releaseUsageReservation,
  reserveUsageBudget,
  settleUsageReservation,
} from "../billing/usage.service.js";
import type { InternalExecuteToolInput } from "./connectors.schemas.js";
import type { ConnectorRuntimeOptions } from "./connectors.service.js";
import {
  loadFreshConnectionCredentials,
  loadRawConnectionCredentials,
  toMcpAuthConfig,
  toNativeCredentials,
} from "./credentials.service.js";
import { hashCanonicalJson } from "./crypto.service.js";
import {
  callMcpTool,
  McpClientError,
  type McpSessionState,
} from "./mcp/mcp.client.js";
import { managedProviderRegistry } from "./managed/managed-provider.registry.js";
import { getNativeProvider } from "./native/native.registry.js";
import { evaluatePermissionRules } from "./permissions.service.js";
import { assertValidToolInput } from "./schema-validator.js";

const DEFAULT_TOOL_RESERVE_UNITS = 5;
const MAX_RESULT_JSON_BYTES = 131_072; // 128 KiB
const MAX_RETRIES_READ_ONLY = 2;

const activeAbortControllers = new Map<string, AbortController>();
const rateLimitBuckets = new Map<string, number[]>();

export function clearGatewayRuntimeState(): void {
  activeAbortControllers.clear();
  rateLimitBuckets.clear();
}

export function serializeExecution(e: ConnectorToolExecution) {
  return {
    id: e.id,
    userId: e.userId,
    workspaceId: e.workspaceId,
    connectionId: e.connectionId,
    toolId: e.toolId,
    specialistTaskId: e.specialistTaskId,
    conversationId: e.conversationId,
    requestedByAgent: e.requestedByAgent,
    internalToolId: e.internalToolId,
    idempotencyKey: e.idempotencyKey,
    argumentsHash: e.argumentsHash,
    input: redactJsonDetails(e.redactedInputJson),
    status: e.status,
    riskLevel: e.riskLevel,
    approvalId: e.approvalId,
    attempts: e.attempts,
    providerCalls: e.providerCalls,
    durationMs: e.durationMs,
    output: e.resultJson !== null ? redactJsonDetails(e.resultJson) : null,
    truncated: e.resultTruncated,
    errorCode: e.errorCode,
    errorMessage: e.errorMessage ? redactSensitiveText(e.errorMessage) : null,
    providerCostMicroUsd: e.providerCostMicroUsd,
    billedUnits: e.billedUnits,
    cancelledAt: e.cancelledAt?.toISOString() ?? null,
    startedAt: e.startedAt?.toISOString() ?? null,
    completedAt: e.completedAt?.toISOString() ?? null,
    createdAt: e.createdAt.toISOString(),
  };
}

function mapRiskToApprovalActionType(
  risk: ConnectorRiskLevel,
  internalToolId: string
): ApprovalActionType {
  if (risk === "destructive") return "destructive_file_operation";
  if (
    internalToolId.includes("send_email") ||
    internalToolId.includes("post_message")
  ) {
    return "send_external_message";
  }
  return "resource_modification";
}

function checkRateLimit(connectionId: string, limitPerMinute: number): void {
  const now = Date.now();
  const windowStart = now - 60_000;
  const timestamps = (rateLimitBuckets.get(connectionId) ?? []).filter(
    (t) => t > windowStart
  );
  if (timestamps.length >= limitPerMinute) {
    rateLimitBuckets.set(connectionId, timestamps);
    throw new AppError(
      429,
      "connector_rate_limited",
      `Connector rate limit (${limitPerMinute}/min) exceeded.`
    );
  }
  timestamps.push(now);
  rateLimitBuckets.set(connectionId, timestamps);
}

function normalizeAndBoundOutput(rawOutput: unknown): {
  output: unknown;
  truncated: boolean;
} {
  const redacted = redactJsonDetails(rawOutput);
  const serialized = JSON.stringify(redacted) ?? "null";
  if (Buffer.byteLength(serialized, "utf8") <= MAX_RESULT_JSON_BYTES) {
    return { output: redacted, truncated: false };
  }
  const preview = serialized.slice(0, MAX_RESULT_JSON_BYTES - 1024);
  return {
    output: {
      truncated: true,
      preview,
      note: "Connector tool output exceeded size limit and was truncated.",
    },
    truncated: true,
  };
}

function isRetryableProviderError(err: unknown): boolean {
  if (err instanceof McpClientError) return err.retryable;
  if (err instanceof AppError) {
    return err.statusCode >= 502 || err.statusCode === 429 || err.code === "connector_timeout";
  }
  return false;
}

async function runProviderOnce(
  prisma: PrismaClient,
  conn: ConnectorConnection,
  tool: ConnectorTool,
  args: Record<string, unknown>,
  signal: AbortSignal,
  runtime: ConnectorRuntimeOptions
): Promise<{
  output: unknown;
  truncated: boolean;
  providerCostMicroUsd?: number;
}> {
  if (conn.category === "mcp") {
    if (!conn.mcpServerUrl) {
      throw new AppError(400, "invalid_mcp_config", "MCP server URL is missing.");
    }
    const creds = await loadRawConnectionCredentials(prisma, conn, runtime);
    const session: McpSessionState = {
      serverUrl: conn.mcpServerUrl,
      transport: conn.mcpTransport === "legacy_sse" ? "http_sse" : "streamable_http",
      protocolVersion:
        (conn.mcpProtocolVersion as McpSessionState["protocolVersion"]) || "2025-06-18",
      sessionId: conn.mcpSessionId,
      messageEndpointUrl:
        typeof (conn.configJson as Record<string, unknown>)?.messageEndpointUrl === "string"
          ? ((conn.configJson as Record<string, unknown>).messageEndpointUrl as string)
          : null,
      capabilities:
        conn.mcpCapabilitiesJson && typeof conn.mcpCapabilitiesJson === "object"
          ? (conn.mcpCapabilitiesJson as Record<string, unknown>)
          : {},
      serverInfo: null,
    };

    const res = await callMcpTool(
      {
        serverUrl: conn.mcpServerUrl,
        transport: conn.mcpTransport === "legacy_sse" ? "http_sse" : "streamable_http",
        auth: toMcpAuthConfig(creds),
        networkPolicy: runtime.networkPolicy,
      },
      tool.providerToolName,
      args,
      {
        session,
        signal,
        timeoutMs: runtime.networkPolicy?.timeoutMs ?? 15_000,
        onSessionRefreshed: async (next) => {
          await prisma.connectorConnection
            .update({
              where: { id: conn.id },
              data: {
                mcpSessionId: next.sessionId,
                mcpProtocolVersion: next.protocolVersion,
              },
            })
            .catch(() => undefined);
        },
      }
    );

    if (res.isError) {
      throw new AppError(
        502,
        "mcp_tool_returned_error",
        redactSensitiveText(res.text || "MCP tool returned an error response.")
      );
    }

    const bounded = normalizeAndBoundOutput(
      res.structuredContent !== undefined
        ? res.structuredContent
        : { text: res.text, content: res.content }
    );
    return {
      output: bounded.output,
      truncated: Boolean(res.truncated || bounded.truncated),
    };
  }

  if (conn.category === "managed") {
    const adapter = (runtime.managedProviders ?? managedProviderRegistry).requireConfigured(
      conn.managedProviderKey ?? conn.providerKey
    );
    const res = await adapter.executeTool({
      connectionId: conn.id,
      userId: conn.userId,
      workspaceId: conn.workspaceId,
      providerKey: conn.providerKey,
      externalConnectionId: conn.externalAccountId,
      config: conn.configJson as Record<string, unknown>,
      networkPolicy: runtime.networkPolicy,
      signal,
      providerToolName: tool.providerToolName,
      args,
      timeoutMs: runtime.networkPolicy?.timeoutMs ?? 15_000,
    });
    const bounded = normalizeAndBoundOutput(res.data);
    return {
      output: bounded.output,
      truncated: Boolean(res.truncated || bounded.truncated),
      providerCostMicroUsd: res.providerCostMicroUsd,
    };
  }

  const provider = getNativeProvider(conn.providerKey);
  if (!provider) {
    throw new AppError(404, "native_provider_not_found", "Native connector provider not found.");
  }

  const execCtxBase = {
    connectionId: conn.id,
    userId: conn.userId,
    workspaceId: conn.workspaceId,
    config: conn.configJson as Record<string, unknown>,
    networkPolicy: runtime.networkPolicy,
    signal,
    timeoutMs: runtime.networkPolicy?.timeoutMs ?? 15_000,
  };

  const creds = await loadFreshConnectionCredentials(prisma, conn, runtime);
  try {
    const res = await provider.executeTool(
      { ...execCtxBase, credentials: toNativeCredentials(creds) },
      tool.providerToolName,
      args
    );
    const bounded = normalizeAndBoundOutput(res.data);
    return {
      output: bounded.output,
      truncated: Boolean(res.truncated || bounded.truncated),
    };
  } catch (err) {
    if (
      err instanceof AppError &&
      err.statusCode === 401 &&
      conn.authType === "oauth2" &&
      creds.refreshToken
    ) {
      const refreshed = await loadFreshConnectionCredentials(prisma, conn, runtime, {
        forceRefresh: true,
      });
      if (tool.isIdempotent && tool.riskLevel === "read_only") {
        const retried = await provider.executeTool(
          { ...execCtxBase, credentials: toNativeCredentials(refreshed) },
          tool.providerToolName,
          args
        );
        const bounded = normalizeAndBoundOutput(retried.data);
        return {
          output: bounded.output,
          truncated: Boolean(retried.truncated || bounded.truncated),
        };
      }
      throw new AppError(
        401,
        "connector_unauthorized_refreshed",
        "Access token was invalid and has been refreshed; re-submit operation safely."
      );
    }
    if (err instanceof AppError && err.statusCode === 401) {
      await prisma.connectorConnection
        .update({
          where: { id: conn.id },
          data: {
            authStatus: "expired",
            connectionStatus: "degraded",
            lastErrorCode: err.code,
            lastErrorMessage: redactSensitiveText(err.message).slice(0, 400),
          },
        })
        .catch(() => undefined);
    }
    throw err;
  }
}

export async function executeConnectorTool(
  prisma: PrismaClient,
  scope: { userId: string; workspaceId: string },
  input: InternalExecuteToolInput,
  runtime: ConnectorRuntimeOptions = {}
) {
  const membership = await prisma.workspaceMembership.findFirst({
    where: {
      userId: scope.userId,
      workspaceId: scope.workspaceId,
      status: "active",
      user: { status: "active" },
    },
    select: { id: true },
  });
  if (!membership) {
    throw new AppError(403, "forbidden", "Active user workspace membership not found.");
  }

  if (input.taskId) {
    const task = await prisma.specialistTask.findFirst({
      where: {
        id: input.taskId,
        userId: scope.userId,
        workspaceId: scope.workspaceId,
      },
      select: { id: true },
    });
    if (!task) {
      throw new AppError(404, "task_not_found", "Specialist task not found.");
    }
  }

  if (input.conversationId) {
    const conv = await prisma.conversation.findFirst({
      where: {
        id: input.conversationId,
        userId: scope.userId,
        workspaceId: scope.workspaceId,
        archivedAt: null,
      },
      select: { id: true },
    });
    if (!conv) {
      throw new AppError(404, "conversation_not_found", "Conversation not found.");
    }
  }

  const tool = await prisma.connectorTool.findFirst({
    where: {
      internalToolId: input.internalToolId,
      workspaceId: scope.workspaceId,
      connection: {
        userId: scope.userId,
        workspaceId: scope.workspaceId,
      },
    },
    include: { connection: true },
  });

  if (!tool) {
    throw new AppError(404, "tool_not_found", "Connector tool not found.");
  }

  const conn = tool.connection;
  if (
    conn.connectionStatus === "disconnected" ||
    conn.connectionStatus === "revoked" ||
    conn.authStatus === "revoked"
  ) {
    throw new AppError(409, "connection_disconnected", "Connector connection is disconnected or revoked.");
  }
  if (!tool.isAvailable) {
    throw new AppError(409, "tool_unavailable", "Connector tool is currently unavailable.");
  }
  if (!tool.isEnabled) {
    throw new AppError(403, "tool_disabled", "Connector tool is not enabled.");
  }

  const rules = await prisma.connectorToolPermission.findMany({
    where: {
      userId: scope.userId,
      workspaceId: scope.workspaceId,
      connectionId: conn.id,
      revokedAt: null,
    },
  });

  const verdict = evaluatePermissionRules(rules, {
    tool,
    agentRole: input.agentRole,
    specialistTaskId: input.taskId,
  });
  if (!verdict.allowed) {
    throw new AppError(403, "tool_permission_denied", verdict.reason ?? "Tool execution denied.");
  }

  const validatedArgs = assertValidToolInput(
    (tool.inputSchemaJson ?? {}) as Record<string, unknown>,
    input.arguments
  );
  const argumentsHash = hashCanonicalJson(validatedArgs);
  const redactedInput = redactJsonDetails(validatedArgs) as Record<string, unknown>;
  const now = new Date();

  // Check idempotency early: deduplicates repeated completed runs without charging twice.
  let reusableExecution: ConnectorToolExecution | null = null;
  if (input.idempotencyKey) {
    const existing = await prisma.connectorToolExecution.findUnique({
      where: {
        userId_idempotencyKey: {
          userId: scope.userId,
          idempotencyKey: input.idempotencyKey,
        },
      },
    });
    if (existing) {
      if (
        existing.workspaceId !== scope.workspaceId ||
        existing.internalToolId !== tool.internalToolId ||
        existing.argumentsHash !== argumentsHash
      ) {
        throw new AppError(
          409,
          "idempotency_conflict",
          "Idempotency key was previously used with different tool or arguments."
        );
      }
      if (existing.status === "completed") {
        return {
          status: "completed" as const,
          executionId: existing.id,
          internalToolId: tool.internalToolId,
          untrusted: true,
          truncated: existing.resultTruncated,
          output: redactJsonDetails(existing.resultJson),
          deduplicated: true,
          approval: null,
          error: null,
        };
      }
      if (existing.status === "running" || existing.status === "pending") {
        throw new AppError(
          409,
          "execution_in_progress",
          "Tool execution with this idempotencyKey is currently in progress."
        );
      }
      if (existing.status === "waiting_for_approval") {
        reusableExecution = existing;
      }
    }
  }

  // Verify explicit approval (if provided) or locate matching approved request bound strictly to argumentsHash.
  let matchedApproval = null;
  if (input.approvalId) {
    const explicitApproval = await prisma.taskApproval.findFirst({
      where: {
        id: input.approvalId,
        userId: scope.userId,
        workspaceId: scope.workspaceId,
      },
    });
    if (!explicitApproval || explicitApproval.connectorToolId !== tool.id) {
      throw new AppError(404, "approval_not_found", "Matching connector approval not found.");
    }
    if (explicitApproval.argumentsHash !== argumentsHash) {
      throw new AppError(
        409,
        "approval_invalidated",
        "Tool arguments changed since approval was requested; fresh human approval is required."
      );
    }
    if ((explicitApproval.taskId ?? null) !== (input.taskId ?? null)) {
      throw new AppError(
        409,
        "approval_task_mismatch",
        "Approval belongs to a different task context."
      );
    }
    if (explicitApproval.status === "pending") {
      if (explicitApproval.expiresAt <= now) {
        throw new AppError(409, "approval_expired", "Approval request has expired.");
      }
      return {
        status: "waiting_for_approval" as const,
        executionId: reusableExecution?.id ?? explicitApproval.connectorExecutionId ?? randomUUID(),
        internalToolId: tool.internalToolId,
        untrusted: true,
        truncated: false,
        output: null,
        approval: {
          approvalId: explicitApproval.id,
          actionType: explicitApproval.actionType,
          riskLevel: tool.riskLevel,
          argumentsHash,
          title: explicitApproval.title,
          description: explicitApproval.description,
          expiresAt: explicitApproval.expiresAt.toISOString(),
        },
        error: null,
      };
    }
    if (explicitApproval.status !== "approved") {
      throw new AppError(
        409,
        `approval_${explicitApproval.status}`,
        `Approval has status '${explicitApproval.status}'.`
      );
    }
    if (explicitApproval.expiresAt <= now) {
      throw new AppError(409, "approval_expired", "Approval has expired.");
    }
    matchedApproval = explicitApproval;
  } else if (verdict.requiresApproval) {
    matchedApproval = await prisma.taskApproval.findFirst({
      where: {
        userId: scope.userId,
        workspaceId: scope.workspaceId,
        connectorToolId: tool.id,
        argumentsHash,
        ...(input.taskId ? { taskId: input.taskId } : { taskId: null }),
        status: "approved",
        expiresAt: { gt: now },
      },
      orderBy: [{ decidedAt: "desc" }],
    });

    if (!matchedApproval) {
      const existingPending = await prisma.taskApproval.findFirst({
        where: {
          userId: scope.userId,
          workspaceId: scope.workspaceId,
          connectorToolId: tool.id,
          argumentsHash,
          ...(input.taskId ? { taskId: input.taskId } : { taskId: null }),
          status: "pending",
          expiresAt: { gt: now },
        },
        orderBy: [{ createdAt: "desc" }],
      });

      if (existingPending) {
        const execId =
          reusableExecution?.id ?? existingPending.connectorExecutionId ?? randomUUID();
        return {
          status: "waiting_for_approval" as const,
          executionId: execId,
          internalToolId: tool.internalToolId,
          untrusted: true,
          truncated: false,
          output: null,
          approval: {
            approvalId: existingPending.id,
            actionType: existingPending.actionType,
            riskLevel: tool.riskLevel,
            argumentsHash,
            title: existingPending.title,
            description: existingPending.description,
            expiresAt: existingPending.expiresAt.toISOString(),
          },
          error: null,
        };
      }

      const executionId = reusableExecution?.id ?? randomUUID();
      const approvalId = randomUUID();
      const actionType = mapRiskToApprovalActionType(tool.riskLevel, tool.internalToolId);
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const title = `Approve ${conn.name}: ${tool.name}`.slice(0, 200);
      const description = redactSensitiveText(
        `Agent '${input.agentRole}' requested '${tool.internalToolId}' with arguments ${JSON.stringify(redactedInput)}`
      );

      await prisma.$transaction(async (tx) => {
        if (reusableExecution) {
          await tx.connectorToolExecution.update({
            where: { id: reusableExecution.id },
            data: { status: "waiting_for_approval", approvalId },
          });
        } else {
          await tx.connectorToolExecution.create({
            data: {
              id: executionId,
              userId: scope.userId,
              workspaceId: scope.workspaceId,
              connectionId: conn.id,
              toolId: tool.id,
              specialistTaskId: input.taskId ?? null,
              conversationId: input.conversationId ?? null,
              requestedByAgent: input.agentRole,
              internalToolId: tool.internalToolId,
              idempotencyKey: input.idempotencyKey ?? null,
              argumentsHash,
              redactedInputJson: redactedInput as object,
              status: "waiting_for_approval",
              riskLevel: tool.riskLevel,
              approvalId: null,
            },
          });
        }

        await tx.taskApproval.create({
          data: {
            id: approvalId,
            taskId: input.taskId ?? null,
            userId: scope.userId,
            workspaceId: scope.workspaceId,
            connectorConnectionId: conn.id,
            connectorToolId: tool.id,
            connectorExecutionId: executionId,
            argumentsHash,
            actionType,
            requestedByAgent: input.agentRole,
            title,
            description,
            actionPayloadJson: {
              internalToolId: tool.internalToolId,
              arguments: redactedInput,
              argumentsHash,
              riskLevel: tool.riskLevel,
            } as object,
            status: "pending",
            expiresAt,
          },
        });

        await tx.connectorToolExecution.update({
          where: { id: executionId },
          data: { approvalId },
        });
      });

      return {
        status: "waiting_for_approval" as const,
        executionId,
        internalToolId: tool.internalToolId,
        untrusted: true,
        truncated: false,
        output: null,
        approval: {
          approvalId,
          actionType,
          riskLevel: tool.riskLevel,
          argumentsHash,
          title,
          description,
          expiresAt: expiresAt.toISOString(),
        },
        error: null,
      };
    }
  }

  // Enforce per-connection rate limit before allocating budget & invoking external API.
  checkRateLimit(conn.id, conn.rateLimitPerMinute);

  const executionId = reusableExecution?.id ?? randomUUID();
  const startedAt = new Date();
  let reservationId: string | null = null;

  if (reusableExecution) {
    const claimed = await prisma.connectorToolExecution.updateMany({
      where: { id: reusableExecution.id, status: "waiting_for_approval" },
      data: {
        status: "running",
        approvalId: matchedApproval?.id ?? reusableExecution.approvalId,
        startedAt,
      },
    });
    if (claimed.count === 0) {
      throw new AppError(409, "execution_conflict", "Execution state changed concurrently.");
    }
  } else {
    await prisma.connectorToolExecution.create({
      data: {
        id: executionId,
        userId: scope.userId,
        workspaceId: scope.workspaceId,
        connectionId: conn.id,
        toolId: tool.id,
        specialistTaskId: input.taskId ?? null,
        conversationId: input.conversationId ?? null,
        requestedByAgent: input.agentRole,
        internalToolId: tool.internalToolId,
        idempotencyKey: input.idempotencyKey ?? null,
        argumentsHash,
        redactedInputJson: redactedInput as object,
        status: "running",
        riskLevel: tool.riskLevel,
        approvalId: matchedApproval?.id ?? null,
        startedAt,
      },
    });
  }

  const controller = new AbortController();
  activeAbortControllers.set(executionId, controller);

  try {
    const reserved = await reserveUsageBudget(prisma, {
      userId: scope.userId,
      workspaceId: scope.workspaceId,
      referenceType: "connector_tool",
      referenceId: executionId,
      idempotencyKey: `conn_res_${executionId}`,
      estimatedUnits: DEFAULT_TOOL_RESERVE_UNITS,
      metadata: {
        internalToolId: tool.internalToolId,
        connectionId: conn.id,
      },
    });
    reservationId = reserved.reservation.id;
    await prisma.connectorToolExecution.update({
      where: { id: executionId },
      data: { usageReservationId: reservationId },
    });
  } catch (err) {
    activeAbortControllers.delete(executionId);
    const code = err instanceof AppError ? err.code : "usage_reservation_failed";
    const msg =
      err instanceof Error ? redactSensitiveText(err.message).slice(0, 400) : "Usage limit reached.";
    await prisma.connectorToolExecution.update({
      where: { id: executionId },
      data: {
        status: "failed",
        errorCode: code,
        errorMessage: msg,
        completedAt: new Date(),
      },
    });
    throw err;
  }

  const allowRetries = tool.isIdempotent && tool.riskLevel === "read_only";
  const maxAttempts = allowRetries ? MAX_RETRIES_READ_ONLY : 1;
  let attempts = 0;
  let providerCalls = 0;

  try {
    let lastError: unknown = null;
    while (attempts < maxAttempts) {
      if (controller.signal.aborted) {
        throw new AppError(499, "execution_cancelled", "Tool execution cancelled.");
      }
      attempts++;
      providerCalls++;
      try {
        const result = await runProviderOnce(
          prisma,
          conn,
          tool,
          validatedArgs,
          controller.signal,
          runtime
        );
        const completedAt = new Date();
        const durationMs = Math.max(0, completedAt.getTime() - startedAt.getTime());

        const settled = await settleUsageReservation(prisma, {
          reservationId: reservationId!,
          usage: {
            billableToolCalls: 1,
            durationMs,
            provider: conn.providerKey,
            model: tool.internalToolId,
            ...(result.providerCostMicroUsd !== undefined
              ? { reportedCostUsd: result.providerCostMicroUsd / 1_000_000 }
              : {}),
          },
          conversationId: input.conversationId ?? null,
          specialistTaskId: input.taskId ?? null,
          metadata: {
            connectorExecutionId: executionId,
            connectionId: conn.id,
            internalToolId: tool.internalToolId,
            attempts,
            providerCalls,
            outcome: "completed",
          },
          now: completedAt,
        });

        const billedUnits = settled.reservation.settledTotalUnits ?? 0;
        await prisma.connectorToolExecution.update({
          where: { id: executionId },
          data: {
            status: "completed",
            attempts,
            providerCalls,
            durationMs,
            resultJson: result.output as object,
            resultTruncated: result.truncated,
            providerCostMicroUsd: result.providerCostMicroUsd ?? null,
            billedUnits,
            completedAt,
          },
        });

        return {
          status: "completed" as const,
          executionId,
          internalToolId: tool.internalToolId,
          untrusted: true,
          truncated: result.truncated,
          output: result.output,
          approval: null,
          error: null,
        };
      } catch (err) {
        lastError = err;
        if (
          attempts < maxAttempts &&
          !controller.signal.aborted &&
          isRetryableProviderError(err)
        ) {
          continue;
        }
        break;
      }
    }

    const completedAt = new Date();
    const durationMs = Math.max(0, completedAt.getTime() - startedAt.getTime());
    const cancelled =
      controller.signal.aborted ||
      (lastError instanceof AppError && lastError.code === "execution_cancelled");
    const errCode = cancelled
      ? "execution_cancelled"
      : lastError instanceof AppError
        ? lastError.code
        : "connector_execution_failed";
    const errMessage = redactSensitiveText(
      lastError instanceof Error ? lastError.message : "Connector tool execution failed."
    ).slice(0, 500);

    if (reservationId) {
      await releaseUsageReservation(
        prisma,
        reservationId,
        errCode,
        "released",
        completedAt
      ).catch(() => undefined);
    }

    if (providerCalls > 0) {
      await recordUnbilledUsageEvent(prisma, {
        userId: scope.userId,
        workspaceId: scope.workspaceId,
        conversationId: input.conversationId ?? null,
        specialistTaskId: input.taskId ?? null,
        resourceType: "tool_call",
        quantity: BigInt(providerCalls),
        unit: "calls",
        provider: conn.providerKey,
        model: tool.internalToolId,
        idempotencyKey: `conn_fail_${executionId}`,
        metadata: {
          connectorExecutionId: executionId,
          connectionId: conn.id,
          internalToolId: tool.internalToolId,
          attempts,
          providerCalls,
          durationMs,
          outcome: cancelled ? "cancelled" : "failed",
          errorCode: errCode,
        },
      }).catch(() => undefined);
    }

    await prisma.connectorToolExecution.update({
      where: { id: executionId },
      data: {
        status: cancelled ? "cancelled" : "failed",
        attempts,
        providerCalls,
        durationMs,
        errorCode: errCode,
        errorMessage: errMessage,
        ...(cancelled ? { cancelledAt: completedAt } : {}),
        completedAt,
      },
    });

    return {
      status: cancelled ? ("cancelled" as const) : ("failed" as const),
      executionId,
      internalToolId: tool.internalToolId,
      untrusted: true,
      truncated: false,
      output: null,
      approval: null,
      error: {
        code: errCode,
        message: errMessage,
        retryable: isRetryableProviderError(lastError),
      },
    };
  } finally {
    activeAbortControllers.delete(executionId);
  }
}

export async function cancelToolExecution(
  prisma: PrismaClient,
  auth: AuthContext,
  executionId: string
) {
  const existing = await prisma.connectorToolExecution.findFirst({
    where: {
      id: executionId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
    },
  });
  if (!existing) {
    throw new AppError(404, "execution_not_found", "Tool execution record not found.");
  }

  const controller = activeAbortControllers.get(executionId);
  if (controller) {
    controller.abort();
  }

  if (
    existing.status === "completed" ||
    existing.status === "failed" ||
    existing.status === "cancelled" ||
    existing.status === "rejected"
  ) {
    return { execution: serializeExecution(existing) };
  }

  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    await tx.connectorToolExecution.updateMany({
      where: {
        id: existing.id,
        status: { in: ["pending", "waiting_for_approval", "running"] },
      },
      data: {
        status: "cancelled",
        errorCode: "execution_cancelled",
        errorMessage: "Cancelled by user.",
        cancelledAt: now,
        completedAt: now,
      },
    });

    if (existing.approvalId) {
      await tx.taskApproval.updateMany({
        where: { id: existing.approvalId, status: "pending" },
        data: {
          status: "cancelled",
          decisionNote: "Execution cancelled by user.",
          decidedAt: now,
        },
      });
    }

    if (existing.usageReservationId) {
      await releaseUsageReservation(
        tx,
        existing.usageReservationId,
        "execution_cancelled",
        "released",
        now
      ).catch(() => undefined);
    }

    return tx.connectorToolExecution.findUniqueOrThrow({
      where: { id: existing.id },
    });
  });

  return { execution: serializeExecution(updated) };
}

export async function listToolExecutions(
  prisma: PrismaClient,
  auth: AuthContext,
  query: {
    connectionId?: string;
    toolId?: string;
    taskId?: string;
    status?: ConnectorToolExecution["status"];
    limit: number;
    offset: number;
  }
) {
  const where: Prisma.ConnectorToolExecutionWhereInput = {
    userId: auth.userId,
    workspaceId: auth.workspaceId,
    ...(query.connectionId ? { connectionId: query.connectionId } : {}),
    ...(query.toolId ? { toolId: query.toolId } : {}),
    ...(query.taskId ? { specialistTaskId: query.taskId } : {}),
    ...(query.status ? { status: query.status } : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.connectorToolExecution.count({ where }),
    prisma.connectorToolExecution.findMany({
      where,
      orderBy: [{ createdAt: "desc" }],
      skip: query.offset,
      take: query.limit,
    }),
  ]);

  return {
    items: rows.map(serializeExecution),
    pagination: {
      total,
      limit: query.limit,
      offset: query.offset,
      hasMore: query.offset + rows.length < total,
    },
  };
}

export async function getToolExecutionDetail(
  prisma: PrismaClient,
  auth: AuthContext,
  executionId: string
) {
  const row = await prisma.connectorToolExecution.findFirst({
    where: {
      id: executionId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
    },
  });
  if (!row) {
    throw new AppError(404, "execution_not_found", "Tool execution record not found.");
  }
  return { execution: serializeExecution(row) };
}
