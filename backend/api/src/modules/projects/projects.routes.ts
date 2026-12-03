import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import {
  associateResourceSchema,
  createProjectSchema,
  getProjectContextQuerySchema,
  listProjectsQuerySchema,
  patchProjectContextSchema,
  patchProjectSchema,
  projectIdParamsSchema,
  projectResourcesQuerySchema,
} from "./projects.schemas.js";
import {
  archiveProject,
  associateResource,
  createProject,
  deleteProject,
  getProject,
  getProjectContext,
  listProjectConversations,
  listProjects,
  listProjectTasks,
  patchProject,
  patchProjectContext,
  restoreProject,
} from "./projects.service.js";

export function registerProjectRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  authenticate: preHandlerHookHandler
): void {
  const pre = { preHandler: authenticate };

  app.post("/api/v1/projects", pre, async (request, reply) => {
    const body = createProjectSchema.parse(request.body ?? {});
    return reply.code(201).send(await createProject(prisma, request.authContext!, body));
  });

  app.get("/api/v1/projects", pre, async (request) => {
    const query = listProjectsQuerySchema.parse(request.query ?? {});
    return listProjects(prisma, request.authContext!, query);
  });

  app.get("/api/v1/projects/:projectId", pre, async (request) => {
    const { projectId } = projectIdParamsSchema.parse(request.params);
    return getProject(prisma, request.authContext!, projectId);
  });

  app.patch("/api/v1/projects/:projectId", pre, async (request) => {
    const { projectId } = projectIdParamsSchema.parse(request.params);
    const body = patchProjectSchema.parse(request.body ?? {});
    return patchProject(prisma, request.authContext!, projectId, body);
  });

  app.delete("/api/v1/projects/:projectId", pre, async (request) => {
    const { projectId } = projectIdParamsSchema.parse(request.params);
    return deleteProject(prisma, request.authContext!, projectId);
  });

  app.post("/api/v1/projects/:projectId/archive", pre, async (request) => {
    const { projectId } = projectIdParamsSchema.parse(request.params);
    return archiveProject(prisma, request.authContext!, projectId);
  });

  app.post("/api/v1/projects/:projectId/restore", pre, async (request) => {
    const { projectId } = projectIdParamsSchema.parse(request.params);
    return restoreProject(prisma, request.authContext!, projectId);
  });

  app.get("/api/v1/projects/:projectId/context", pre, async (request) => {
    const { projectId } = projectIdParamsSchema.parse(request.params);
    const { includeHistory } = getProjectContextQuerySchema.parse(request.query ?? {});
    return getProjectContext(prisma, request.authContext!, projectId, includeHistory);
  });

  app.patch("/api/v1/projects/:projectId/context", pre, async (request) => {
    const { projectId } = projectIdParamsSchema.parse(request.params);
    const body = patchProjectContextSchema.parse(request.body ?? {});
    return patchProjectContext(prisma, request.authContext!, projectId, body);
  });

  app.get("/api/v1/projects/:projectId/conversations", pre, async (request) => {
    const { projectId } = projectIdParamsSchema.parse(request.params);
    const query = projectResourcesQuerySchema.parse(request.query ?? {});
    return listProjectConversations(prisma, request.authContext!, projectId, query);
  });

  app.get("/api/v1/projects/:projectId/tasks", pre, async (request) => {
    const { projectId } = projectIdParamsSchema.parse(request.params);
    const query = projectResourcesQuerySchema.parse(request.query ?? {});
    return listProjectTasks(prisma, request.authContext!, projectId, query);
  });

  app.post("/api/v1/projects/:projectId/resources", pre, async (request) => {
    const { projectId } = projectIdParamsSchema.parse(request.params);
    const body = associateResourceSchema.parse(request.body ?? {});
    return associateResource(prisma, request.authContext!, projectId, body);
  });
}
