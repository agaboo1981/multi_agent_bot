import type { ApprovalActionType, PrismaClient } from "@prisma/client";
import { Queue, Worker, type ConnectionOptions } from "bullmq";
import { ZodError } from "zod";
import { redactJsonDetails, redactSensitiveText } from "../../shared/secret-guard.js";
import { resolveUserEntitlements } from "../billing/entitlements.service.js";
import {
  findActiveReservationByReference,
  releaseUsageReservation,
  settleUsageReservation,
} from "../billing/usage.service.js";
import {
  AiEngineError,
  type AiEngineUsagePayload,
  type SpecialistAiEngineClient,
  type SpecialistCollaborationEventPayload,
  type SpecialistTaskExecuteRequest,
  type SpecialistToolEventPayload,
} from "../twin/ai-engine.client.js";
import { specialistResultSchema } from "./tasks.schemas.js";
import {
  getSpecialistTeam,
  isTeamV2Enabled,
  PREBUILT_TEAM_KEYS,
  type SpecialistTeamKey,
} from "./teams.catalog.js";
import { detectConsequentialAction } from "./twin-delegation.service.js";

export const SPECIALIST_TASK_QUEUE_NAME = "specialist-tasks";

export interface SpecialistTaskJobData {
  taskId: string;
  approvedActionTypes: ApprovalActionType[];
  reservationId?: string;
}

class SpecialistFailureError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
    public readonly usage?: AiEngineUsagePayload
  ) {
    super(message);
    this.name = "SpecialistFailureError";
  }
}

function parseRedisConnection(redisUrl: string): ConnectionOptions {
  const parsed = new URL(redisUrl);
  return {
    host: parsed.hostname || "127.0.0.1",
    port: Number(parsed.port || 6379),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    maxRetriesPerRequest: null,
  };
}

export function createSpecialistTaskQueue(
  redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379",
  queueName = SPECIALIST_TASK_QUEUE_NAME
): Queue<SpecialistTaskJobData> {
  return new Queue<SpecialistTaskJobData>(queueName, {
    connection: parseRedisConnection(redisUrl),
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 1500 },
      removeOnComplete: 500,
      removeOnFail: 500,
    },
  });
}

function resolveTeamKey(raw: string): SpecialistTeamKey {
  if ((PREBUILT_TEAM_KEYS as readonly string[]).includes(raw)) {
    return raw as SpecialistTeamKey;
  }
  return "research";
}

function buildTelemetryEvents(
  task: {
    id: string;
    userId: string;
    workspaceId: string;
    assignedAgentRole: string;
    attempts: number;
  },
  toolEvents?: SpecialistToolEventPayload[],
  collaboration?: SpecialistCollaborationEventPayload[]
) {
  const rows: Array<{
    taskId: string;
    userId: string;
    workspaceId: string;
    eventType: string;
    actor: string;
    fromStatus: null;
    toStatus: null;
    attempt: number;
    durationMs: number | null;
    detailsJson: object;
  }> = [];

  for (const te of toolEvents ?? []) {
    rows.push({
      taskId: task.id,
      userId: task.userId,
      workspaceId: task.workspaceId,
      eventType: "tool_called",
      actor: (te.agentRole || task.assignedAgentRole).slice(0, 100),
      fromStatus: null,
      toStatus: null,
      attempt: task.attempts,
      durationMs:
        typeof te.durationMs === "number" && Number.isFinite(te.durationMs)
          ? Math.round(te.durationMs)
          : null,
      detailsJson: redactJsonDetails({
        toolName: te.toolName,
        status: te.status ?? "ok",
        ...(te.details ?? {}),
      }) as object,
    });
  }

  for (const col of collaboration ?? []) {
    rows.push({
      taskId: task.id,
      userId: task.userId,
      workspaceId: task.workspaceId,
      eventType: "agent_collaboration",
      actor: (col.fromAgent || task.assignedAgentRole).slice(0, 100),
      fromStatus: null,
      toStatus: null,
      attempt: task.attempts,
      durationMs:
        typeof col.durationMs === "number" && Number.isFinite(col.durationMs)
          ? Math.round(col.durationMs)
          : null,
      detailsJson: redactJsonDetails({
        fromAgent: col.fromAgent,
        toAgent: col.toAgent,
        subtaskObjective: col.subtaskObjective ?? null,
        status: col.status ?? "completed",
        summary: col.summary ?? null,
        ...(col.details ?? {}),
      }) as object,
    });
  }

  return rows;
}

export async function processSpecialistTask(
  prisma: PrismaClient,
  aiClient: Pick<SpecialistAiEngineClient, "executeSpecialistTask">,
  data: SpecialistTaskJobData,
  options: {
    isFinalAttempt?: boolean;
    queue?: Queue<SpecialistTaskJobData>;
  } = {}
): Promise<"completed" | "waiting_for_approval" | "skipped" | "failed"> {
  const isFinalAttempt = options.isFinalAttempt ?? true;
  const claimStartedAt = new Date();

  const activeReservation = data.reservationId
    ? await prisma.usageReservation.findUnique({ where: { id: data.reservationId } })
    : await findActiveReservationByReference(prisma, "specialist_task", data.taskId);

  async function releaseIfActive(reason: string): Promise<void> {
    if (activeReservation && activeReservation.status === "active") {
      await releaseUsageReservation(prisma, activeReservation.id, reason).catch(
        () => undefined
      );
    }
  }

  const preClaim = await prisma.specialistTask.findUnique({
    where: { id: data.taskId },
    select: { status: true },
  });
  if (!preClaim || (preClaim.status !== "queued" && preClaim.status !== "assigned")) {
    if (
      preClaim &&
      (preClaim.status === "cancelled" ||
        preClaim.status === "completed" ||
        preClaim.status === "failed")
    ) {
      await releaseIfActive(`task_already_${preClaim.status}`);
    }
    return "skipped";
  }

  const claimed = await prisma.specialistTask.updateMany({
    where: {
      id: data.taskId,
      status: { in: ["queued", "assigned"] },
    },
    data: {
      status: "running",
      attempts: { increment: 1 },
      startedAt: claimStartedAt,
    },
  });

  if (claimed.count === 0) {
    return "skipped";
  }

  const task = await prisma.specialistTask.findUnique({
    where: { id: data.taskId },
  });
  if (!task || task.status === "cancelled") {
    await releaseIfActive("task_cancelled");
    return "skipped";
  }

  await prisma.taskEvent.create({
    data: {
      taskId: task.id,
      userId: task.userId,
      workspaceId: task.workspaceId,
      eventType: "task_started",
      actor: "task_worker",
      fromStatus: preClaim.status,
      toStatus: "running",
      attempt: task.attempts,
      detailsJson: {
        teamKey: task.teamKey,
        assignedAgentRole: task.assignedAgentRole,
      },
    },
  });

  if (task.attempts > task.maxAttempts) {
    const completedAt = new Date();
    const durationMs = Math.max(0, completedAt.getTime() - claimStartedAt.getTime());
    await prisma.specialistTask.updateMany({
      where: { id: task.id, status: "running" },
      data: {
        status: "failed",
        errorCode: "max_attempts_exceeded",
        errorMessage: "Maximum retry attempts exceeded.",
        completedAt,
        durationMs,
      },
    });
    await prisma.taskEvent.create({
      data: {
        taskId: task.id,
        userId: task.userId,
        workspaceId: task.workspaceId,
        eventType: "task_failed",
        actor: "task_worker",
        fromStatus: "running",
        toStatus: "failed",
        attempt: task.attempts,
        durationMs,
        detailsJson: { errorCode: "max_attempts_exceeded" },
      },
    });
    await releaseIfActive("max_attempts_exceeded");
    return "failed";
  }

  const team = getSpecialistTeam(resolveTeamKey(task.teamKey));
  const contextRefs = (task.contextRefsJson ?? {}) as {
    memoryIds?: unknown;
    documentRefs?: unknown;
    notes?: unknown;
  };
  const memoryIds = Array.isArray(contextRefs.memoryIds)
    ? contextRefs.memoryIds.filter((id): id is string => typeof id === "string")
    : [];
  const documentRefs = Array.isArray(contextRefs.documentRefs)
    ? contextRefs.documentRefs.filter((r): r is string => typeof r === "string")
    : [];
  const notes = typeof contextRefs.notes === "string" ? contextRefs.notes : null;

  const [rawMemories, recentMessagesDesc, approvedRows, entitlements] = await Promise.all([
    memoryIds.length > 0
      ? prisma.memoryItem.findMany({
          where: {
            id: { in: memoryIds },
            userId: task.userId,
            workspaceId: task.workspaceId,
            deletedAt: null,
            status: { in: ["confirmed", "inferred"] },
          },
        })
      : Promise.resolve([]),
    task.conversationId
      ? prisma.message.findMany({
          where: {
            conversationId: task.conversationId,
            userId: task.userId,
            workspaceId: task.workspaceId,
            status: "completed",
          },
          orderBy: { createdAt: "desc" },
          take: 6,
          select: {
            role: true,
            content: true,
            createdAt: true,
          },
        })
      : Promise.resolve([]),
    prisma.taskApproval.findMany({
      where: {
        taskId: task.id,
        userId: task.userId,
        workspaceId: task.workspaceId,
        status: "approved",
      },
      select: { actionType: true },
    }),
    resolveUserEntitlements(prisma, task.userId, task.workspaceId),
  ]);

  const safeMemories = rawMemories.filter(
    (m) => !(m.sensitivity === "high" && m.status !== "confirmed")
  );
  const recentMessages = [...recentMessagesDesc].reverse();

  const approvedActionSet = new Set<ApprovalActionType>([
    ...approvedRows.map((r) => r.actionType),
    ...(data.approvedActionTypes ?? []),
  ]);
  const approvedActions = Array.from(approvedActionSet);

  const upfrontAction = detectConsequentialAction(task.objective);
  if (upfrontAction && !approvedActionSet.has(upfrontAction.actionType)) {
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const outcome = await prisma.$transaction(async (tx) => {
      const updated = await tx.specialistTask.updateMany({
        where: { id: task.id, status: "running" },
        data: {
          status: "waiting_for_approval",
          requiresApproval: true,
        },
      });
      if (updated.count === 0) {
        return "skipped" as const;
      }

      const approval = await tx.taskApproval.create({
        data: {
          taskId: task.id,
          userId: task.userId,
          workspaceId: task.workspaceId,
          actionType: upfrontAction.actionType,
          requestedByAgent: task.assignedAgentRole,
          title: upfrontAction.title.slice(0, 200),
          description: upfrontAction.description,
          actionPayloadJson: redactJsonDetails({
            teamKey: task.teamKey,
            objective: task.objective,
          }) as object,
          status: "pending",
          expiresAt,
        },
      });

      await tx.taskEvent.create({
        data: {
          taskId: task.id,
          userId: task.userId,
          workspaceId: task.workspaceId,
          eventType: "approval_requested",
          actor: task.assignedAgentRole,
          fromStatus: "running",
          toStatus: "waiting_for_approval",
          attempt: task.attempts,
          detailsJson: redactJsonDetails({
            approvalId: approval.id,
            actionType: upfrontAction.actionType,
            title: upfrontAction.title,
            expiresAt: expiresAt.toISOString(),
          }) as object,
        },
      });

      return "waiting_for_approval" as const;
    });

    if (outcome === "skipped") {
      await releaseIfActive("task_skipped");
    }
    return outcome;
  }

  const executeReq: SpecialistTaskExecuteRequest = {
    taskId: task.id,
    parentTaskId: task.parentTaskId,
    userId: task.userId,
    workspaceId: task.workspaceId,
    conversationId: task.conversationId,
    ...(task.projectId ? { projectId: task.projectId } : {}),
    projectSlug: task.projectSlug,
    teamKey: team.key,
    assignedAgentRole: task.assignedAgentRole,
    objective: task.objective,
    acceptanceCriteria: Array.isArray(task.acceptanceCriteriaJson)
      ? (task.acceptanceCriteriaJson as string[])
      : [...team.acceptanceCriteria],
    context: {
      relevantProfileDomains: [...team.relevantProfileDomains],
      memories: safeMemories.map((m) => ({
        id: m.id,
        category: m.category,
        title: m.title,
        content: m.content,
        projectSlug: m.projectSlug,
        sensitivity: m.sensitivity,
        status: m.status,
      })),
      recentMessages: recentMessages.map((m) => ({
        role: m.role,
        content: m.content,
        createdAt: m.createdAt.toISOString(),
      })),
      documentRefs,
      notes,
      allowCollaboration:
        team.limits.maxDelegationDepth > 0 && team.agents.length > 1,
      teamV2Enabled: isTeamV2Enabled(team.key),
    },
    approvedActions,
    attempt: task.attempts,
    delegationDepth: task.delegationDepth,
    timeoutMs: task.timeoutMs,
    modelPolicy: {
      maxCostTier: entitlements.modelPolicy.maxCostTier,
      allowedProviders: entitlements.modelPolicy.allowedProviders,
      maxTokenBudget: team.limits.maxTokenBudget,
    },
  };

  const latestCheckpoint = await prisma.taskCheckpoint.findFirst({
    where: {
      taskId: task.id,
      userId: task.userId,
      workspaceId: task.workspaceId,
    },
    orderBy: [{ createdAt: "desc" }],
  });
  if (latestCheckpoint) {
    executeReq.checkpoint = {
      attempt: latestCheckpoint.attempt,
      phase: latestCheckpoint.phase,
      stepIndex: latestCheckpoint.stepIndex,
      state:
        latestCheckpoint.stateJson && typeof latestCheckpoint.stateJson === "object"
          ? (latestCheckpoint.stateJson as Record<string, unknown>)
          : {},
    };
  }

  try {
    const engineRes = await aiClient.executeSpecialistTask(executeReq);

    const latestBeforeWrite = await prisma.specialistTask.findUnique({
      where: { id: task.id },
      select: { status: true },
    });
    if (!latestBeforeWrite || latestBeforeWrite.status === "cancelled") {
      await releaseIfActive("task_cancelled_in_flight");
      return "skipped";
    }

    const telemetryRows = buildTelemetryEvents(
      task,
      engineRes.toolEvents,
      engineRes.collaboration
    );

    if (engineRes.status === "waiting_for_approval") {
      const approvalReq = engineRes.approvalRequest;
      if (!approvalReq) {
        throw new SpecialistFailureError(
          "invalid_approval_request",
          "AI engine returned waiting_for_approval without approvalRequest details.",
          false,
          engineRes.usage
        );
      }

      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const outcome = await prisma.$transaction(async (tx) => {
        const updated = await tx.specialistTask.updateMany({
          where: { id: task.id, status: "running" },
          data: {
            status: "waiting_for_approval",
            requiresApproval: true,
          },
        });
        if (updated.count === 0) {
          return "skipped" as const;
        }

        if (telemetryRows.length > 0) {
          await tx.taskEvent.createMany({ data: telemetryRows });
        }

        const approval = await tx.taskApproval.create({
          data: {
            taskId: task.id,
            userId: task.userId,
            workspaceId: task.workspaceId,
            actionType: approvalReq.actionType,
            requestedByAgent: (
              approvalReq.requestedByAgent || task.assignedAgentRole
            ).slice(0, 100),
            title: redactSensitiveText(approvalReq.title).slice(0, 200),
            description: redactSensitiveText(approvalReq.description),
            actionPayloadJson: redactJsonDetails(
              approvalReq.actionPayload ?? {}
            ) as object,
            status: "pending",
            expiresAt,
          },
        });

        await tx.taskEvent.create({
          data: {
            taskId: task.id,
            userId: task.userId,
            workspaceId: task.workspaceId,
            eventType: "approval_requested",
            actor: (approvalReq.requestedByAgent || task.assignedAgentRole).slice(
              0,
              100
            ),
            fromStatus: "running",
            toStatus: "waiting_for_approval",
            attempt: task.attempts,
            detailsJson: redactJsonDetails({
              approvalId: approval.id,
              actionType: approval.actionType,
              title: approval.title,
              expiresAt: expiresAt.toISOString(),
            }) as object,
          },
        });

        return "waiting_for_approval" as const;
      });

      if (outcome === "skipped") {
        await releaseIfActive("task_skipped");
      }
      return outcome;
    }

    if (engineRes.status === "checkpoint_yield") {
      const yielded = await prisma.specialistTask.updateMany({
        where: { id: task.id, status: "running" },
        data: {
          status: "queued",
        },
      });
      if (yielded.count === 0) {
        await releaseIfActive("task_yield_skipped");
        return "skipped";
      }

      await prisma.taskEvent.create({
        data: {
          taskId: task.id,
          userId: task.userId,
          workspaceId: task.workspaceId,
          eventType: "checkpoint_yielded",
          actor: "task_worker",
          fromStatus: "running",
          toStatus: "queued",
          attempt: task.attempts,
          detailsJson: redactJsonDetails({
            checkpointStepIndex: latestCheckpoint?.stepIndex ?? null,
            verificationStatus: engineRes.verificationStatus ?? null,
          }) as object,
        },
      });

      if (!options.queue) {
        await releaseIfActive("checkpoint_yield_without_queue");
        throw new SpecialistFailureError(
          "checkpoint_yield_unavailable",
          "Task yielded at a checkpoint but no continuation queue is configured.",
          false,
          engineRes.usage
        );
      }

      await options.queue.add(
        "specialist-task",
        {
          taskId: task.id,
          approvedActionTypes: data.approvedActionTypes ?? [],
          reservationId: data.reservationId,
        },
        { jobId: `${task.id}:resume:${task.attempts}` }
      );
      return "skipped";
    }

    if (engineRes.status === "failed") {
      if (telemetryRows.length > 0) {
        await prisma.taskEvent.createMany({ data: telemetryRows });
      }
      throw new SpecialistFailureError(
        engineRes.error?.code || "ai_engine_error",
        engineRes.error?.message || "Specialist task execution failed.",
        Boolean(engineRes.error?.retryable),
        engineRes.usage
      );
    }

    const parsedResult = specialistResultSchema.parse(engineRes.result);
    const completedAt = new Date();
    const durationMs = Math.max(0, completedAt.getTime() - claimStartedAt.getTime());
    const consolidated =
      typeof engineRes.consolidatedResponse === "string" &&
      engineRes.consolidatedResponse.trim()
        ? engineRes.consolidatedResponse.trim()
        : parsedResult.summary;

    const outcome = await prisma.$transaction(async (tx) => {
      const updated = await tx.specialistTask.updateMany({
        where: { id: task.id, status: "running" },
        data: {
          status: "completed",
          resultJson: parsedResult as unknown as object,
          consolidatedResponse: consolidated,
          errorCode: null,
          errorMessage: null,
          completedAt,
          durationMs,
        },
      });

      if (updated.count === 0) {
        return "skipped" as const;
      }

      for (const ref of parsedResult.outputReferences) {
        await tx.taskOutputArtifact.upsert({
          where: {
            taskId_storageRef: {
              taskId: task.id,
              storageRef: ref.storageRef,
            },
          },
          update: {
            kind: ref.kind,
            title: ref.title,
            mimeType: ref.mimeType ?? "text/markdown",
            sizeBytes: ref.sizeBytes ?? null,
            checksum: ref.checksum ?? null,
            metadataJson: redactJsonDetails(ref.metadata ?? {}) as object,
          },
          create: {
            taskId: task.id,
            userId: task.userId,
            workspaceId: task.workspaceId,
            projectSlug: task.projectSlug,
            kind: ref.kind,
            title: ref.title,
            storageRef: ref.storageRef,
            mimeType: ref.mimeType ?? "text/markdown",
            sizeBytes: ref.sizeBytes ?? null,
            checksum: ref.checksum ?? null,
            metadataJson: redactJsonDetails(ref.metadata ?? {}) as object,
          },
        });
      }

      if (telemetryRows.length > 0) {
        await tx.taskEvent.createMany({ data: telemetryRows });
      }

      await tx.taskEvent.create({
        data: {
          taskId: task.id,
          userId: task.userId,
          workspaceId: task.workspaceId,
          eventType: "task_completed",
          actor: (engineRes.assignedAgentRole || task.assignedAgentRole).slice(0, 100),
          fromStatus: "running",
          toStatus: "completed",
          attempt: task.attempts,
          durationMs,
          detailsJson: {
            artifactCount: parsedResult.outputReferences.length,
          },
        },
      });

      if (activeReservation && activeReservation.status === "active") {
        await settleUsageReservation(tx, {
          reservationId: activeReservation.id,
          usage: {
            ...(engineRes.usage ?? {}),
            specialistExecutions: engineRes.usage?.specialistExecutions ?? 1,
            durationMs: engineRes.usage?.durationMs ?? durationMs,
            billableToolCalls:
              engineRes.usage?.billableToolCalls ??
              (engineRes.toolEvents?.length ?? 0),
          },
          specialistTaskId: task.id,
          conversationId: task.conversationId,
          incrementTasksUsed: true,
          now: completedAt,
        });
      }

      return "completed" as const;
    });

    if (outcome === "skipped") {
      await releaseIfActive("task_skipped");
    }
    return outcome;
  } catch (err) {
    const freshAfterError = await prisma.specialistTask.findUnique({
      where: { id: task.id },
      select: { status: true },
    });
    if (!freshAfterError || freshAfterError.status === "cancelled") {
      await releaseIfActive("task_cancelled");
      return "skipped";
    }

    let code = "specialist_execution_error";
    let rawMessage = "Specialist task failed.";
    let retryable = false;
    let partialUsage: AiEngineUsagePayload | undefined;

    if (err instanceof SpecialistFailureError) {
      code = err.code;
      rawMessage = err.message;
      retryable = err.retryable;
      partialUsage = err.usage;
    } else if (err instanceof AiEngineError) {
      code = err.code;
      rawMessage = err.message;
      retryable = err.retryable;
    } else if (err instanceof ZodError) {
      code = "invalid_specialist_result";
      rawMessage = "Specialist task returned an invalid structured result payload.";
      retryable = false;
    } else if (err instanceof Error) {
      rawMessage = err.message;
    }

    const safeMessage = redactSensitiveText(rawMessage);
    const safeCode = code.slice(0, 80);

    if (retryable && task.attempts < task.maxAttempts && !isFinalAttempt) {
      const updated = await prisma.specialistTask.updateMany({
        where: { id: task.id, status: "running" },
        data: {
          status: "queued",
          errorCode: safeCode,
          errorMessage: safeMessage,
        },
      });
      if (updated.count === 0) {
        await releaseIfActive("task_skipped");
        return "skipped";
      }

      await prisma.taskEvent.create({
        data: {
          taskId: task.id,
          userId: task.userId,
          workspaceId: task.workspaceId,
          eventType: "retry_scheduled",
          actor: "task_worker",
          fromStatus: "running",
          toStatus: "queued",
          attempt: task.attempts,
          detailsJson: redactJsonDetails({
            errorCode: safeCode,
            errorMessage: safeMessage,
            nextAttempt: task.attempts + 1,
            maxAttempts: task.maxAttempts,
          }) as object,
        },
      });

      throw err;
    }

    const completedAt = new Date();
    const durationMs = Math.max(0, completedAt.getTime() - claimStartedAt.getTime());

    const failedUpdate = await prisma.specialistTask.updateMany({
      where: { id: task.id, status: "running" },
      data: {
        status: "failed",
        errorCode: safeCode,
        errorMessage: safeMessage,
        completedAt,
        durationMs,
      },
    });
    if (failedUpdate.count === 0) {
      await releaseIfActive("task_skipped");
      return "skipped";
    }

    await prisma.taskEvent.create({
      data: {
        taskId: task.id,
        userId: task.userId,
        workspaceId: task.workspaceId,
        eventType: "task_failed",
        actor: "task_worker",
        fromStatus: "running",
        toStatus: "failed",
        attempt: task.attempts,
        durationMs,
        detailsJson: redactJsonDetails({
          errorCode: safeCode,
          errorMessage: safeMessage,
        }) as object,
      },
    });

    if (activeReservation && activeReservation.status === "active") {
      if (partialUsage) {
        await settleUsageReservation(prisma, {
          reservationId: activeReservation.id,
          usage: {
            ...partialUsage,
            durationMs: partialUsage.durationMs ?? durationMs,
          },
          specialistTaskId: task.id,
          conversationId: task.conversationId,
          incrementTasksUsed: false,
          now: completedAt,
        });
      } else {
        await releaseIfActive(safeCode);
      }
    }

    return "failed";
  }
}

export function createSpecialistTaskWorker(
  prisma: PrismaClient,
  aiClient: Pick<SpecialistAiEngineClient, "executeSpecialistTask">,
  redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379",
  queueName = SPECIALIST_TASK_QUEUE_NAME,
  queue?: Queue<SpecialistTaskJobData>
): Worker<SpecialistTaskJobData> {
  const resumeQueue =
    queue ??
    new Queue<SpecialistTaskJobData>(queueName, {
      connection: parseRedisConnection(redisUrl),
    });

  return new Worker<SpecialistTaskJobData>(
    queueName,
    async (job) => {
      const maxAttempts = job.opts.attempts ?? 1;
      const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;
      return processSpecialistTask(prisma, aiClient, job.data, {
        isFinalAttempt,
        queue: resumeQueue,
      });
    },
    {
      connection: parseRedisConnection(redisUrl),
      concurrency: 4,
    }
  );
}
