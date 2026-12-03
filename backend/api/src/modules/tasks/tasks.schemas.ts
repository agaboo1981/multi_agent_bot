import { z } from "zod";
import { PREBUILT_TEAM_KEYS } from "./teams.catalog.js";

export const SPECIALIST_TASK_STATUS_VALUES = [
  "queued",
  "assigned",
  "running",
  "waiting_for_approval",
  "completed",
  "failed",
  "cancelled",
] as const;

export const APPROVAL_STATUS_VALUES = [
  "pending",
  "approved",
  "rejected",
  "expired",
  "cancelled",
] as const;

export const APPROVAL_ACTION_TYPE_VALUES = [
  "external_publication",
  "send_external_message",
  "destructive_file_operation",
  "financial_transaction",
  "resource_modification",
  "sensitive_operation",
] as const;

export const createTaskSchema = z.object({
  request: z.string().trim().min(1).max(8000),
  teamKey: z.enum(PREBUILT_TEAM_KEYS).optional(),
  conversationId: z.string().uuid().optional(),
  projectId: z.string().uuid().optional(),
  projectSlug: z.string().trim().min(1).max(100).optional(),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(400)).max(10).optional(),
  contextRefs: z
    .object({
      memoryIds: z.array(z.string().uuid()).max(15).optional(),
      documentRefs: z.array(z.string().trim().min(1).max(300)).max(10).optional(),
      notes: z.string().trim().max(2000).optional(),
    })
    .optional(),
  idempotencyKey: z.string().trim().min(1).max(120).optional(),
  timeoutMs: z.coerce.number().int().min(5000).max(120000).optional(),
});

export type CreateTaskInput = z.infer<typeof createTaskSchema>;

export const listTasksQuerySchema = z.object({
  status: z.enum(SPECIALIST_TASK_STATUS_VALUES).optional(),
  teamKey: z.enum(PREBUILT_TEAM_KEYS).optional(),
  conversationId: z.string().uuid().optional(),
  projectSlug: z.string().trim().min(1).max(120).optional(),
  projectId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const taskIdParamsSchema = z.object({
  taskId: z.string().uuid(),
});

export const approvalIdParamsSchema = z.object({
  approvalId: z.string().uuid(),
});

export const taskApprovalParamsSchema = z.object({
  taskId: z.string().uuid(),
  approvalId: z.string().uuid(),
});

export const approvalDecisionSchema = z.object({
  note: z.string().trim().max(1000).optional(),
  decisionNote: z.string().trim().max(1000).optional(),
});

export const listApprovalsQuerySchema = z.object({
  status: z.enum(APPROVAL_STATUS_VALUES).optional(),
  taskId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const specialistOutputReferenceSchema = z.object({
  title: z.string().trim().min(1).max(200),
  kind: z.string().trim().min(1).max(64),
  storageRef: z.string().trim().min(1).max(500),
  mimeType: z.string().trim().min(1).max(120).optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  checksum: z.string().trim().min(1).max(128).optional(),
  metadata: z.record(z.unknown()).optional(),
});

export const specialistResultSchema = z.object({
  summary: z.string().trim().min(1),
  workCompleted: z.array(z.string()),
  outputReferences: z.array(specialistOutputReferenceSchema),
  decisionsMade: z.array(z.string()),
  outstandingIssues: z.array(z.string()),
  errorsOrLimitations: z.array(z.string()),
  recommendedNextSteps: z.array(z.string()),
});

export type SpecialistResultPayload = z.infer<typeof specialistResultSchema>;

export const moveTaskProjectSchema = z.object({
  projectId: z.string().uuid().nullable(),
});
