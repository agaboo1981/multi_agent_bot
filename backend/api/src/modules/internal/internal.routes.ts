import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { z } from "zod";
import { AppError } from "../../shared/errors.js";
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

export function registerInternalRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  authenticateInternal: preHandlerHookHandler,
  runtime: ConnectorRuntimeOptions = {}
): void {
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

