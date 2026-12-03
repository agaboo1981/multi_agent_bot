import { z } from "zod";

export const PROJECT_STATUS_VALUES = [
  "active",
  "paused",
  "completed",
  "archived",
] as const;

export const projectIdParamsSchema = z.object({
  projectId: z.string().uuid(),
});

export const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(160),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must contain lowercase letters, numbers, and hyphens only.")
    .min(2)
    .max(120)
    .optional(),
  description: z.string().trim().max(4000).nullable().optional(),
  instructions: z.string().trim().max(8000).nullable().optional(),
  status: z.enum(["active", "paused", "completed"]).default("active"),
  objectives: z.string().trim().max(4000).nullable().optional(),
  background: z.string().trim().max(6000).nullable().optional(),
  constraints: z.string().trim().max(4000).nullable().optional(),
  requirements: z.string().trim().max(6000).nullable().optional(),
  workingInstructions: z.string().trim().max(8000).nullable().optional(),
});

export type CreateProjectInput = z.infer<typeof createProjectSchema>;

export const listProjectsQuerySchema = z.object({
  status: z.enum(PROJECT_STATUS_VALUES).optional(),
  includeArchived: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

export type ListProjectsQuery = z.infer<typeof listProjectsQuerySchema>;

export const patchProjectSchema = z
  .object({
    name: z.string().trim().min(1).max(160).optional(),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must contain lowercase letters, numbers, and hyphens only.")
      .min(2)
      .max(120)
      .optional(),
    description: z.string().trim().max(4000).nullable().optional(),
    instructions: z.string().trim().max(8000).nullable().optional(),
    status: z.enum(PROJECT_STATUS_VALUES).optional(),
  })
  .refine(
    (v) =>
      v.name !== undefined ||
      v.slug !== undefined ||
      v.description !== undefined ||
      v.instructions !== undefined ||
      v.status !== undefined,
    { message: "Provide at least one project field to update." }
  );

export type PatchProjectInput = z.infer<typeof patchProjectSchema>;

export const projectResourcesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

export type ProjectResourcesQuery = z.infer<typeof projectResourcesQuerySchema>;

export const associateResourceSchema = z.object({
  resourceType: z.enum(["conversation", "task", "file"]),
  resourceId: z.string().uuid(),
});

export type AssociateResourceInput = z.infer<typeof associateResourceSchema>;

export const milestoneItemSchema = z.union([
  z.string().trim().min(1).max(300),
  z.object({
    id: z.string().trim().min(1).max(80).optional(),
    title: z.string().trim().min(1).max(300),
    status: z.enum(["pending", "in_progress", "completed"]).default("pending"),
    dueDate: z.string().trim().max(64).nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
  }),
]);

export const decisionInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  decision: z.string().trim().min(1).max(4000),
  rationale: z.string().trim().max(4000).nullable().optional(),
  supersedesDecisionId: z.string().uuid().optional(),
});

export const patchProjectContextSchema = z
  .object({
    objectives: z.string().trim().max(4000).nullable().optional(),
    background: z.string().trim().max(6000).nullable().optional(),
    constraints: z.string().trim().max(4000).nullable().optional(),
    requirements: z.string().trim().max(6000).nullable().optional(),
    workingInstructions: z.string().trim().max(8000).nullable().optional(),
    milestones: z.array(milestoneItemSchema).max(50).optional(),
    addDecision: decisionInputSchema.optional(),
    decisions: z.array(decisionInputSchema).max(20).optional(),
    supersedeDecision: z
      .object({
        decisionId: z.string().uuid(),
        title: z.string().trim().min(1).max(200),
        decision: z.string().trim().min(1).max(4000),
        rationale: z.string().trim().max(4000).nullable().optional(),
      })
      .optional(),
    revokeDecisionIds: z.array(z.string().uuid()).max(20).optional(),
  })
  .refine(
    (v) =>
      v.objectives !== undefined ||
      v.background !== undefined ||
      v.constraints !== undefined ||
      v.requirements !== undefined ||
      v.workingInstructions !== undefined ||
      v.milestones !== undefined ||
      v.addDecision !== undefined ||
      (v.decisions !== undefined && v.decisions.length > 0) ||
      v.supersedeDecision !== undefined ||
      (v.revokeDecisionIds !== undefined && v.revokeDecisionIds.length > 0),
    { message: "Provide at least one project context field or decision update." }
  );

export type PatchProjectContextInput = z.infer<typeof patchProjectContextSchema>;

export const getProjectContextQuerySchema = z.object({
  includeHistory: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
});
