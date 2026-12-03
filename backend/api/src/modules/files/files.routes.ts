import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { projectIdParamsSchema } from "../projects/projects.schemas.js";
import { requireOwnedProject } from "../projects/projects.service.js";
import type { ObjectStorage } from "../storage/storage.interface.js";
import {
  createUploadSchema,
  fileIdParamsSchema,
  getFileQuerySchema,
  listFilesQuerySchema,
  moveFileSchema,
} from "./files.schemas.js";
import {
  completeFileUpload,
  createFileUpload,
  deleteFile,
  getFile,
  getFileDownloadUrl,
  listFiles,
  moveFileToProject,
  reprocessFile,
  type FileProcessingEnqueuer,
  type FileServiceConfig,
} from "./files.service.js";

export function registerFileRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  authenticate: preHandlerHookHandler,
  storage: ObjectStorage,
  config: FileServiceConfig,
  queue?: FileProcessingEnqueuer
): void {
  const pre = { preHandler: authenticate };

  app.post("/api/v1/files/uploads", pre, async (request, reply) => {
    const body = createUploadSchema.parse(request.body ?? {});
    const result = await createFileUpload(prisma, storage, config, request.authContext!, body);
    return reply.code(201).send(result);
  });

  app.post("/api/v1/files/:fileId/complete", pre, async (request, reply) => {
    const { fileId } = fileIdParamsSchema.parse(request.params);
    const result = await completeFileUpload(prisma, storage, request.authContext!, fileId, queue);
    return reply.code(result.enqueued ? 202 : 200).send(result);
  });

  app.get("/api/v1/files", pre, async (request) => {
    const query = listFilesQuerySchema.parse(request.query ?? {});
    return listFiles(prisma, request.authContext!, query);
  });

  app.get("/api/v1/projects/:projectId/files", pre, async (request) => {
    const { projectId } = projectIdParamsSchema.parse(request.params);
    await requireOwnedProject(prisma, request.authContext!, projectId, { allowArchived: true });
    const query = listFilesQuerySchema.parse(request.query ?? {});
    return listFiles(prisma, request.authContext!, { ...query, projectId });
  });

  app.get("/api/v1/files/:fileId", pre, async (request) => {
    const { fileId } = fileIdParamsSchema.parse(request.params);
    const { includeText } = getFileQuerySchema.parse(request.query ?? {});
    return getFile(prisma, request.authContext!, fileId, includeText);
  });

  app.get("/api/v1/files/:fileId/download-url", pre, async (request) => {
    const { fileId } = fileIdParamsSchema.parse(request.params);
    return getFileDownloadUrl(prisma, storage, config, request.authContext!, fileId);
  });

  app.patch("/api/v1/files/:fileId/project", pre, async (request) => {
    const { fileId } = fileIdParamsSchema.parse(request.params);
    const body = moveFileSchema.parse(request.body ?? {});
    return moveFileToProject(prisma, request.authContext!, fileId, body.projectId);
  });

  app.post("/api/v1/files/:fileId/reprocess", pre, async (request, reply) => {
    const { fileId } = fileIdParamsSchema.parse(request.params);
    const result = await reprocessFile(prisma, request.authContext!, fileId, queue);
    return reply.code(202).send(result);
  });

  app.delete("/api/v1/files/:fileId", pre, async (request) => {
    const { fileId } = fileIdParamsSchema.parse(request.params);
    return deleteFile(prisma, storage, request.authContext!, fileId);
  });
}
