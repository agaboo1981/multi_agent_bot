import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { z } from "zod";
import { AppError } from "../../shared/errors.js";
import { redactJsonDetails, redactSensitiveText } from "../../shared/secret-guard.js";
import { getOnboardingState } from "../onboarding/onboarding.service.js";
import { getStructuredProfile } from "../profile/profile.service.js";
import { buildProjectContext } from "../projects/projects.service.js";
import {
  internalExecuteToolSchema,
  internalToolsQuerySchema,
} from "../connectors/connectors.schemas.js";
import type { ConnectorRuntimeOptions } from "../connectors/connectors.service.js";
import { executeConnectorTool } from "../connectors/gateway.service.js";
import { listAuthorizedToolsForAgent } from "../connectors/permissions.service.js";
import { serializeMemoryItem } from "../memory/memory.service.js";

const paramsSchema = z.object({
  userId: z.string().uuid(),
});

const querySchema = z.object({
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid().optional(),
  query: z.string().trim().max(240).optional(),
});

const projectContextParamsSchema = z.object({
  userId: z.string().uuid(),
  projectId: z.string().uuid(),
});

const taskParamsSchema = z.object({
  taskId: z.string().uuid(),
});

const checkpointOwnerQuerySchema = z.object({
  userId: z.string().uuid(),
  workspaceId: z.string().uuid(),
});

const checkpointBodySchema = checkpointOwnerQuerySchema.extend({
  attempt: z.number().int().min(0).max(50),
  phase: z.string().trim().min(1).max(64),
  stepIndex: z.number().int().min(0).max(500),
  state: z.record(z.unknown()).default({}),
});

const collaborationBodySchema = checkpointOwnerQuerySchema.extend({
  projectId: z.string().uuid().nullable().optional(),
  kind: z.enum(["meeting", "peer_critique", "decision", "escalation", "handover"]),
  round: z.number().int().min(1).max(10).default(1),
  participants: z.array(z.string().trim().min(1).max(100)).max(6).default([]),
  payload: z.record(z.unknown()).default({}),
  decision: z
    .object({
      title: z.string().trim().max(200).optional(),
      decision: z.string().trim().max(4000).optional(),
      rationale: z.string().trim().max(4000).optional(),
    })
    .optional(),
});

export function registerInternalRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  authenticateInternal: preHandlerHookHandler,
  runtime: ConnectorRuntimeOptions = {}
): void {
  async function requireOwnedTask(taskId: string, userId: string, workspaceId: string) {
    const task = await prisma.specialistTask.findFirst({
      where: { id: taskId, userId, workspaceId },
      select: { id: true, projectId: true },
    });
    if (!task) {
      throw new AppError(404, "task_not_found", "Specialist task not found.");
    }
    return task;
  }

  app.get(
    "/internal/v1/users/:userId/twin-context",
    { preHandler: authenticateInternal },
    async (request, reply) => {
      const { userId } = paramsSchema.parse(request.params);
      const { workspaceId, projectId, query } = querySchema.parse(request.query);

      const membership = await prisma.workspaceMembership.findFirst({
        where: {
          userId,
          workspaceId,
          status: "active",
          user: { status: "active" },
        },
        include: {
          user: true,
        },
      });

      if (!membership) {
        return reply.code(403).send({
          error: "forbidden",
          message: "Active user workspace membership not found.",
        });
      }

      const authContext = {
        userId: membership.user.id,
        clerkUserId: membership.user.clerkUserId,
        workspaceId: membership.workspaceId,
        role: membership.role,
        email: membership.user.email,
      };

      const projectContext = projectId
        ? await buildProjectContext(prisma, {
            userId,
            workspaceId,
            projectId,
            query,
          })
        : undefined;

      const [profile, onboardingState, memorySettings, rawMemories] = await Promise.all([
        getStructuredProfile(prisma, authContext),
        getOnboardingState(prisma, authContext),
        prisma.userMemorySettings.findUnique({
          where: { userId: authContext.userId },
        }),
        prisma.memoryItem.findMany({
          where: {
            userId: authContext.userId,
            workspaceId: authContext.workspaceId,
            deletedAt: null,
            status: { in: ["confirmed", "inferred"] },
          },
          orderBy: [{ updatedAt: "desc" }],
          take: 25,
        }),
      ]);

      // Exclude high-sensitivity inferred memories until explicitly confirmed by the user
      const safeMemories = rawMemories
        .filter((m) => !(m.sensitivity === "high" && m.status !== "confirmed"))
        .map(serializeMemoryItem);

      return {
        user: profile.user,
        ...(projectContext ? { projectContext } : {}),
        workspaceId: profile.workspaceId,
        onboarding: {
          version: onboardingState.version,
          status: onboardingState.progress.onboardingStatus,
          completedAt: profile.onboardingCompletedAt,
          answeredCount: onboardingState.progress.answeredCount,
          skippedCount: onboardingState.progress.skippedCount,
          totalQuestions: onboardingState.progress.totalQuestions,
          answeredQuestionKeys: onboardingState.answers
            .filter((a) => !a.skipped)
            .map((a) => a.questionKey),
          missingRequiredKeys: onboardingState.progress.missingRequiredKeys,
        },
        domains: profile.domains,
        memories: safeMemories,
        memorySettings: memorySettings
          ? {
              automaticMemoryEnabled: memorySettings.automaticMemoryEnabled,
              askBeforeSensitive: memorySettings.askBeforeSensitive,
              checkInsEnabled: memorySettings.checkInsEnabled,
              checkInFrequencyDays: memorySettings.checkInFrequencyDays,
            }
          : {
              automaticMemoryEnabled: true,
              askBeforeSensitive: true,
              checkInsEnabled: true,
              checkInFrequencyDays: 7,
            },
      };
    }
  );

  app.post(
    "/internal/v1/tasks/:taskId/checkpoints",
    { preHandler: authenticateInternal },
    async (request, reply) => {
      const { taskId } = taskParamsSchema.parse(request.params);
      const body = checkpointBodySchema.parse(request.body ?? {});
      await requireOwnedTask(taskId, body.userId, body.workspaceId);

      const stateJson = redactJsonDetails(body.state) as object;
      const checkpoint = await prisma.taskCheckpoint.upsert({
        where: {
          taskId_attempt_stepIndex: {
            taskId,
            attempt: body.attempt,
            stepIndex: body.stepIndex,
          },
        },
        create: {
          taskId,
          userId: body.userId,
          workspaceId: body.workspaceId,
          attempt: body.attempt,
          phase: body.phase,
          stepIndex: body.stepIndex,
          stateJson,
        },
        update: {
          phase: body.phase,
          stateJson,
        },
      });

      await prisma.taskEvent.create({
        data: {
          taskId,
          userId: body.userId,
          workspaceId: body.workspaceId,
          eventType: "checkpoint_saved",
          actor: "specialist_executor",
          fromStatus: null,
          toStatus: null,
          attempt: body.attempt,
          detailsJson: {
            checkpointId: checkpoint.id,
            phase: checkpoint.phase,
            stepIndex: checkpoint.stepIndex,
          },
        },
      });

      return reply.code(201).send({
        checkpointId: checkpoint.id,
        phase: checkpoint.phase,
        stepIndex: checkpoint.stepIndex,
      });
    }
  );

  app.get(
    "/internal/v1/tasks/:taskId/checkpoints/latest",
    { preHandler: authenticateInternal },
    async (request) => {
      const { taskId } = taskParamsSchema.parse(request.params);
      const { userId, workspaceId } = checkpointOwnerQuerySchema.parse(request.query);
      await requireOwnedTask(taskId, userId, workspaceId);

      const checkpoint = await prisma.taskCheckpoint.findFirst({
        where: { taskId, userId, workspaceId },
        orderBy: [{ createdAt: "desc" }],
      });

      return {
        checkpoint: checkpoint
          ? {
              id: checkpoint.id,
              attempt: checkpoint.attempt,
              phase: checkpoint.phase,
              stepIndex: checkpoint.stepIndex,
              state: checkpoint.stateJson,
              createdAt: checkpoint.createdAt.toISOString(),
            }
          : null,
      };
    }
  );

  app.post(
    "/internal/v1/tasks/:taskId/collaborations",
    { preHandler: authenticateInternal },
    async (request, reply) => {
      const { taskId } = taskParamsSchema.parse(request.params);
      const body = collaborationBodySchema.parse(request.body ?? {});
      const task = await requireOwnedTask(taskId, body.userId, body.workspaceId);

      let projectDecisionId: string | null = null;
      const projectId = body.projectId ?? task.projectId ?? null;
      const decisionTitle = body.decision?.title ?? null;
      const decisionText = body.decision?.decision ?? null;

      if (body.kind === "decision" && projectId && decisionTitle && decisionText) {
        const project = await prisma.project.findFirst({
          where: { id: projectId, workspaceId: body.workspaceId },
          select: { id: true },
        });
        if (project) {
          const decision = await prisma.projectDecision.create({
            data: {
              projectId: project.id,
              workspaceId: body.workspaceId,
              userId: body.userId,
              title: redactSensitiveText(decisionTitle).slice(0, 200),
              decision: redactSensitiveText(decisionText),
              rationale: body.decision?.rationale
                ? redactSensitiveText(body.decision.rationale)
                : null,
            },
          });
          projectDecisionId = decision.id;
        }
      }

      const record = await prisma.taskCollaborationRecord.create({
        data: {
          taskId,
          userId: body.userId,
          workspaceId: body.workspaceId,
          projectId,
          kind: body.kind,
          round: body.round,
          participantsJson: body.participants as object,
          payloadJson: redactJsonDetails(body.payload) as object,
          projectDecisionId,
        },
      });

      await prisma.taskEvent.create({
        data: {
          taskId,
          userId: body.userId,
          workspaceId: body.workspaceId,
          eventType: "collaboration_recorded",
          actor: "specialist_executor",
          fromStatus: null,
          toStatus: null,
          attempt: null,
          detailsJson: {
            recordId: record.id,
            kind: record.kind,
            round: record.round,
            projectDecisionId,
          },
        },
      });

      return reply.code(201).send({ recordId: record.id, projectDecisionId });
    }
  );

  app.get(
    "/internal/v1/users/:userId/projects/:projectId/context",
    { preHandler: authenticateInternal },
    async (request) => {
      const { userId, projectId } = projectContextParamsSchema.parse(request.params);
      const { workspaceId, query } = querySchema.parse(request.query);

      const membership = await prisma.workspaceMembership.findFirst({
        where: { userId, workspaceId, status: "active", user: { status: "active" } },
        select: { id: true },
      });
      if (!membership) {
        throw new AppError(403, "forbidden", "Active user workspace membership not found.");
      }
      const projectContext = await buildProjectContext(prisma, {
        userId,
        workspaceId,
        projectId,
        query,
      });
      return { userId, workspaceId, projectContext, ...projectContext };
    }
  );

  app.get(
    "/internal/v1/users/:userId/connectors/tools",
    { preHandler: authenticateInternal },
    async (request) => {
      const { userId } = paramsSchema.parse(request.params);
      const { workspaceId, agentRole, taskId } = internalToolsQuerySchema.parse(
        request.query ?? {}
      );

      const membership = await prisma.workspaceMembership.findFirst({
        where: { userId, workspaceId, status: "active", user: { status: "active" } },
        select: { id: true },
      });
      if (!membership) {
        throw new AppError(403, "forbidden", "Active user workspace membership not found.");
      }

      const tools = await listAuthorizedToolsForAgent(prisma, {
        userId,
        workspaceId,
        agentRole,
        taskId: taskId ?? null,
      });
      return { tools };
    }
  );

  app.post(
    "/internal/v1/users/:userId/connectors/tools/execute",
    { preHandler: authenticateInternal },
    async (request) => {
      const { userId } = paramsSchema.parse(request.params);
      const body = internalExecuteToolSchema.parse(request.body ?? {});

      return executeConnectorTool(
        prisma,
        { userId, workspaceId: body.workspaceId },
        body,
        runtime
      );
    }
  );
}

