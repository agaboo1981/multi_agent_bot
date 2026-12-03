import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import {
  listWorkspacesQuerySchema,
  patchWorkspaceSchema,
  workspaceIdParamsSchema,
} from "./workspaces.schemas.js";
import {
  getCurrentWorkspace,
  getWorkspaceById,
  listWorkspaces,
  updateWorkspace,
} from "./workspaces.service.js";

export function registerWorkspaceRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  authenticate: preHandlerHookHandler
): void {
  app.get(
    "/api/v1/workspaces/current",
    { preHandler: authenticate },
    async (request) => {
      return getCurrentWorkspace(prisma, request.authContext!);
    }
  );

  app.get("/api/v1/workspaces", { preHandler: authenticate }, async (request) => {
    const query = listWorkspacesQuerySchema.parse(request.query ?? {});
    return listWorkspaces(prisma, request.authContext!, query);
  });

  app.get(
    "/api/v1/workspaces/:workspaceId",
    { preHandler: authenticate },
    async (request) => {
      const { workspaceId } = workspaceIdParamsSchema.parse(request.params);
      return getWorkspaceById(prisma, request.authContext!, workspaceId);
    }
  );

  app.patch(
    "/api/v1/workspaces/:workspaceId",
    { preHandler: authenticate },
    async (request) => {
      const { workspaceId } = workspaceIdParamsSchema.parse(request.params);
      const body = patchWorkspaceSchema.parse(request.body ?? {});
      return updateWorkspace(prisma, request.authContext!, workspaceId, body);
    }
  );
}
