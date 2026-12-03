import { z } from "zod";

export const workspaceIdParamsSchema = z.object({
  workspaceId: z.string().uuid(),
});

export const listWorkspacesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
  includeArchived: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
});

export type ListWorkspacesQuery = z.infer<typeof listWorkspacesQuerySchema>;

export const patchWorkspaceSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    settings: z.record(z.unknown()).optional(),
    settingsJson: z.record(z.unknown()).optional(),
  })
  .refine(
    (v) =>
      v.name !== undefined ||
      v.description !== undefined ||
      v.settings !== undefined ||
      v.settingsJson !== undefined,
    { message: "Provide name, description, or settings to update." }
  );

export type PatchWorkspaceInput = z.infer<typeof patchWorkspaceSchema>;
