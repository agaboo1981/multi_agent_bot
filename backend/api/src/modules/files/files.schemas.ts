import { z } from "zod";

export const fileIdParamsSchema = z.object({
  fileId: z.string().uuid(),
});

export const createUploadSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(120).default("application/octet-stream"),
  sizeBytes: z.coerce.number().int().min(1),
  projectId: z.string().uuid().nullable().optional(),
  taskId: z.string().uuid().nullable().optional(),
});

export type CreateUploadInput = z.infer<typeof createUploadSchema>;

export const listFilesQuerySchema = z.object({
  projectId: z.string().uuid().optional(),
  status: z
    .enum(["pending_upload", "uploaded", "processing", "processed", "failed"])
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

export type ListFilesQuery = z.infer<typeof listFilesQuerySchema>;

export const getFileQuerySchema = z.object({
  includeText: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
});

export const moveFileSchema = z.object({
  projectId: z.string().uuid().nullable(),
});
