import {
  Prisma,
  type ApprovalActionType,
  type ApprovalStatus,
  type PrismaClient,
  type SpecialistTask,
  type SpecialistTaskStatus,
  type TaskApproval,
  type TaskEvent,
  type TaskOutputArtifact,
} from "@prisma/client";
import type { Queue } from "bullmq";
import { requireOwnedProject } from "../projects/projects.service.js";
import { AppError } from "../../shared/errors.js";
import { redactJsonDetails, redactSensitiveText } from "../../shared/secret-guard.js";
import type { AuthContext } from "../auth/auth.guard.js";
import { assertSpecialistTaskEntitlements } from "../billing/entitlements.service.js";
import {
  DEFAULT_SPECIALIST_TASK_RESERVE_UNITS,
  releaseUsageReservationByReference,
  reserveUsageBudget,
} from "../billing/usage.service.js";
import type { SpecialistTaskJobData } from "./task.queue.js";
import type { CreateTaskInput } from "./tasks.schemas.js";
import { getSpecialistTeam, type SpecialistTeamKey } from "./teams.catalog.js";
import {
  detectConsequentialAction,
  evaluateDelegationRequest,
} from "./twin-delegation.service.js";

export function serializeTask(task: SpecialistTask) {
  return {
    id: task.id,
    userId: task.userId,
    workspaceId: task.workspaceId,
    conversationId: task.conversationId,
    projectId: task.projectId,
    parentTaskId: task.parentTaskId,
    projectSlug: task.projectSlug,
    teamKey: task.teamKey,
    assignedAgentRole: task.assignedAgentRole,
    objective: task.objective,
    acceptanceCriteria: task.acceptanceCriteriaJson,
    contextRefs: redactJsonDetails(task.contextRefsJson),
    status: task.status,
    attempts: task.attempts,
    maxAttempts: task.maxAttempts,
    delegationDepth: task.delegationDepth,
    maxDelegationDepth: task.maxDelegationDepth,
    timeoutMs: task.timeoutMs,
    idempotencyKey: task.idempotencyKey,
    requiresApproval: task.requiresApproval,
    result: task.resultJson,
    consolidatedResponse: task.consolidatedResponse,
    errorCode: task.errorCode,
    errorMessage: task.errorMessage ? redactSensitiveText(task.errorMessage) : null,
    startedAt: task.startedAt?.toISOString() ?? null,
    completedAt: task.completedAt?.toISOString() ?? null,
    cancelledAt: task.cancelledAt?.toISOString() ?? null,
    durationMs: task.durationMs,
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
  };
}

export function serializeApproval(approval: TaskApproval) {
  return {
    id: approval.id,
    taskId: approval.taskId,
    userId: approval.userId,
    workspaceId: approval.workspaceId,
    connectorConnectionId: approval.connectorConnectionId,
    connectorToolId: approval.connectorToolId,
    connectorExecutionId: approval.connectorExecutionId,
    argumentsHash: approval.argumentsHash,
    actionType: approval.actionType,
    requestedByAgent: approval.requestedByAgent,
    title: approval.title,
    description: approval.description,
    actionPayload: redactJsonDetails(approval.actionPayloadJson),
    status: approval.status,
    decisionNote: approval.decisionNote ? redactSensitiveText(approval.decisionNote) : null,
    decidedByUserId: approval.decidedByUserId,
    expiresAt: approval.expiresAt.toISOString(),
    decidedAt: approval.decidedAt?.toISOString() ?? null,
    createdAt: approval.createdAt.toISOString(),
    updatedAt: approval.updatedAt.toISOString(),
  };
}

export function serializeTaskEvent(event: TaskEvent) {
  return {
    id: event.id,
    taskId: event.taskId,
    eventType: event.eventType,
    actor: event.actor,
    fromStatus: event.fromStatus,
    toStatus: event.toStatus,
    attempt: event.attempt,
    durationMs: event.durationMs,
    details: redactJsonDetails(event.detailsJson),
    createdAt: event.createdAt.toISOString(),
  };
}

export function serializeTaskArtifact(artifact: TaskOutputArtifact) {
  return {
    id: artifact.id,
    taskId: artifact.taskId,
    projectSlug: artifact.projectSlug,
    kind: artifact.kind,
    title: artifact.title,
    storageRef: artifact.storageRef,
    mimeType: artifact.mimeType,
    sizeBytes: artifact.sizeBytes,
    checksum: artifact.checksum,
    metadata: redactJsonDetails(artifact.metadataJson),
    createdAt: artifact.createdAt.toISOString(),
  };
}

export type SubmitTaskResult =
  | {
      decision: "direct_twin";
      reason: string;
      twinGuidance: string;
    }
  | {
      decision: "needs_clarification";
      suggestedTeamKey: SpecialistTeamKey;
      clarificationQuestions: string[];
    }
  | {
      decision: "delegated";
      deduplicated: boolean;
      task: ReturnType<typeof serializeTask>;
    };

export async function submitTaskThroughTwin(
  prisma: PrismaClient,
  auth: AuthContext,
  input: CreateTaskInput,
  taskQueue?: Queue<SpecialistTaskJobData>
): Promise<SubmitTaskResult> {
  if (input.idempotencyKey) {
    const existing = await prisma.specialistTask.findUnique({
      where: {
        userId_idempotencyKey: {
          userId: auth.userId,
          idempotencyKey: input.idempotencyKey,
        },
      },
    });
    if (existing) {
      if (existing.workspaceId !== auth.workspaceId) {
        throw new AppError(
          403,
          "forbidden",
          "Idempotency key belongs to another workspace."
        );
      }
      return {
        decision: "delegated",
        deduplicated: true,
        task: serializeTask(existing),
      };
    }
  }

  let conversationProjectId: string | null = null;
  if (input.conversationId) {
    const conv = await prisma.conversation.findFirst({
      where: {
        id: input.conversationId,
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        archivedAt: null,
      },
      select: { id: true, projectId: true },
    });
    if (!conv) {
      throw new AppError(404, "conversation_not_found", "Conversation not found.");
    }
    conversationProjectId = conv.projectId;
  }

  let resolvedProject: { id: string; slug: string } | null = null;
  const requestedProjectId = input.projectId ?? conversationProjectId;
  if (requestedProjectId) {
    const project = await requireOwnedProject(prisma, auth, requestedProjectId, {
      allowArchived: !input.projectId,
    });
    resolvedProject = { id: project.id, slug: project.slug };
  }

  let safeMemoryIds: string[] = [];
  if (input.contextRefs?.memoryIds && input.contextRefs.memoryIds.length > 0) {
    const ownedMemories = await prisma.memoryItem.findMany({
      where: {
        id: { in: input.contextRefs.memoryIds },
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        deletedAt: null,
        status: { in: ["confirmed", "inferred"] },
      },
      select: {
        id: true,
        sensitivity: true,
        status: true,
      },
    });
    safeMemoryIds = ownedMemories
      .filter((m) => !(m.sensitivity === "high" && m.status !== "confirmed"))
      .map((m) => m.id);
  }

  const evaluation = evaluateDelegationRequest({
    request: input.request,
    teamKey: input.teamKey,
    acceptanceCriteria: input.acceptanceCriteria,
  });

  if (evaluation.decision === "direct_twin") {
    return evaluation;
  }
  if (evaluation.decision === "needs_clarification") {
    return evaluation;
  }

  const team = getSpecialistTeam(evaluation.teamKey);
  const timeoutMs = input.timeoutMs ?? team.limits.timeoutMs;
  const requiresApproval = detectConsequentialAction(evaluation.objective) !== null;

  await assertSpecialistTaskEntitlements(prisma, auth.userId, auth.workspaceId, {
    teamKey: team.key,
    requestedTimeoutMs: input.timeoutMs,
    estimatedUnits: DEFAULT_SPECIALIST_TASK_RESERVE_UNITS,
  });

  const structuredContextRefs = {
    memoryIds: safeMemoryIds,
    documentRefs: (input.contextRefs?.documentRefs ?? []).map((r) =>
      redactSensitiveText(r.trim())
    ),
    notes: input.contextRefs?.notes
      ? redactSensitiveText(input.contextRefs.notes.trim())
      : null,
  };

  let createdTask: SpecialistTask;
  try {
    createdTask = await prisma.$transaction(async (tx) => {
      const task = await tx.specialistTask.create({
        data: {
          userId: auth.userId,
          workspaceId: auth.workspaceId,
          conversationId: input.conversationId ?? null,
          projectId: resolvedProject?.id ?? null,
          projectSlug: input.projectSlug ?? resolvedProject?.slug ?? null,
          teamKey: team.key,
          assignedAgentRole: evaluation.assignedAgentRole,
          objective: evaluation.objective,
          acceptanceCriteriaJson: evaluation.acceptanceCriteria as object,
          contextRefsJson: structuredContextRefs as object,
          status: "assigned",
          maxAttempts: team.limits.maxAttempts,
          delegationDepth: 0,
          maxDelegationDepth: team.limits.maxDelegationDepth,
          timeoutMs,
          idempotencyKey: input.idempotencyKey ?? null,
          requiresApproval,
        },
      });

      await tx.taskEvent.createMany({
        data: [
          {
            taskId: task.id,
            userId: auth.userId,
            workspaceId: auth.workspaceId,
            eventType: "task_queued",
            actor: "user_twin",
            fromStatus: null,
            toStatus: "queued",
            detailsJson: redactJsonDetails({
              teamKey: team.key,
              projectSlug: input.projectSlug ?? null,
              conversationId: input.conversationId ?? null,
            }) as object,
          },
          {
            taskId: task.id,
            userId: auth.userId,
            workspaceId: auth.workspaceId,
            eventType: "agent_assigned",
            actor: "user_twin",
            fromStatus: "queued",
            toStatus: "assigned",
            detailsJson: redactJsonDetails({
              teamKey: team.key,
              assignedAgentRole: evaluation.assignedAgentRole,
              allowCollaboration: evaluation.allowCollaboration,
            }) as object,
          },
        ],
      });

      await reserveUsageBudget(tx, {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        referenceType: "specialist_task",
        referenceId: task.id,
        idempotencyKey: `specialist_task_${task.id}`,
        estimatedUnits: DEFAULT_SPECIALIST_TASK_RESERVE_UNITS,
        ttlMs: 25 * 60 * 60 * 1000,
        metadata: {
          teamKey: team.key,
          projectSlug: input.projectSlug ?? null,
        },
      });

      return task;
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002" &&
      input.idempotencyKey
    ) {
      const dup = await prisma.specialistTask.findUnique({
        where: {
          userId_idempotencyKey: {
            userId: auth.userId,
            idempotencyKey: input.idempotencyKey,
          },
        },
      });
      if (dup) {
        if (dup.workspaceId !== auth.workspaceId) {
          throw new AppError(
            403,
            "forbidden",
            "Idempotency key belongs to another workspace."
          );
        }
        return {
          decision: "delegated",
          deduplicated: true,
          task: serializeTask(dup),
        };
      }
    }
    throw err;
  }

  if (taskQueue) {
    try {
      await taskQueue.add(
        "execute-specialist-task",
        { taskId: createdTask.id, approvedActionTypes: [] },
        { jobId: `task_${createdTask.id}_run_0` }
      );
    } catch (err) {
      await releaseUsageReservationByReference(
        prisma,
        "specialist_task",
        createdTask.id,
        "queue_enqueue_failed"
      ).catch(() => false);

      const safeMsg = redactSensitiveText(
        err instanceof Error ? err.message : "Failed enqueueing specialist task."
      );
      await prisma.specialistTask.update({
        where: { id: createdTask.id },
        data: {
          status: "failed",
          errorCode: "queue_enqueue_failed",
          errorMessage: safeMsg,
          completedAt: new Date(),
        },
      });
      throw new AppError(
        503,
        "task_queue_unavailable",
        "Specialist task execution queue is unavailable."
      );
    }
  }

  return {
    decision: "delegated",
    deduplicated: false,
    task: serializeTask(createdTask),
  };
}

export async function expireOverdueApprovals(
  prisma: PrismaClient,
  scope: { userId?: string; workspaceId?: string; taskId?: string } = {}
): Promise<number> {
  const now = new Date();
  const overdue = await prisma.taskApproval.findMany({
    where: {
      status: "pending",
      expiresAt: { lte: now },
      ...(scope.userId ? { userId: scope.userId } : {}),
      ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
      ...(scope.taskId ? { taskId: scope.taskId } : {}),
    },
  });

  if (overdue.length === 0) {
    return 0;
  }

  let expiredCount = 0;
  for (const item of overdue) {
    const didExpire = await prisma.$transaction(async (tx) => {
      const updated = await tx.taskApproval.updateMany({
        where: {
          id: item.id,
          status: "pending",
          expiresAt: { lte: now },
        },
        data: {
          status: "expired",
        },
      });
      if (updated.count === 0) {
        return false;
      }

      if (item.connectorExecutionId) {
        const expiredExec = await tx.connectorToolExecution.updateMany({
          where: {
            id: item.connectorExecutionId,
            userId: item.userId,
            workspaceId: item.workspaceId,
            status: { in: ["pending", "waiting_for_approval"] },
          },
          data: {
            status: "cancelled",
            errorCode: "approval_expired",
            errorMessage: "Approval request expired before a decision was recorded.",
            completedAt: now,
          },
        });
        if (expiredExec.count > 0) {
          await releaseUsageReservationByReference(
            tx,
            "connector_tool",
            item.connectorExecutionId,
            "approval_expired"
          );
        }
      }

      if (item.taskId) {
        const remainingPending = await tx.taskApproval.count({
          where: {
            taskId: item.taskId,
            status: "pending",
            expiresAt: { gt: now },
          },
        });

        if (remainingPending === 0) {
          const failedTask = await tx.specialistTask.updateMany({
            where: {
              id: item.taskId,
              status: "waiting_for_approval",
            },
            data: {
              status: "failed",
              errorCode: "approval_expired",
              errorMessage: "Approval request expired before a decision was recorded.",
              completedAt: now,
            },
          });

          if (failedTask.count > 0) {
            await tx.taskEvent.create({
              data: {
                taskId: item.taskId,
                userId: item.userId,
                workspaceId: item.workspaceId,
                eventType: "approval_expired",
                actor: "system",
                fromStatus: "waiting_for_approval",
                toStatus: "failed",
                detailsJson: {
                  approvalId: item.id,
                  actionType: item.actionType,
                },
              },
            });

            await releaseUsageReservationByReference(
              tx,
              "specialist_task",
              item.taskId,
              "approval_expired"
            );
          }
        }
      }

      return true;
    });

    if (didExpire) {
      expiredCount += 1;
    }
  }

  return expiredCount;
}

export async function listTasks(
  prisma: PrismaClient,
  auth: AuthContext,
  query: {
    status?: SpecialistTaskStatus;
    teamKey?: SpecialistTeamKey;
    conversationId?: string;
    projectSlug?: string;
    projectId?: string;
    limit: number;
  }
) {
  if (query.projectId) {
    await requireOwnedProject(prisma, auth, query.projectId, { allowArchived: true });
  }
  await expireOverdueApprovals(prisma, {
    userId: auth.userId,
    workspaceId: auth.workspaceId,
  });

  const rows = await prisma.specialistTask.findMany({
    where: {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.teamKey ? { teamKey: query.teamKey } : {}),
      ...(query.conversationId ? { conversationId: query.conversationId } : {}),
      ...(query.projectSlug ? { projectSlug: query.projectSlug } : {}),
      ...(query.projectId ? { projectId: query.projectId } : {}),
    },
    orderBy: [{ createdAt: "desc" }],
    take: query.limit,
  });

  return rows.map(serializeTask);
}

export async function getTaskDetail(
  prisma: PrismaClient,
  auth: AuthContext,
  taskId: string
) {
  const exists = await prisma.specialistTask.findFirst({
    where: {
      id: taskId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
    },
    select: { id: true },
  });
  if (!exists) {
    throw new AppError(404, "task_not_found", "Specialist task not found.");
  }

  await expireOverdueApprovals(prisma, {
    userId: auth.userId,
    workspaceId: auth.workspaceId,
    taskId,
  });

  const task = await prisma.specialistTask.findFirst({
    where: {
      id: taskId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
    },
    include: {
      events: { orderBy: { createdAt: "asc" } },
      approvals: { orderBy: { createdAt: "desc" } },
      artifacts: { orderBy: { createdAt: "asc" } },
      subtasks: { orderBy: { createdAt: "asc" } },
      checkpoints: { orderBy: { createdAt: "desc" }, take: 1 },
      collaborationRecords: { orderBy: { createdAt: "desc" }, take: 20 },
    },
  });

  if (!task) {
    throw new AppError(404, "task_not_found", "Specialist task not found.");
  }

  return {
    task: serializeTask(task),
    events: task.events.map(serializeTaskEvent),
    approvals: task.approvals.map(serializeApproval),
    artifacts: task.artifacts.map(serializeTaskArtifact),
    subtasks: task.subtasks.map(serializeTask),
    latestCheckpoint: task.checkpoints[0]
      ? {
          id: task.checkpoints[0].id,
          attempt: task.checkpoints[0].attempt,
          phase: task.checkpoints[0].phase,
          stepIndex: task.checkpoints[0].stepIndex,
          createdAt: task.checkpoints[0].createdAt.toISOString(),
        }
      : null,
    collaborationRecords: task.collaborationRecords.map((record) => ({
      id: record.id,
      kind: record.kind,
      round: record.round,
      participants: record.participantsJson,
      payload: record.payloadJson,
      projectDecisionId: record.projectDecisionId,
      createdAt: record.createdAt.toISOString(),
    })),
  };
}

export async function getTaskResult(
  prisma: PrismaClient,
  auth: AuthContext,
  taskId: string
) {
  const exists = await prisma.specialistTask.findFirst({
    where: {
      id: taskId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
    },
    select: { id: true },
  });
  if (!exists) {
    throw new AppError(404, "task_not_found", "Specialist task not found.");
  }

  await expireOverdueApprovals(prisma, {
    userId: auth.userId,
    workspaceId: auth.workspaceId,
    taskId,
  });

  const task = await prisma.specialistTask.findFirst({
    where: {
      id: taskId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
    },
    include: {
      artifacts: { orderBy: { createdAt: "asc" } },
      approvals: {
        where: { status: "pending" },
        orderBy: { createdAt: "desc" },
      },
    },
  });

  if (!task) {
    throw new AppError(404, "task_not_found", "Specialist task not found.");
  }

  return {
    taskId: task.id,
    status: task.status,
    teamKey: task.teamKey,
    assignedAgentRole: task.assignedAgentRole,
    consolidatedResponse: task.consolidatedResponse,
    result: task.resultJson,
    artifacts: task.artifacts.map(serializeTaskArtifact),
    pendingApprovals: task.approvals.map(serializeApproval),
    errorCode: task.errorCode,
    errorMessage: task.errorMessage ? redactSensitiveText(task.errorMessage) : null,
    durationMs: task.durationMs,
    completedAt: task.completedAt?.toISOString() ?? null,
  };
}

const CANCELLABLE_STATUSES: SpecialistTaskStatus[] = [
  "queued",
  "assigned",
  "running",
  "waiting_for_approval",
];

export async function cancelTask(
  prisma: PrismaClient,
  auth: AuthContext,
  taskId: string
) {
  const task = await prisma.specialistTask.findFirst({
    where: {
      id: taskId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
    },
  });
  if (!task) {
    throw new AppError(404, "task_not_found", "Specialist task not found.");
  }

  if (!CANCELLABLE_STATUSES.includes(task.status)) {
    throw new AppError(
      409,
      "task_not_cancellable",
      `Task in status '${task.status}' cannot be cancelled.`
    );
  }

  const now = new Date();
  const durationMs = task.startedAt
    ? Math.max(0, now.getTime() - task.startedAt.getTime())
    : task.durationMs;

  const updatedTask = await prisma.$transaction(async (tx) => {
    const updated = await tx.specialistTask.updateMany({
      where: {
        id: task.id,
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        status: { in: CANCELLABLE_STATUSES },
      },
      data: {
        status: "cancelled",
        cancelledAt: now,
        completedAt: task.completedAt ?? now,
        durationMs,
      },
    });

    if (updated.count === 0) {
      throw new AppError(
        409,
        "task_not_cancellable",
        "Task is no longer in a cancellable state."
      );
    }

    await tx.taskApproval.updateMany({
      where: {
        taskId: task.id,
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        status: "pending",
      },
      data: {
        status: "cancelled",
        decidedByUserId: auth.userId,
        decidedAt: now,
        decisionNote: "Task cancelled by user.",
      },
    });

    await tx.specialistTask.updateMany({
      where: {
        parentTaskId: task.id,
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        status: { in: CANCELLABLE_STATUSES },
      },
      data: {
        status: "cancelled",
        cancelledAt: now,
        completedAt: now,
      },
    });

    await tx.taskEvent.create({
      data: {
        taskId: task.id,
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        eventType: "task_cancelled",
        actor: "user",
        fromStatus: task.status,
        toStatus: "cancelled",
        detailsJson: {
          cancelledByUserId: auth.userId,
        },
      },
    });

    await releaseUsageReservationByReference(
      tx,
      "specialist_task",
      task.id,
      "task_cancelled"
    );

    return tx.specialistTask.findUniqueOrThrow({
      where: { id: task.id },
    });
  });

  return serializeTask(updatedTask);
}

export async function listApprovals(
  prisma: PrismaClient,
  auth: AuthContext,
  query: {
    status?: ApprovalStatus;
    taskId?: string;
    limit: number;
  }
) {
  await expireOverdueApprovals(prisma, {
    userId: auth.userId,
    workspaceId: auth.workspaceId,
    taskId: query.taskId,
  });

  const rows = await prisma.taskApproval.findMany({
    where: {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.taskId ? { taskId: query.taskId } : {}),
    },
    orderBy: [{ createdAt: "desc" }],
    take: query.limit,
  });

  return rows.map(serializeApproval);
}

export async function resolveApproval(
  prisma: PrismaClient,
  auth: AuthContext,
  params: { approvalId: string; taskId?: string },
  decision: "approved" | "rejected",
  note?: string,
  taskQueue?: Queue<SpecialistTaskJobData>
) {
  const approval = await prisma.taskApproval.findFirst({
    where: {
      id: params.approvalId,
      ...(params.taskId ? { taskId: params.taskId } : {}),
      userId: auth.userId,
      workspaceId: auth.workspaceId,
    },
  });

  if (!approval) {
    throw new AppError(404, "approval_not_found", "Task approval request not found.");
  }

  const now = new Date();
  const cleanNote = note?.trim() ? redactSensitiveText(note.trim()) : null;

  if (
    approval.status === "expired" ||
    (approval.status === "pending" && approval.expiresAt <= now)
  ) {
    await prisma.$transaction(async (tx) => {
      if (approval.status === "pending") {
        await tx.taskApproval.updateMany({
          where: { id: approval.id, status: "pending" },
          data: { status: "expired" },
        });
      }

      if (approval.connectorExecutionId) {
        const expiredExec = await tx.connectorToolExecution.updateMany({
          where: {
            id: approval.connectorExecutionId,
            userId: approval.userId,
            workspaceId: approval.workspaceId,
            status: { in: ["pending", "waiting_for_approval"] },
          },
          data: {
            status: "cancelled",
            errorCode: "approval_expired",
            errorMessage: "Approval request expired before decision.",
            completedAt: now,
          },
        });
        if (expiredExec.count > 0) {
          await releaseUsageReservationByReference(
            tx,
            "connector_tool",
            approval.connectorExecutionId,
            "approval_expired"
          );
        }
      }

      if (approval.taskId) {
        const failedTask = await tx.specialistTask.updateMany({
          where: {
            id: approval.taskId,
            userId: auth.userId,
            workspaceId: auth.workspaceId,
            status: "waiting_for_approval",
          },
          data: {
            status: "failed",
            errorCode: "approval_expired",
            errorMessage: "Approval request expired before decision.",
            completedAt: now,
          },
        });

        if (failedTask.count > 0) {
          await tx.taskEvent.create({
            data: {
              taskId: approval.taskId,
              userId: auth.userId,
              workspaceId: auth.workspaceId,
              eventType: "approval_expired",
              actor: "system",
              fromStatus: "waiting_for_approval",
              toStatus: "failed",
              detailsJson: {
                approvalId: approval.id,
                actionType: approval.actionType,
              },
            },
          });

          await releaseUsageReservationByReference(
            tx,
            "specialist_task",
            approval.taskId,
            "approval_expired"
          );
        }
      }
    });

    throw new AppError(409, "approval_expired", "Approval request has expired.");
  }

  if (approval.status !== "pending") {
    throw new AppError(
      409,
      "approval_already_resolved",
      `Approval has already been resolved with status '${approval.status}'.`
    );
  }

  const task = approval.taskId
    ? await prisma.specialistTask.findFirst({
        where: {
          id: approval.taskId,
          userId: auth.userId,
          workspaceId: auth.workspaceId,
        },
      })
    : null;

  if (approval.taskId && !task) {
    throw new AppError(404, "task_not_found", "Parent specialist task not found.");
  }

  if (task && (task.status === "cancelled" || task.status === "completed" || task.status === "failed")) {
    throw new AppError(
      409,
      "approval_already_resolved",
      `Parent task is already in terminal status '${task.status}'.`
    );
  }

  const outcome = await prisma.$transaction(async (tx) => {
    const updatedApproval = await tx.taskApproval.updateMany({
      where: {
        id: approval.id,
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        status: "pending",
      },
      data: {
        status: decision,
        decisionNote: cleanNote,
        decidedByUserId: auth.userId,
        decidedAt: now,
      },
    });

    if (updatedApproval.count === 0) {
      throw new AppError(
        409,
        "approval_already_resolved",
        "Approval has already been resolved."
      );
    }

    let shouldEnqueueResume = false;
    let approvedActionTypes: ApprovalActionType[] = [];

    if (decision === "approved") {
      if (task) {
        const remainingPending = await tx.taskApproval.count({
          where: {
            taskId: task.id,
            status: "pending",
          },
        });

        if (remainingPending === 0) {
          const queued = await tx.specialistTask.updateMany({
            where: {
              id: task.id,
              userId: auth.userId,
              workspaceId: auth.workspaceId,
              status: "waiting_for_approval",
            },
            data: {
              status: "queued",
            },
          });
          shouldEnqueueResume = queued.count > 0;
        }

        const approvedRows = await tx.taskApproval.findMany({
          where: {
            taskId: task.id,
            userId: auth.userId,
            workspaceId: auth.workspaceId,
            status: "approved",
          },
          select: { actionType: true },
        });
        approvedActionTypes = Array.from(
          new Set(approvedRows.map((r) => r.actionType))
        );

        await tx.taskEvent.create({
          data: {
            taskId: task.id,
            userId: auth.userId,
            workspaceId: auth.workspaceId,
            eventType: "approval_granted",
            actor: "user",
            fromStatus: task.status,
            toStatus: shouldEnqueueResume ? "queued" : task.status,
            detailsJson: redactJsonDetails({
              approvalId: approval.id,
              actionType: approval.actionType,
              decidedByUserId: auth.userId,
              note: cleanNote,
            }) as object,
          },
        });
      } else {
        approvedActionTypes = [approval.actionType];
      }
    } else {
      if (approval.connectorExecutionId) {
        await tx.connectorToolExecution.updateMany({
          where: {
            id: approval.connectorExecutionId,
            userId: auth.userId,
            workspaceId: auth.workspaceId,
            status: { in: ["pending", "waiting_for_approval"] },
          },
          data: {
            status: "rejected",
            errorCode: "approval_rejected",
            errorMessage: cleanNote
              ? `Approval rejected: ${cleanNote}`
              : "Action rejected by user.",
            completedAt: now,
          },
        });

        await releaseUsageReservationByReference(
          tx,
          "connector_tool",
          approval.connectorExecutionId,
          "approval_rejected"
        );
      }

      if (task) {
        const durationMs = task.startedAt
          ? Math.max(0, now.getTime() - task.startedAt.getTime())
          : task.durationMs;

        await tx.specialistTask.updateMany({
          where: {
            id: task.id,
            userId: auth.userId,
            workspaceId: auth.workspaceId,
            status: { in: ["waiting_for_approval", "queued", "assigned", "running"] },
          },
          data: {
            status: "cancelled",
            errorCode: "approval_rejected",
            errorMessage: cleanNote
              ? `Approval rejected: ${cleanNote}`
              : "Action rejected by user.",
            cancelledAt: now,
            completedAt: now,
            durationMs,
          },
        });

        await tx.taskApproval.updateMany({
          where: {
            taskId: task.id,
            status: "pending",
          },
          data: {
            status: "cancelled",
            decidedByUserId: auth.userId,
            decidedAt: now,
            decisionNote: "Sibling approval rejected.",
          },
        });

        await tx.taskEvent.create({
          data: {
            taskId: task.id,
            userId: auth.userId,
            workspaceId: auth.workspaceId,
            eventType: "approval_rejected",
            actor: "user",
            fromStatus: task.status,
            toStatus: "cancelled",
            detailsJson: redactJsonDetails({
              approvalId: approval.id,
              actionType: approval.actionType,
              decidedByUserId: auth.userId,
              note: cleanNote,
            }) as object,
          },
        });

        await releaseUsageReservationByReference(
          tx,
          "specialist_task",
          task.id,
          "approval_rejected"
        );
      }
    }

    const [freshApproval, freshTask] = await Promise.all([
      tx.taskApproval.findUniqueOrThrow({ where: { id: approval.id } }),
      task
        ? tx.specialistTask.findUniqueOrThrow({ where: { id: task.id } })
        : Promise.resolve(null),
    ]);

    return {
      freshApproval,
      freshTask,
      shouldEnqueueResume,
      approvedActionTypes,
    };
  });

  if (outcome.shouldEnqueueResume && outcome.freshTask && taskQueue) {
    await taskQueue.add(
      "execute-specialist-task",
      {
        taskId: outcome.freshTask.id,
        approvedActionTypes: outcome.approvedActionTypes,
      },
      { jobId: `task_${outcome.freshTask.id}_resume_${outcome.freshApproval.id}` }
    );
  }

  return {
    approval: serializeApproval(outcome.freshApproval),
    task: outcome.freshTask ? serializeTask(outcome.freshTask) : null,
  };
}

export async function moveTaskToProject(
  prisma: PrismaClient,
  auth: AuthContext,
  taskId: string,
  projectId: string | null
) {
  const task = await prisma.specialistTask.findFirst({
    where: { id: taskId, userId: auth.userId, workspaceId: auth.workspaceId },
  });
  if (!task) {
    throw new AppError(404, "task_not_found", "Task not found.");
  }
  let slug: string | null = null;
  if (projectId) {
    slug = (await requireOwnedProject(prisma, auth, projectId)).slug;
  }
  const updated = await prisma.specialistTask.update({
    where: { id: task.id },
    data: { projectId, projectSlug: projectId ? slug : null },
  });
  return { task: serializeTask(updated) };
}

export async function resumeTask(
  prisma: PrismaClient,
  auth: AuthContext,
  taskId: string,
  queue?: Queue<SpecialistTaskJobData>
) {
  const task = await prisma.specialistTask.findFirst({
    where: { id: taskId, userId: auth.userId, workspaceId: auth.workspaceId },
  });
  if (!task) {
    throw new AppError(404, "task_not_found", "Specialist task not found.");
  }
  if (!queue) {
    throw new AppError(
      503,
      "task_queue_unavailable",
      "Specialist task queue is not configured."
    );
  }
  if (task.status === "waiting_for_approval") {
    throw new AppError(
      409,
      "task_awaiting_approval",
      "Resolve the pending approval before resuming this task."
    );
  }
  if (task.status !== "failed") {
    throw new AppError(
      409,
      "task_not_resumable",
      `Task in status '${task.status}' cannot be resumed from a checkpoint.`
    );
  }

  const checkpoint = await prisma.taskCheckpoint.findFirst({
    where: { taskId, userId: auth.userId, workspaceId: auth.workspaceId },
    orderBy: [{ createdAt: "desc" }],
  });
  if (!checkpoint) {
    throw new AppError(
      409,
      "checkpoint_not_found",
      "No execution checkpoint is available to resume from."
    );
  }

  const team = getSpecialistTeam(task.teamKey as SpecialistTeamKey);
  await assertSpecialistTaskEntitlements(prisma, auth.userId, auth.workspaceId, {
    teamKey: team.key,
    requestedTimeoutMs: task.timeoutMs,
    estimatedUnits: DEFAULT_SPECIALIST_TASK_RESERVE_UNITS,
  });

  const resumed = await prisma.$transaction(async (tx) => {
    const claimed = await tx.specialistTask.updateMany({
      where: { id: task.id, status: "failed" },
      data: {
        status: "queued",
        maxAttempts: task.maxAttempts + 1,
        errorCode: null,
        errorMessage: null,
        completedAt: null,
      },
    });
    if (claimed.count === 0) {
      throw new AppError(409, "task_not_resumable", "Task state changed before resume.");
    }

    await tx.taskEvent.create({
      data: {
        taskId: task.id,
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        eventType: "task_resumed",
        actor: "user",
        fromStatus: "failed",
        toStatus: "queued",
        attempt: 0,
        detailsJson: redactJsonDetails({
          checkpointId: checkpoint.id,
          checkpointPhase: checkpoint.phase,
          checkpointStepIndex: checkpoint.stepIndex,
        }) as object,
      },
    });

    await reserveUsageBudget(tx, {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      referenceType: "specialist_task",
      referenceId: task.id,
      idempotencyKey: `specialist_task_resume_${task.id}_${Date.now()}`,
      estimatedUnits: DEFAULT_SPECIALIST_TASK_RESERVE_UNITS,
      ttlMs: 25 * 60 * 60 * 1000,
      metadata: {
        teamKey: team.key,
        resumedFromCheckpoint: checkpoint.id,
      },
    });

    return tx.specialistTask.findUniqueOrThrow({ where: { id: task.id } });
  });

  await queue.add("specialist-task", {
    taskId: task.id,
    approvedActionTypes: [],
  });

  return { task: serializeTask(resumed) };
}
