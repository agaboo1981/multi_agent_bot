import { z } from "zod";

export const connectorCategorySchema = z.enum(["native", "mcp", "managed"]);
export const connectorAuthTypeSchema = z.enum([
  "oauth2",
  "api_key",
  "bearer_token",
  "custom_header",
  "none",
]);
export const mcpTransportSchema = z.enum(["streamable_http", "legacy_sse"]);
export const connectorRiskLevelSchema = z.enum([
  "read_only",
  "low_risk_write",
  "consequential_write",
  "destructive",
]);
export const permissionEffectSchema = z.enum(["allow", "deny"]);
export const permissionAccessModeSchema = z.enum(["read_only", "read_write"]);

export const connectionIdParamsSchema = z.object({
  connectionId: z.string().uuid(),
});

export const connectionToolParamsSchema = z.object({
  connectionId: z.string().uuid(),
  toolId: z.string().uuid(),
});

export const toolIdParamsSchema = z.object({
  toolId: z.string().uuid(),
});

export const permissionIdParamsSchema = z.object({
  permissionId: z.string().uuid(),
});

export const executionIdParamsSchema = z.object({
  executionId: z.string().uuid(),
});

export const credentialsPayloadSchema = z.object({
  accessToken: z.string().min(1).max(4096).optional(),
  refreshToken: z.string().min(1).max(4096).optional(),
  tokenType: z.string().min(1).max(64).optional(),
  apiKey: z.string().min(1).max(4096).optional(),
  bearerToken: z.string().min(1).max(4096).optional(),
  headerName: z.string().min(1).max(128).optional(),
  headerValue: z.string().min(1).max(4096).optional(),
  expiresAt: z.string().datetime().optional(),
  expiresIn: z.number().int().positive().max(315360000).optional(),
  scopes: z.array(z.string().min(1).max(160)).max(50).optional(),
});

export const createConnectionSchema = z.object({
  providerKey: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1000).optional(),
  authType: connectorAuthTypeSchema,
  scopes: z.array(z.string().trim().min(1).max(160)).max(40).optional(),
  redirectUri: z.string().trim().url().max(500).optional(),
  mcpServerUrl: z.string().trim().url().max(1000).optional(),
  mcpTransport: mcpTransportSchema.optional(),
  rateLimitPerMinute: z.number().int().min(1).max(600).default(30),
  config: z.record(z.string(), z.unknown()).optional(),
  credentials: credentialsPayloadSchema.optional(),
  discoverTools: z.boolean().default(true),
});

export const completeConnectionSchema = z.object({
  state: z.string().min(8).max(512).optional(),
  code: z.string().min(1).max(4096).optional(),
  redirectUri: z.string().trim().url().max(500).optional(),
  credentials: credentialsPayloadSchema.optional(),
  discoverTools: z.boolean().default(true),
});

export const updateConnectionSchema = z
  .object({
    name: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    mcpServerUrl: z.string().trim().url().max(1000).optional(),
    mcpTransport: mcpTransportSchema.optional(),
    rateLimitPerMinute: z.number().int().min(1).max(600).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    credentials: credentialsPayloadSchema.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "At least one field is required to update a connection.",
  });

export const listConnectionsQuerySchema = z.object({
  providerKey: z.string().trim().min(1).max(80).optional(),
  category: connectorCategorySchema.optional(),
  includeDisconnected: z.coerce.boolean().default(false),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const registerMcpServerSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1000).optional(),
  serverUrl: z.string().trim().url().max(1000),
  transport: mcpTransportSchema.default("streamable_http"),
  authType: z
    .enum(["none", "bearer_token", "api_key", "custom_header", "oauth2"])
    .default("none"),
  credentials: credentialsPayloadSchema.optional(),
  rateLimitPerMinute: z.number().int().min(1).max(600).default(30),
  discoverTools: z.boolean().default(true),
});

export const validateMcpConfigSchema = z.object({
  serverUrl: z.string().trim().url().max(1000),
  transport: mcpTransportSchema.default("streamable_http"),
  authType: z
    .enum(["none", "bearer_token", "api_key", "custom_header", "oauth2"])
    .default("none"),
  credentials: credentialsPayloadSchema.optional(),
  probeConnectivity: z.boolean().default(false),
});

export const updateMcpServerSchema = z
  .object({
    name: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    serverUrl: z.string().trim().url().max(1000).optional(),
    transport: mcpTransportSchema.optional(),
    authType: z
      .enum(["none", "bearer_token", "api_key", "custom_header", "oauth2"])
      .optional(),
    credentials: credentialsPayloadSchema.optional(),
    rateLimitPerMinute: z.number().int().min(1).max(600).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "At least one field is required to update MCP server configuration.",
  });

export const toggleToolSchema = z.object({
  enabled: z.boolean(),
  requiresApprovalOverride: z.boolean().nullable().optional(),
});

export const listToolsQuerySchema = z.object({
  connectionId: z.string().uuid().optional(),
  providerKey: z.string().trim().min(1).max(80).optional(),
  enabledOnly: z.coerce.boolean().default(false),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

export const createPermissionSchema = z
  .object({
    connectionId: z.string().uuid(),
    toolId: z.string().uuid().nullable().optional(),
    agentRole: z.string().trim().min(1).max(100).optional(),
    specialistTaskId: z.string().uuid().nullable().optional(),
    effect: permissionEffectSchema.default("allow"),
    accessMode: permissionAccessModeSchema.default("read_only"),
    requireApproval: z.boolean().nullable().optional(),
  })
  .refine((v) => Boolean(v.agentRole || v.specialistTaskId), {
    message: "Either agentRole or specialistTaskId must be specified.",
  });

export const listPermissionsQuerySchema = z.object({
  connectionId: z.string().uuid().optional(),
  toolId: z.string().uuid().optional(),
  agentRole: z.string().trim().min(1).max(100).optional(),
  specialistTaskId: z.string().uuid().optional(),
  includeRevoked: z.coerce.boolean().default(false),
});

export const listExecutionsQuerySchema = z.object({
  connectionId: z.string().uuid().optional(),
  toolId: z.string().uuid().optional(),
  taskId: z.string().uuid().optional(),
  status: z
    .enum([
      "pending",
      "waiting_for_approval",
      "running",
      "completed",
      "failed",
      "cancelled",
      "rejected",
    ])
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const internalToolsQuerySchema = z.object({
  workspaceId: z.string().uuid(),
  agentRole: z.string().trim().min(1).max(100),
  taskId: z.string().uuid().optional(),
});

export const internalExecuteToolSchema = z.object({
  workspaceId: z.string().uuid(),
  internalToolId: z.string().trim().min(1).max(180),
  arguments: z.record(z.string(), z.unknown()).default({}),
  agentRole: z.string().trim().min(1).max(100),
  taskId: z.string().uuid().nullable().optional(),
  conversationId: z.string().uuid().nullable().optional(),
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
  approvalId: z.string().uuid().nullable().optional(),
});

export type CreateConnectionInput = z.infer<typeof createConnectionSchema>;
export type CompleteConnectionInput = z.infer<typeof completeConnectionSchema>;
export type UpdateConnectionInput = z.infer<typeof updateConnectionSchema>;
export type RegisterMcpServerInput = z.infer<typeof registerMcpServerSchema>;
export type ValidateMcpConfigInput = z.infer<typeof validateMcpConfigSchema>;
export type UpdateMcpServerInput = z.infer<typeof updateMcpServerSchema>;
export type CreatePermissionInput = z.infer<typeof createPermissionSchema>;
export type InternalExecuteToolInput = z.infer<typeof internalExecuteToolSchema>;
