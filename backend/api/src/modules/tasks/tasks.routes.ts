import type { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import type { SpecialistTaskJobData } from "./task.queue.js";
import {
  approvalDecisionSchema,
  approvalIdParamsSchema,
  createTaskSchema,
  listApprovalsQuerySchema,
  moveTaskProjectSchema,
  listTasksQuerySchema,
  taskApprovalParamsSchema,
  taskIdParamsSchema,
} from "./tasks.schemas.js";
import {
  cancelTask,
  getTaskDetail,
  getTaskResult,
  listApprovals,
  listTasks,
  moveTaskToProject,
  resolveApproval,
  resumeTask,
  submitTaskThroughTwin,
} from "./tasks.service.js";
import { listSpecialistTeams } from "./teams.catalog.js";

export function registerTaskRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  authenticate: preHandlerHookHandler,
  specialistTaskQueue?: Queue<SpecialistTaskJobData>
): void {
  app.get("/api/v1/teams", { preHandler: authenticate }, async () => {
    return { teams: listSpecialistTeams() };
  });

  app.post("/api/v1/tasks", { preHandler: authenticate }, async (request, reply) => {
    const body = createTaskSchema.parse(request.body ?? {});
    const result = await submitTaskThroughTwin(
      prisma,
      request.authContext!,
      body,
      specialistTaskQueue
    );

    if (result.decision === "delegated" && !result.deduplicated) {
      return reply.code(202).send(result);
    }
    return reply.code(200).send(result);
  });

  app.get("/api/v1/tasks", { preHandler: authenticate }, async (request) => {
    const query = listTasksQuerySchema.parse(request.query);
    const items = await listTasks(prisma, request.authContext!, query);
    return { items };
  });

  app.get("/api/v1/tasks/:taskId", { preHandler: authenticate }, async (request) => {
    const { taskId } = taskIdParamsSchema.parse(request.params);
    return getTaskDetail(prisma, request.authContext!, taskId);
  });

  app.patch(
    "/api/v1/tasks/:taskId/project",
    { preHandler: authenticate },
    async (request) => {
      const { taskId } = taskIdParamsSchema.parse(request.params);
      const body = moveTaskProjectSchema.parse(request.body ?? {});
      return moveTaskToProject(prisma, request.authContext!, taskId, body.projectId);
    }
  );

  app.get(
    "/api/v1/tasks/:taskId/result",
    { preHandler: authenticate },
    async (request) => {
      const { taskId } = taskIdParamsSchema.parse(request.params);
      return getTaskResult(prisma, request.authContext!, taskId);
    }
  );

  app.post(
    "/api/v1/tasks/:taskId/cancel",
    { preHandler: authenticate },
    async (request) => {
      const { taskId } = taskIdParamsSchema.parse(request.params);
      const task = await cancelTask(prisma, request.authContext!, taskId);
      return { task };
    }
  );

  app.post(
    "/api/v1/tasks/:taskId/resume",
    { preHandler: authenticate },
    async (request) => {
      const { taskId } = taskIdParamsSchema.parse(request.params);
      return resumeTask(
        prisma,
        request.authContext!,
        taskId,
        specialistTaskQueue
      );
    }
  );

  app.get("/api/v1/approvals", { preHandler: authenticate }, async (request) => {
    const query = listApprovalsQuerySchema.parse(request.query);
    const items = await listApprovals(prisma, request.authContext!, query);
    return { items };
  });

  app.post(
    "/api/v1/approvals/:approvalId/approve",
    { preHandler: authenticate },
    async (request) => {
      const { approvalId } = approvalIdParamsSchema.parse(request.params);
      const body = approvalDecisionSchema.parse(request.body ?? {});
      return resolveApproval(
        prisma,
        request.authContext!,
        { approvalId },
        "approved",
        body.note ?? body.decisionNote,
        specialistTaskQueue
      );
    }
  );

  app.post(
    "/api/v1/approvals/:approvalId/reject",
    { preHandler: authenticate },
    async (request) => {
      const { approvalId } = approvalIdParamsSchema.parse(request.params);
      const body = approvalDecisionSchema.parse(request.body ?? {});
      return resolveApproval(
        prisma,
        request.authContext!,
        { approvalId },
        "rejected",
        body.note ?? body.decisionNote,
        specialistTaskQueue
      );
    }
  );

  app.post(
    "/api/v1/tasks/:taskId/approvals/:approvalId/approve",
    { preHandler: authenticate },
    async (request) => {
      const { taskId, approvalId } = taskApprovalParamsSchema.parse(request.params);
      const body = approvalDecisionSchema.parse(request.body ?? {});
      return resolveApproval(
        prisma,
        request.authContext!,
        { taskId, approvalId },
        "approved",
        body.note ?? body.decisionNote,
        specialistTaskQueue
      );
    }
  );

  app.post(
    "/api/v1/tasks/:taskId/approvals/:approvalId/reject",
    { preHandler: authenticate },
    async (request) => {
      const { taskId, approvalId } = taskApprovalParamsSchema.parse(request.params);
      const body = approvalDecisionSchema.parse(request.body ?? {});
      return resolveApproval(
        prisma,
        request.authContext!,
        { taskId, approvalId },
        "rejected",
        body.note ?? body.decisionNote,
        specialistTaskQueue
      );
    }
  );
}
