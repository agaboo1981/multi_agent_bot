import { Prisma, type PrismaClient, type WorkspaceFile } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { AppError } from "../../shared/errors.js";
import type { AuthContext } from "../auth/auth.guard.js";
import { resolveUserEntitlements } from "../billing/entitlements.service.js";
import { requireOwnedProject } from "../projects/projects.service.js";
import type { ObjectStorage } from "../storage/storage.interface.js";
import {
  DocumentExtractionError,
  extractDocument,
  getSupportedExtension,
  isDeclaredMimeAllowed,
  MIME_BY_EXTENSION,
  sha256OfBuffer,
  validateMagicBytes,
} from "./document-extractor.js";
import type { CreateUploadInput, ListFilesQuery } from "./files.schemas.js";

export interface FileProcessingEnqueuer {
  add(
    name: string,
    data: { jobId: string },
    opts?: { jobId?: string }
  ): Promise<unknown>;
}

export interface FileServiceConfig {
  maxUploadBytes: number;
  signedUrlTtlSeconds: number;
}

const ACTIVE_STATUSES = ["uploaded", "processing", "processed", "failed"] as const;

export function serializeFile(file: WorkspaceFile, includeText = false) {
  return {
    id: file.id,
    workspaceId: file.workspaceId,
    projectId: file.projectId,
    specialistTaskId: file.specialistTaskId,
    filename: file.originalFilename,
    sanitizedFilename: file.sanitizedFilename,
    mimeType: file.mimeType,
    detectedMimeType: file.detectedMimeType,
    extension: file.extension,
    sizeBytes: Number(file.sizeBytes),
    checksumSha256: file.checksumSha256,
    status: file.status,
    processingStatus: file.processingStatus,
    summary: file.extractedSummary,
    metadata: file.extractedMetadataJson,
    processingError: file.processingError,
    ...(includeText ? { extractedText: file.extractedText } : {}),
    uploadedAt: file.uploadedAt?.toISOString() ?? null,
    processedAt: file.processedAt?.toISOString() ?? null,
    createdAt: file.createdAt.toISOString(),
    updatedAt: file.updatedAt.toISOString(),
  };
}

export function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "file";
  const cleaned = base
    .normalize("NFKC")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[^A-Za-z0-9._ -]/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[.\s]+/, "")
    .trim();
  const truncated = cleaned.length > 120 ? cleaned.slice(-120) : cleaned;
  return truncated || "file";
}

async function getOwnedFile(
  prisma: PrismaClient,
  auth: AuthContext,
  fileId: string
): Promise<WorkspaceFile> {
  const file = await prisma.workspaceFile.findFirst({
    where: {
      id: fileId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      deletedAt: null,
      status: { not: "deleted" },
    },
  });
  if (!file) throw new AppError(404, "file_not_found", "File not found.");
  return file;
}

async function assertStorageQuota(
  prisma: PrismaClient,
  auth: AuthContext,
  additionalBytes: number
): Promise<void> {
  const ent = await resolveUserEntitlements(prisma, auth.userId, auth.workspaceId);
  if (ent.quotas.storageUsedBytes + additionalBytes > ent.limits.maxFileStorageBytes) {
    throw new AppError(
      402,
      "storage_limit_exceeded",
      `Workspace file storage limit (${ent.limits.maxFileStorageBytes} bytes) exceeded.`
    );
  }
}

export async function createFileUpload(
  prisma: PrismaClient,
  storage: ObjectStorage,
  config: FileServiceConfig,
  auth: AuthContext,
  input: CreateUploadInput
) {
  const ext = getSupportedExtension(input.filename);
  if (!ext) {
    throw new AppError(
      415,
      "unsupported_file_type",
      "Supported file types: pdf, txt, md, docx, csv, xlsx."
    );
  }
  if (!isDeclaredMimeAllowed(ext, input.mimeType)) {
    throw new AppError(415, "unsupported_file_type", "MIME type does not match the file extension.");
  }
  if (input.sizeBytes > config.maxUploadBytes) {
    throw new AppError(
      413,
      "file_too_large",
      `Files may not exceed ${config.maxUploadBytes} bytes.`
    );
  }
  if (input.projectId) {
    await requireOwnedProject(prisma, auth, input.projectId);
  }
  if (input.taskId) {
    const task = await prisma.specialistTask.findFirst({
      where: { id: input.taskId, userId: auth.userId, workspaceId: auth.workspaceId },
      select: { id: true },
    });
    if (!task) throw new AppError(404, "task_not_found", "Task not found.");
  }
  await assertStorageQuota(prisma, auth, input.sizeBytes);

  const id = randomUUID();
  const sanitized = sanitizeFilename(input.filename);
  const key = `ws/${auth.workspaceId}/files/${id}/${sanitized.replace(/ /g, "_")}`;
  const expiresAt = new Date(Date.now() + config.signedUrlTtlSeconds * 1000);

  const file = await prisma.workspaceFile.create({
    data: {
      id,
      workspaceId: auth.workspaceId,
      userId: auth.userId,
      projectId: input.projectId ?? null,
      specialistTaskId: input.taskId ?? null,
      originalFilename: input.filename.slice(0, 255),
      sanitizedFilename: sanitized,
      mimeType: input.mimeType.toLowerCase().split(";")[0]!.trim(),
      extension: ext,
      sizeBytes: BigInt(input.sizeBytes),
      storageProvider: storage.provider,
      storageBucket: storage.bucket,
      storageKey: key,
      status: "pending_upload",
      uploadExpiresAt: expiresAt,
    },
  });

  const upload = await storage.createSignedUploadUrl(key, {
    contentType: input.mimeType !== "application/octet-stream" ? input.mimeType : undefined,
    contentLength: input.sizeBytes,
    expiresInSeconds: config.signedUrlTtlSeconds,
  });

  return { file: serializeFile(file), upload };
}

export async function completeFileUpload(
  prisma: PrismaClient,
  storage: ObjectStorage,
  auth: AuthContext,
  fileId: string,
  queue?: FileProcessingEnqueuer
) {
  const file = await getOwnedFile(prisma, auth, fileId);
  if (file.status !== "pending_upload") {
    return { file: serializeFile(file), enqueued: false };
  }

  const fail = async (status: number, code: string, message: string): Promise<never> => {
    await storage.deleteObject(file.storageKey).catch(() => undefined);
    await prisma.workspaceFile.update({
      where: { id: file.id },
      data: {
        status: "failed",
        processingStatus: "failed",
        processingError: `${code}: ${message}`,
      },
    });
    throw new AppError(status, code, message);
  };

  if (file.uploadExpiresAt && file.uploadExpiresAt.getTime() < Date.now()) {
    await fail(410, "upload_expired", "Upload window expired.");
  }
  const head = await storage.headObject(file.storageKey);
  if (!head) {
    throw new AppError(409, "upload_missing", "No uploaded object found for this file.");
  }
  const declared = Number(file.sizeBytes);
  if (head.sizeBytes !== declared) {
    await fail(422, "size_mismatch", "Uploaded size does not match the declared size.");
  }

  const bytes = await storage.getObject(file.storageKey, declared);
  try {
    validateMagicBytes(file.extension as keyof typeof MIME_BY_EXTENSION, bytes);
  } catch (err) {
    if (err instanceof DocumentExtractionError) {
      await fail(422, "invalid_file_content", err.message);
    }
    throw err;
  }

  // Concurrent uploads may have raced past the creation-time quota check.
  const ent = await resolveUserEntitlements(prisma, auth.userId, auth.workspaceId);
  if (ent.quotas.storageUsedBytes + declared > ent.limits.maxFileStorageBytes) {
    await fail(402, "storage_limit_exceeded", "Workspace file storage limit exceeded.");
  }

  const claimed = await prisma.workspaceFile.updateMany({
    where: { id: file.id, status: "pending_upload", deletedAt: null },
    data: {
      status: "uploaded",
      uploadedAt: new Date(),
      checksumSha256: sha256OfBuffer(bytes),
      detectedMimeType: MIME_BY_EXTENSION[file.extension as keyof typeof MIME_BY_EXTENSION],
    },
  });
  if (claimed.count === 0) {
    return { file: serializeFile(await getOwnedFile(prisma, auth, fileId)), enqueued: false };
  }

  const enqueued = await enqueueProcessing(prisma, file, "process-v1", queue);
  const fresh = await getOwnedFile(prisma, auth, fileId);
  return { file: serializeFile(fresh), enqueued };
}

async function enqueueProcessing(
  prisma: PrismaClient,
  file: WorkspaceFile,
  idempotencyKey: string,
  queue?: FileProcessingEnqueuer
): Promise<boolean> {
  let job;
  try {
    job = await prisma.fileProcessingJob.create({
      data: {
        fileId: file.id,
        workspaceId: file.workspaceId,
        userId: file.userId,
        projectId: file.projectId,
        idempotencyKey,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return false;
    }
    throw err;
  }
  await prisma.workspaceFile.update({
    where: { id: file.id },
    data: { processingStatus: "queued", processingError: null },
  });
  if (!queue) return false;
  try {
    await queue.add("process-file", { jobId: job.id }, { jobId: job.id });
    return true;
  } catch {
    await prisma.fileProcessingJob.update({
      where: { id: job.id },
      data: { status: "failed", errorCode: "queue_enqueue_failed" },
    });
    await prisma.workspaceFile.update({
      where: { id: file.id },
      data: { status: "failed", processingStatus: "failed", processingError: "queue_enqueue_failed" },
    });
    throw new AppError(503, "file_queue_unavailable", "File processing queue is unavailable.");
  }
}

export async function reprocessFile(
  prisma: PrismaClient,
  auth: AuthContext,
  fileId: string,
  queue?: FileProcessingEnqueuer
) {
  const file = await getOwnedFile(prisma, auth, fileId);
  if (!["processed", "failed", "uploaded"].includes(file.status) || !file.uploadedAt) {
    throw new AppError(409, "file_not_reprocessable", "File cannot be reprocessed in its current state.");
  }
  await prisma.workspaceFile.update({
    where: { id: file.id },
    data: { status: "uploaded", processingStatus: "queued", processingError: null },
  });
  const enqueued = await enqueueProcessing(prisma, file, `reprocess-${randomUUID()}`, queue);
  return { file: serializeFile(await getOwnedFile(prisma, auth, fileId)), enqueued };
}

export async function listFiles(prisma: PrismaClient, auth: AuthContext, query: ListFilesQuery) {
  if (query.projectId) {
    await requireOwnedProject(prisma, auth, query.projectId, { allowArchived: true });
  }
  const where: Prisma.WorkspaceFileWhereInput = {
    userId: auth.userId,
    workspaceId: auth.workspaceId,
    deletedAt: null,
    status: query.status ?? { in: ["pending_upload", ...ACTIVE_STATUSES] },
    ...(query.projectId ? { projectId: query.projectId } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.workspaceFile.count({ where }),
    prisma.workspaceFile.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: query.offset,
      take: query.limit,
    }),
  ]);
  return {
    items: rows.map((f) => serializeFile(f)),
    pagination: { total, limit: query.limit, offset: query.offset, hasMore: query.offset + rows.length < total },
  };
}

export async function getFile(
  prisma: PrismaClient,
  auth: AuthContext,
  fileId: string,
  includeText = false
) {
  const file = await getOwnedFile(prisma, auth, fileId);
  return { file: serializeFile(file, includeText) };
}

export async function getFileDownloadUrl(
  prisma: PrismaClient,
  storage: ObjectStorage,
  config: FileServiceConfig,
  auth: AuthContext,
  fileId: string
) {
  const file = await getOwnedFile(prisma, auth, fileId);
  if (!(ACTIVE_STATUSES as readonly string[]).includes(file.status)) {
    throw new AppError(409, "file_not_available", "File content is not available.");
  }
  const download = await storage.createSignedDownloadUrl(file.storageKey, {
    expiresInSeconds: config.signedUrlTtlSeconds,
    downloadFilename: file.sanitizedFilename,
  });
  return { fileId: file.id, download };
}

export async function moveFileToProject(
  prisma: PrismaClient,
  auth: AuthContext,
  fileId: string,
  projectId: string | null
) {
  const file = await getOwnedFile(prisma, auth, fileId);
  if (projectId) await requireOwnedProject(prisma, auth, projectId);
  const updated = await prisma.workspaceFile.update({
    where: { id: file.id },
    data: { projectId },
  });
  return { file: serializeFile(updated) };
}

export async function deleteFile(
  prisma: PrismaClient,
  storage: ObjectStorage,
  auth: AuthContext,
  fileId: string
) {
  const file = await getOwnedFile(prisma, auth, fileId);
  await prisma.workspaceFile.update({
    where: { id: file.id },
    data: { status: "deleting", deletedAt: new Date() },
  });
  try {
    await storage.deleteObject(file.storageKey);
    await prisma.workspaceFile.update({
      where: { id: file.id },
      data: {
        status: "deleted",
        extractedText: null,
        extractedSummary: null,
      },
    });
  } catch {
    // Left in `deleting` (already excluded from quota and listings); a sweeper can retry.
  }
  return { deleted: true };
}

// ------------------------------------------------------------------ processing

export type ProcessFileOutcome = "completed" | "failed" | "skipped" | "retry";

export async function processFileJob(
  prisma: PrismaClient,
  storage: ObjectStorage,
  jobId: string
): Promise<ProcessFileOutcome> {
  const job = await prisma.fileProcessingJob.findUnique({
    where: { id: jobId },
    include: { file: true },
  });
  if (!job) return "skipped";
  if (job.status === "completed" || job.status === "skipped") return job.status;

  const file = job.file;
  const startedAt = new Date();
  if (file.deletedAt || file.status === "deleting" || file.status === "deleted") {
    await prisma.fileProcessingJob.update({
      where: { id: job.id },
      data: { status: "skipped", completedAt: new Date() },
    });
    return "skipped";
  }

  await prisma.fileProcessingJob.update({
    where: { id: job.id },
    data: { status: "processing", attempts: { increment: 1 }, startedAt },
  });
  await prisma.workspaceFile.update({
    where: { id: file.id },
    data: { status: "processing", processingStatus: "processing" },
  });

  const finish = async (data: Prisma.FileProcessingJobUpdateInput) =>
    prisma.fileProcessingJob.update({
      where: { id: job.id },
      data: { ...data, completedAt: new Date(), durationMs: Date.now() - startedAt.getTime() },
    });

  try {
    const bytes = await storage.getObject(file.storageKey, Number(file.sizeBytes));
    if (file.checksumSha256 && sha256OfBuffer(bytes) !== file.checksumSha256) {
      throw new DocumentExtractionError("checksum_mismatch", "Stored object changed after upload.");
    }
    const result = extractDocument(file.extension as keyof typeof MIME_BY_EXTENSION, bytes);
    const updated = await prisma.workspaceFile.updateMany({
      where: { id: file.id, deletedAt: null },
      data: {
        status: "processed",
        processingStatus: "completed",
        detectedMimeType: result.detectedMimeType,
        extractedText: result.text,
        extractedSummary: result.summary,
        extractedMetadataJson: result.metadata as Prisma.InputJsonValue,
        processingError: null,
        processedAt: new Date(),
      },
    });
    await finish({ status: updated.count > 0 ? "completed" : "skipped" });
    return updated.count > 0 ? "completed" : "skipped";
  } catch (err) {
    if (err instanceof DocumentExtractionError) {
      await prisma.workspaceFile.updateMany({
        where: { id: file.id, deletedAt: null },
        data: {
          status: "failed",
          processingStatus: "failed",
          processingError: `${err.code}: ${err.message}`,
        },
      });
      await finish({ status: "failed", errorCode: err.code, errorMessage: err.message });
      return "failed";
    }
    const attempts = job.attempts + 1;
    const message = err instanceof Error ? err.message.slice(0, 500) : "unknown error";
    if (attempts < job.maxAttempts) {
      await prisma.fileProcessingJob.update({
        where: { id: job.id },
        data: { status: "queued", errorCode: "transient_error", errorMessage: message },
      });
      await prisma.workspaceFile.update({
        where: { id: file.id },
        data: { status: "uploaded", processingStatus: "queued" },
      });
      return "retry";
    }
    await prisma.workspaceFile.updateMany({
      where: { id: file.id, deletedAt: null },
      data: { status: "failed", processingStatus: "failed", processingError: "processing_failed" },
    });
    await finish({ status: "failed", errorCode: "processing_failed", errorMessage: message });
    return "failed";
  }
}
