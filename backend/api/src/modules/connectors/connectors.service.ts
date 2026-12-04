import {
  Prisma,
  type ConnectorCategory,
  type ConnectorConnection,
  type ConnectorDefinition,
  type ConnectorRiskLevel,
  type ConnectorTool,
  type PrismaClient,
} from "@prisma/client";
import { AppError } from "../../shared/errors.js";
import {
  containsSensitiveCredential,
  redactSensitiveText,
} from "../../shared/secret-guard.js";
import type { AuthContext } from "../auth/auth.guard.js";
import {
  decryptSecretPayload,
  encryptSecretPayload,
  generateOAuthState,
  generatePkcePair,
  sha256Hex,
} from "./crypto.service.js";
import {
  loadRawConnectionCredentials,
  revokeAndDeleteConnectionCredentials,
  saveConnectionCredentials,
  toMcpAuthConfig,
  toNativeCredentials,
  type CredentialRuntimeOptions,
  type StoredCredentialPayload,
} from "./credentials.service.js";
import {
  closeMcpSession,
  initializeMcpConnection,
  listMcpTools,
  pingMcpServer,
  type McpDiscoveredTool,
  type McpSessionState,
} from "./mcp/mcp.client.js";
import type { ManagedProviderRegistry } from "./managed/managed-provider.registry.js";
import { managedProviderRegistry } from "./managed/managed-provider.registry.js";
import {
  assertNoHeaderCrlf,
  type NativeConnectorKey,
} from "./native/native-provider.interface.js";
import { getNativeProvider, listNativeProviders } from "./native/native.registry.js";
import {
  assertSafeOutboundUrl,
  type NetworkSecurityPolicy,
} from "./network-guard.js";
import { sanitizeUntrustedToolMetadata } from "./schema-validator.js";
import type {
  CompleteConnectionInput,
  CreateConnectionInput,
  RegisterMcpServerInput,
  UpdateConnectionInput,
  UpdateMcpServerInput,
  ValidateMcpConfigInput,
} from "./connectors.schemas.js";

export interface ConnectorRuntimeOptions extends CredentialRuntimeOptions {
  managedProviders?: ManagedProviderRegistry;
  defaultRedirectBaseUrl?: string;
}

export function serializeDefinition(d: ConnectorDefinition) {
  return {
    id: d.id,
    key: d.key,
    category: d.category,
    name: d.name,
    description: d.description,
    authTypes: d.authTypesJson,
    defaultScopes: d.defaultScopesJson,
    isEnabled: d.isEnabled,
    metadata: d.metadataJson,
  };
}

export function serializeConnection(c: ConnectorConnection) {
  return {
    id: c.id,
    definitionId: c.definitionId,
    providerKey: c.providerKey,
    category: c.category,
    userId: c.userId,
    workspaceId: c.workspaceId,
    name: c.name,
    description: c.description,
    externalAccountId: c.externalAccountId,
    externalAccountLabel: c.externalAccountLabel,
    authType: c.authType,
    authStatus: c.authStatus,
    connectionStatus: c.connectionStatus,
    mcpServerUrl: c.mcpServerUrl,
    mcpTransport: c.mcpTransport,
    mcpProtocolVersion: c.mcpProtocolVersion,
    mcpCapabilities: c.mcpCapabilitiesJson,
    config: c.configJson,
    scopes: c.scopesJson,
    managedProviderKey: c.managedProviderKey,
    rateLimitPerMinute: c.rateLimitPerMinute,
    lastHealthCheckAt: c.lastHealthCheckAt?.toISOString() ?? null,
    lastHealthStatus: c.lastHealthStatus,
    lastToolSyncAt: c.lastToolSyncAt?.toISOString() ?? null,
    lastErrorCode: c.lastErrorCode,
    lastErrorMessage: c.lastErrorMessage ? redactSensitiveText(c.lastErrorMessage) : null,
    disconnectedAt: c.disconnectedAt?.toISOString() ?? null,
    revokedAt: c.revokedAt?.toISOString() ?? null,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

export function serializeTool(t: ConnectorTool) {
  return {
    id: t.id,
    connectionId: t.connectionId,
    workspaceId: t.workspaceId,
    internalToolId: t.internalToolId,
    providerToolName: t.providerToolName,
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchemaJson,
    schemaHash: t.schemaHash,
    schemaChangedAt: t.schemaChangedAt?.toISOString() ?? null,
    riskLevel: t.riskLevel,
    requiredPermissions: t.requiredPermissionsJson,
    requiresApprovalOverride: t.requiresApprovalOverride,
    isEnabled: t.isEnabled,
    isAvailable: t.isAvailable,
    isIdempotent: t.isIdempotent,
    isUntrustedMetadata: t.isUntrustedMetadata,
    metadataWarnings: t.metadataWarningsJson,
    lastDiscoveredAt: t.lastDiscoveredAt.toISOString(),
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

function buildInternalToolId(
  conn: Pick<ConnectorConnection, "id" | "category" | "providerKey">,
  providerToolName: string
): string {
  const shortId = conn.id.replace(/-/g, "").slice(0, 8);
  const safeTool = providerToolName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  if (conn.category === "mcp") {
    return `mcp.${shortId}.${safeTool}`;
  }
  const safeProvider = conn.providerKey.replace(/[^a-z0-9_-]/gi, "_").toLowerCase();
  return `${conn.category}.${safeProvider}.${shortId}.${safeTool}`.slice(0, 180);
}

function rejectSecretsInConfig(config: Record<string, unknown> | undefined): void {
  if (!config) return;
  if (containsSensitiveCredential(JSON.stringify(config))) {
    throw new AppError(
      400,
      "sensitive_credential_rejected",
      "Connector config must not contain raw secrets or credentials."
    );
  }
}

function validateAndNormalizeCredentials(
  authType: CreateConnectionInput["authType"],
  creds: CreateConnectionInput["credentials"] | undefined
): StoredCredentialPayload {
  if (authType === "none") {
    return { authType: "none" };
  }
  if (!creds) {
    throw new AppError(400, "credentials_required", `Credentials are required for authType '${authType}'.`);
  }
  if (authType === "bearer_token") {
    const token = creds.bearerToken ?? creds.accessToken ?? creds.apiKey;
    if (!token) throw new AppError(400, "credentials_required", "bearerToken is required.");
    assertNoHeaderCrlf(token, "bearerToken");
    return { authType, bearerToken: token };
  }
  if (authType === "api_key") {
    const apiKey = creds.apiKey ?? creds.bearerToken ?? creds.accessToken;
    if (!apiKey) throw new AppError(400, "credentials_required", "apiKey is required.");
    assertNoHeaderCrlf(apiKey, "apiKey");
    if (creds.headerName) assertNoHeaderCrlf(creds.headerName, "headerName");
    return { authType, apiKey, headerName: creds.headerName ?? "x-api-key" };
  }
  if (authType === "custom_header") {
    if (!creds.headerName || !creds.headerValue) {
      throw new AppError(400, "credentials_required", "headerName and headerValue are required.");
    }
    assertNoHeaderCrlf(creds.headerName, "headerName");
    assertNoHeaderCrlf(creds.headerValue, "headerValue");
    return { authType, headerName: creds.headerName, headerValue: creds.headerValue };
  }
  // Direct token injection for oauth2 (non-interactive token provisioning)
  if (!creds.accessToken) {
    throw new AppError(400, "credentials_required", "accessToken is required.");
  }
  assertNoHeaderCrlf(creds.accessToken, "accessToken");
  return {
    authType: "oauth2",
    accessToken: creds.accessToken,
    refreshToken: creds.refreshToken,
    tokenType: creds.tokenType ?? "Bearer",
    expiresAt:
      creds.expiresAt ??
      (creds.expiresIn ? new Date(Date.now() + creds.expiresIn * 1000).toISOString() : null),
    scopes: creds.scopes,
  };
}

export async function ensureConnectorDefinitions(prisma: PrismaClient): Promise<void> {
  const nativeDefs = listNativeProviders().map((p) => ({
    key: p.key,
    category: "native" as ConnectorCategory,
    name: p.name,
    description: p.description,
    authTypesJson: [...p.authTypes],
    defaultScopesJson: [...p.defaultScopes],
    isEnabled: true,
    metadataJson: { toolCount: p.tools.length },
  }));

  const coreDefs = [
    ...nativeDefs,
    {
      key: "byo_mcp",
      category: "mcp" as ConnectorCategory,
      name: "Bring Your Own MCP",
      description:
        "Connect external remote Model Context Protocol (MCP) servers over Streamable HTTP or legacy SSE.",
      authTypesJson: ["none", "bearer_token", "api_key", "custom_header", "oauth2"],
      defaultScopesJson: [],
      isEnabled: true,
      metadataJson: { transports: ["streamable_http", "legacy_sse"] },
    },
    {
      key: "managed_adapter",
      category: "managed" as ConnectorCategory,
      name: "Optional Managed Connector Adapter",
      description:
        "Provider-independent adapter slot for optional third-party managed integration brokers (disabled unless configured).",
      authTypesJson: ["oauth2", "api_key"],
      defaultScopesJson: [],
      isEnabled: true,
      metadataJson: { optional: true },
    },
  ];

  for (const def of coreDefs) {
    try {
      await prisma.connectorDefinition.upsert({
        where: { key: def.key },
        update: {
          name: def.name,
          description: def.description,
          authTypesJson: def.authTypesJson as object,
          defaultScopesJson: def.defaultScopesJson as object,
          metadataJson: def.metadataJson as object,
        },
        create: def,
      });
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) {
        throw err;
      }
    }
  }
}

export async function listConnectorCatalog(
  prisma: PrismaClient,
  runtime: ConnectorRuntimeOptions = {}
) {
  await ensureConnectorDefinitions(prisma);
  const defs = await prisma.connectorDefinition.findMany({
    where: { isEnabled: true },
    orderBy: [{ category: "asc" }, { name: "asc" }],
  });
  const registry = runtime.managedProviders ?? managedProviderRegistry;
  return {
    connectors: defs.map(serializeDefinition),
    managedProviders: registry.list().map((m) => ({
      key: m.key,
      name: m.name,
      description: m.description ?? null,
      configured: m.isConfigured(),
    })),
  };
}

export async function requireOwnedConnection(
  prisma: PrismaClient,
  auth: Pick<AuthContext, "userId" | "workspaceId">,
  connectionId: string
): Promise<ConnectorConnection> {
  const conn = await prisma.connectorConnection.findFirst({
    where: {
      id: connectionId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
    },
  });
  if (!conn) {
    throw new AppError(404, "connection_not_found", "Connector connection not found.");
  }
  return conn;
}

export async function listConnections(
  prisma: PrismaClient,
  auth: AuthContext,
  query: {
    providerKey?: string;
    category?: ConnectorCategory;
    includeDisconnected?: boolean;
    limit: number;
    offset: number;
  }
) {
  const where: Prisma.ConnectorConnectionWhereInput = {
    userId: auth.userId,
    workspaceId: auth.workspaceId,
    ...(query.providerKey ? { providerKey: query.providerKey } : {}),
    ...(query.category ? { category: query.category } : {}),
    ...(query.includeDisconnected
      ? {}
      : { connectionStatus: { notIn: ["disconnected", "revoked"] } }),
  };

  const [total, rows] = await Promise.all([
    prisma.connectorConnection.count({ where }),
    prisma.connectorConnection.findMany({
      where,
      orderBy: [{ createdAt: "desc" }],
      skip: query.offset,
      take: query.limit,
    }),
  ]);

  return {
    items: rows.map(serializeConnection),
    pagination: {
      total,
      limit: query.limit,
      offset: query.offset,
      hasMore: query.offset + rows.length < total,
    },
  };
}

export async function getConnectionDetail(
  prisma: PrismaClient,
  auth: AuthContext,
  connectionId: string
) {
  const conn = await requireOwnedConnection(prisma, auth, connectionId);
  const tools = await prisma.connectorTool.findMany({
    where: { connectionId: conn.id, workspaceId: auth.workspaceId },
    orderBy: [{ name: "asc" }],
  });
  return {
    connection: serializeConnection(conn),
    tools: tools.map(serializeTool),
  };
}

interface DiscoveredToolDraft {
  providerToolName: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  schemaHash: string;
  warnings: string[];
  riskLevel: ConnectorRiskLevel;
  requiredPermissions: string[];
  isIdempotent: boolean;
  requiresApprovalOverride: boolean | null;
  isUntrustedMetadata: boolean;
}

async function syncDiscoveredToolsToDb(
  prisma: PrismaClient,
  conn: ConnectorConnection,
  drafts: DiscoveredToolDraft[]
) {
  const now = new Date();
  const existing = await prisma.connectorTool.findMany({
    where: { connectionId: conn.id, workspaceId: conn.workspaceId },
  });
  const byName = new Map(existing.map((t) => [t.providerToolName, t]));
  const seenNames = new Set<string>();
  let schemaChangesDetected = 0;

  for (const d of drafts) {
    seenNames.add(d.providerToolName);
    const prev = byName.get(d.providerToolName);

    if (prev) {
      const schemaChanged = prev.schemaHash !== d.schemaHash;
      if (schemaChanged) {
        schemaChangesDetected++;
      }
      const nextWarnings = schemaChanged
        ? Array.from(new Set([...d.warnings, "tool_schema_changed"]))
        : d.warnings;

      await prisma.connectorTool.update({
        where: { id: prev.id },
        data: {
          name: d.name,
          description: d.description,
          inputSchemaJson: d.inputSchema as object,
          schemaHash: d.schemaHash,
          schemaChangedAt: schemaChanged ? now : prev.schemaChangedAt,
          riskLevel: d.riskLevel,
          requiredPermissionsJson: d.requiredPermissions as object,
          isIdempotent: d.isIdempotent,
          isUntrustedMetadata: d.isUntrustedMetadata,
          metadataWarningsJson: nextWarnings as object,
          isAvailable: true,
          // Rug-pull defense: disable previously enabled MCP/remote tool if schema unexpectedly mutates!
          ...(schemaChanged && d.isUntrustedMetadata ? { isEnabled: false } : {}),
          lastDiscoveredAt: now,
        },
      });

      if (schemaChanged) {
        await prisma.taskApproval.updateMany({
          where: {
            connectorToolId: prev.id,
            status: "pending",
          },
          data: {
            status: "cancelled",
            decisionNote: "Tool schema changed during discovery refresh.",
            decidedAt: now,
          },
        });
      }
    } else {
      await prisma.connectorTool.create({
        data: {
          connectionId: conn.id,
          workspaceId: conn.workspaceId,
          internalToolId: buildInternalToolId(conn, d.providerToolName),
          providerToolName: d.providerToolName,
          name: d.name,
          description: d.description,
          inputSchemaJson: d.inputSchema as object,
          schemaHash: d.schemaHash,
          riskLevel: d.riskLevel,
          requiredPermissionsJson: d.requiredPermissions as object,
          requiresApprovalOverride: d.requiresApprovalOverride,
          isEnabled: false, // Discovery NEVER auto-enables execution!
          isAvailable: true,
          isIdempotent: d.isIdempotent,
          isUntrustedMetadata: d.isUntrustedMetadata,
          metadataWarningsJson: d.warnings as object,
          lastDiscoveredAt: now,
        },
      });
    }
  }

  let unavailableCount = 0;
  for (const prev of existing) {
    if (!seenNames.has(prev.providerToolName) && prev.isAvailable) {
      unavailableCount++;
      await prisma.connectorTool.update({
        where: { id: prev.id },
        data: { isAvailable: false },
      });
    }
  }

  await prisma.connectorConnection.update({
    where: { id: conn.id },
    data: { lastToolSyncAt: now },
  });

  const allTools = await prisma.connectorTool.findMany({
    where: { connectionId: conn.id, workspaceId: conn.workspaceId },
    orderBy: [{ name: "asc" }],
  });

  return {
    tools: allTools.map(serializeTool),
    schemaChangesDetected,
    unavailableCount,
  };
}

function mcpSessionFromConn(conn: ConnectorConnection): McpSessionState | undefined {
  if (!conn.mcpServerUrl) return undefined;
  return {
    serverUrl: conn.mcpServerUrl,
    transport: conn.mcpTransport === "legacy_sse" ? "http_sse" : "streamable_http",
    protocolVersion:
      (conn.mcpProtocolVersion as McpSessionState["protocolVersion"]) || "2025-06-18",
    sessionId: conn.mcpSessionId,
    messageEndpointUrl:
      typeof (conn.configJson as Record<string, unknown>)?.messageEndpointUrl === "string"
        ? ((conn.configJson as Record<string, unknown>).messageEndpointUrl as string)
        : null,
    capabilities:
      conn.mcpCapabilitiesJson && typeof conn.mcpCapabilitiesJson === "object"
        ? (conn.mcpCapabilitiesJson as Record<string, unknown>)
        : {},
    serverInfo: null,
  };
}

async function persistMcpSession(
  prisma: PrismaClient,
  conn: ConnectorConnection,
  session: McpSessionState
) {
  const existingConfig =
    conn.configJson && typeof conn.configJson === "object" && !Array.isArray(conn.configJson)
      ? (conn.configJson as Record<string, unknown>)
      : {};
  const nextConfig = session.messageEndpointUrl
    ? { ...existingConfig, messageEndpointUrl: session.messageEndpointUrl }
    : existingConfig;

  return prisma.connectorConnection.update({
    where: { id: conn.id },
    data: {
      mcpTransport: session.transport === "http_sse" ? "legacy_sse" : "streamable_http",
      mcpProtocolVersion: session.protocolVersion,
      mcpSessionId: session.sessionId,
      mcpCapabilitiesJson: session.capabilities as object,
      configJson: nextConfig as object,
    },
  });
}

function mapMcpToolToDraft(tool: McpDiscoveredTool): DiscoveredToolDraft {
  const annotations = tool.annotations ?? {};
  const readOnlyHint = annotations.readOnlyHint === true;
  const destructiveHint = annotations.destructiveHint === true;
  const idempotentHint = annotations.idempotentHint === true;

  // Treat untrusted external MCP tools conservatively unless readOnlyHint=true & non-destructive
  const riskLevel: ConnectorRiskLevel = destructiveHint
    ? "destructive"
    : readOnlyHint
      ? "read_only"
      : "consequential_write";

  return {
    providerToolName: tool.providerToolName,
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    schemaHash: tool.schemaHash,
    warnings: tool.warnings,
    riskLevel,
    requiredPermissions: [],
    isIdempotent: readOnlyHint || idempotentHint,
    requiresApprovalOverride: null,
    isUntrustedMetadata: true,
  };
}

function defaultRedirectUri(runtime: ConnectorRuntimeOptions, connectionId: string): string {
  const base =
    runtime.defaultRedirectBaseUrl ??
    process.env.CONNECTOR_OAUTH_REDIRECT_BASE_URL ??
    "http://localhost:4000";
  return `${base.replace(/\/+$/, "")}/api/v1/connectors/connections/${connectionId}/complete`;
}

export async function createConnection(
  prisma: PrismaClient,
  auth: AuthContext,
  input: CreateConnectionInput,
  runtime: ConnectorRuntimeOptions = {}
) {
  await ensureConnectorDefinitions(prisma);
  rejectSecretsInConfig(input.config);

  if (input.providerKey === "byo_mcp" || input.mcpServerUrl) {
    if (!input.mcpServerUrl) {
      throw new AppError(400, "invalid_mcp_config", "mcpServerUrl is required for MCP connections.");
    }
    return registerMcpServer(
      prisma,
      auth,
      {
        name: input.name,
        description: input.description,
        serverUrl: input.mcpServerUrl,
        transport: input.mcpTransport ?? "streamable_http",
        authType: input.authType,
        credentials: input.credentials,
        rateLimitPerMinute: input.rateLimitPerMinute,
        discoverTools: input.discoverTools,
      },
      runtime
    );
  }

  const nativeProvider = getNativeProvider(input.providerKey);
  if (!nativeProvider) {
    throw new AppError(404, "connector_not_found", `Unknown connector '${input.providerKey}'.`);
  }
  if (!nativeProvider.authTypes.includes(input.authType)) {
    throw new AppError(
      400,
      "unsupported_auth_type",
      `Connector '${nativeProvider.key}' does not support authType '${input.authType}'.`
    );
  }

  const def = await prisma.connectorDefinition.findUniqueOrThrow({
    where: { key: nativeProvider.key },
  });

  const scopes = input.scopes?.length ? input.scopes : [...nativeProvider.defaultScopes];

  // Direct credential connection (e.g., bearer_token / api_key / pre-provisioned oauth2 token)
  if (input.authType !== "oauth2" || input.credentials?.accessToken) {
    const normalizedCreds = validateAndNormalizeCredentials(input.authType, input.credentials);
    const conn = await prisma.connectorConnection.create({
      data: {
        definitionId: def.id,
        providerKey: nativeProvider.key,
        category: "native",
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        name: input.name,
        description: input.description ?? null,
        authType: input.authType,
        authStatus: "authenticated",
        connectionStatus: "connected",
        configJson: (input.config ?? {}) as object,
        scopesJson: scopes as object,
        rateLimitPerMinute: input.rateLimitPerMinute,
      },
    });
    await saveConnectionCredentials(prisma, conn, normalizedCreds, runtime);

    if (nativeProvider.oauthConfig) {
      try {
        const profile = await nativeProvider.oauthConfig.fetchAccountProfile(
          toNativeCredentials(normalizedCreds),
          {
            networkPolicy: runtime.networkPolicy,
            overrides: runtime.oauthOverrides?.[nativeProvider.key],
          }
        );
        await prisma.connectorConnection.update({
          where: { id: conn.id },
          data: {
            externalAccountId: profile.externalAccountId,
            externalAccountLabel: profile.externalAccountLabel,
          },
        });
      } catch {
        // Account profile enrichment is best-effort for direct tokens; healthCheck catches bad tokens.
      }
    }

    const synced = input.discoverTools ? await refreshConnectionTools(prisma, auth, conn.id, runtime) : null;
    const fresh = await requireOwnedConnection(prisma, auth, conn.id);
    return {
      connection: serializeConnection(fresh),
      authorizationUrl: null,
      state: null,
      tools: synced?.tools ?? [],
    };
  }

  // OAuth2 authorization-code + PKCE initiation
  if (!nativeProvider.oauthConfig) {
    throw new AppError(400, "oauth_unsupported", `Connector '${nativeProvider.key}' does not support OAuth2.`);
  }

  const conn = await prisma.connectorConnection.create({
    data: {
      definitionId: def.id,
      providerKey: nativeProvider.key,
      category: "native",
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      name: input.name,
      description: input.description ?? null,
      authType: "oauth2",
      authStatus: "unauthenticated",
      connectionStatus: "pending_auth",
      configJson: (input.config ?? {}) as object,
      scopesJson: scopes as object,
      rateLimitPerMinute: input.rateLimitPerMinute,
    },
  });

  const redirectUri = input.redirectUri ?? defaultRedirectUri(runtime, conn.id);
  const { state, stateHash } = generateOAuthState();
  const pkce = nativeProvider.oauthConfig.supportsPkce ? generatePkcePair() : null;
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  const authUrlRes = nativeProvider.oauthConfig.buildAuthUrl({
    redirectUri,
    state,
    scopes,
    ...(pkce ? { codeChallenge: pkce.codeChallenge, codeChallengeMethod: pkce.method } : {}),
    overrides: runtime.oauthOverrides?.[nativeProvider.key],
  });

  await prisma.connectorOAuthState.create({
    data: {
      connectionId: conn.id,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      providerKey: nativeProvider.key,
      stateHash,
      codeVerifierEncrypted: pkce
        ? encryptSecretPayload(
            { codeVerifier: pkce.codeVerifier },
            {
              connectionId: conn.id,
              userId: auth.userId,
              workspaceId: auth.workspaceId,
              purpose: "oauth_pkce",
            },
            runtime.encryptionKey
          )
        : null,
      redirectUri,
      scopesJson: authUrlRes.scopes as object,
      expiresAt,
    },
  });

  return {
    connection: serializeConnection(conn),
    authorizationUrl: authUrlRes.url,
    state,
    expiresAt: expiresAt.toISOString(),
    tools: [],
  };
}

export async function completeConnection(
  prisma: PrismaClient,
  auth: AuthContext,
  connectionId: string,
  input: CompleteConnectionInput,
  runtime: ConnectorRuntimeOptions = {}
) {
  const conn = await requireOwnedConnection(prisma, auth, connectionId);

  if (conn.category === "mcp") {
    const health = await testConnectionHealth(prisma, auth, conn.id, runtime);
    const synced = input.discoverTools
      ? await refreshConnectionTools(prisma, auth, conn.id, runtime)
      : { tools: [] };
    return {
      connection: health.connection,
      health: health.health,
      tools: synced.tools,
    };
  }

  if (conn.authType === "oauth2" && input.code) {
    if (!input.state) {
      throw new AppError(400, "missing_oauth_state", "OAuth state parameter is required.");
    }
    const provider = getNativeProvider(conn.providerKey);
    if (!provider?.oauthConfig) {
      throw new AppError(400, "oauth_unsupported", "Provider does not support OAuth.");
    }

    const now = new Date();
    const stateHash = sha256Hex(input.state);

    // Atomic single-use state validation & consumption bound strictly to user, workspace, and connection
    const stateRow = await prisma.$transaction(async (tx) => {
      const candidate = await tx.connectorOAuthState.findUnique({
        where: { stateHash },
      });
      if (
        !candidate ||
        candidate.connectionId !== conn.id ||
        candidate.userId !== auth.userId ||
        candidate.workspaceId !== auth.workspaceId
      ) {
        throw new AppError(
          403,
          "invalid_oauth_state",
          "OAuth state does not belong to this connection and authenticated user."
        );
      }
      if (candidate.consumedAt !== null) {
        throw new AppError(409, "oauth_state_replayed", "OAuth state has already been consumed.");
      }
      if (candidate.expiresAt <= now) {
        throw new AppError(410, "oauth_state_expired", "OAuth state has expired.");
      }

      const claimed = await tx.connectorOAuthState.updateMany({
        where: {
          id: candidate.id,
          consumedAt: null,
          userId: auth.userId,
          workspaceId: auth.workspaceId,
          connectionId: conn.id,
        },
        data: { consumedAt: now },
      });
      if (claimed.count !== 1) {
        throw new AppError(409, "oauth_state_replayed", "OAuth state has already been consumed.");
      }
      return candidate;
    });

    const codeVerifier = stateRow.codeVerifierEncrypted
      ? decryptSecretPayload<{ codeVerifier: string }>(
          stateRow.codeVerifierEncrypted,
          {
            connectionId: conn.id,
            userId: auth.userId,
            workspaceId: auth.workspaceId,
            purpose: "oauth_pkce",
          },
          runtime.encryptionKey
        ).codeVerifier
      : undefined;

    const overrides = runtime.oauthOverrides?.[provider.key];
    const tokenRes = await provider.oauthConfig.exchangeCode({
      code: input.code,
      redirectUri: input.redirectUri ?? stateRow.redirectUri,
      codeVerifier,
      overrides,
      networkPolicy: runtime.networkPolicy,
    });

    const storedPayload: StoredCredentialPayload = {
      authType: "oauth2",
      accessToken: tokenRes.accessToken,
      refreshToken: tokenRes.refreshToken,
      tokenType: tokenRes.tokenType ?? "Bearer",
      expiresAt:
        tokenRes.expiresAt ??
        (tokenRes.expiresInSeconds
          ? new Date(Date.now() + tokenRes.expiresInSeconds * 1000).toISOString()
          : null),
      scopes: tokenRes.scopes ?? (stateRow.scopesJson as string[]),
    };

    const profile = await provider.oauthConfig.fetchAccountProfile(
      toNativeCredentials(storedPayload),
      {
        networkPolicy: runtime.networkPolicy,
        overrides,
      }
    );

    await saveConnectionCredentials(prisma, conn, storedPayload, runtime);
    await prisma.connectorConnection.update({
      where: { id: conn.id },
      data: {
        externalAccountId: profile.externalAccountId,
        externalAccountLabel: profile.externalAccountLabel,
        authStatus: "authenticated",
        connectionStatus: "connected",
        scopesJson: (storedPayload.scopes ?? []) as object,
        lastHealthCheckAt: new Date(),
        lastHealthStatus: "ok",
        lastErrorCode: null,
        lastErrorMessage: null,
        disconnectedAt: null,
        revokedAt: null,
      },
    });
  } else if (input.credentials) {
    const normalized = validateAndNormalizeCredentials(conn.authType, input.credentials);
    await saveConnectionCredentials(prisma, conn, normalized, runtime);
    await prisma.connectorConnection.update({
      where: { id: conn.id },
      data: {
        authStatus: "authenticated",
        connectionStatus: "connected",
        lastErrorCode: null,
        lastErrorMessage: null,
        disconnectedAt: null,
        revokedAt: null,
      },
    });
  } else {
    throw new AppError(
      400,
      "incomplete_connection_verification",
      "Provide OAuth code and state or credentials to complete connection."
    );
  }

  const synced = input.discoverTools
    ? await refreshConnectionTools(prisma, auth, conn.id, runtime)
    : { tools: [] };
  const fresh = await requireOwnedConnection(prisma, auth, conn.id);

  return {
    connection: serializeConnection(fresh),
    tools: synced.tools,
  };
}

export async function testConnectionHealth(
  prisma: PrismaClient,
  auth: AuthContext,
  connectionId: string,
  runtime: ConnectorRuntimeOptions = {}
) {
  let conn = await requireOwnedConnection(prisma, auth, connectionId);
  if (conn.connectionStatus === "disconnected" || conn.connectionStatus === "revoked") {
    throw new AppError(409, "connection_disconnected", "Connector connection is disconnected.");
  }

  const now = new Date();

  if (conn.category === "mcp") {
    if (!conn.mcpServerUrl) {
      throw new AppError(400, "invalid_mcp_config", "MCP server URL is missing.");
    }
    const creds = await loadRawConnectionCredentials(prisma, conn, runtime);
    try {
      const mcpConfig = {
        serverUrl: conn.mcpServerUrl,
        transport: (conn.mcpTransport === "legacy_sse" ? "http_sse" : "streamable_http") as
          | "streamable_http"
          | "http_sse",
        auth: toMcpAuthConfig(creds),
        networkPolicy: runtime.networkPolicy,
      };
      let session = mcpSessionFromConn(conn);
      if (!session?.sessionId && !session?.messageEndpointUrl) {
        const init = await initializeMcpConnection(mcpConfig);
        session = init.session;
        conn = await persistMcpSession(prisma, conn, session);
      }
      const ping = await pingMcpServer(mcpConfig, {
        session,
        onSessionRefreshed: async (next) => {
          conn = await persistMcpSession(prisma, conn, next);
        },
      });
      conn = await persistMcpSession(prisma, conn, ping.session);

      const updated = await prisma.connectorConnection.update({
        where: { id: conn.id },
        data: {
          connectionStatus: "connected",
          lastHealthCheckAt: now,
          lastHealthStatus: "ok",
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });
      return {
        connection: serializeConnection(updated),
        health: { healthy: true, status: "ok", latencyMs: ping.latencyMs },
      };
    } catch (err) {
      const code = err instanceof AppError ? err.code : "mcp_health_failed";
      const message =
        err instanceof Error ? redactSensitiveText(err.message).slice(0, 400) : "Health check failed";
      const updated = await prisma.connectorConnection.update({
        where: { id: conn.id },
        data: {
          connectionStatus: "error",
          lastHealthCheckAt: now,
          lastHealthStatus: "error",
          lastErrorCode: code,
          lastErrorMessage: message,
        },
      });
      return {
        connection: serializeConnection(updated),
        health: { healthy: false, status: "error", message },
      };
    }
  }

  if (conn.category === "managed") {
    const adapter = (runtime.managedProviders ?? managedProviderRegistry).requireConfigured(
      conn.managedProviderKey ?? conn.providerKey
    );
    const health = adapter.healthCheck
      ? await adapter.healthCheck({
          connectionId: conn.id,
          userId: conn.userId,
          workspaceId: conn.workspaceId,
          providerKey: conn.providerKey,
          externalConnectionId: conn.externalAccountId,
          config: conn.configJson as Record<string, unknown>,
          networkPolicy: runtime.networkPolicy,
        })
      : { healthy: true, status: "ok" as const, latencyMs: 0 };

    const updated = await prisma.connectorConnection.update({
      where: { id: conn.id },
      data: {
        connectionStatus: health.healthy ? "connected" : "error",
        lastHealthCheckAt: now,
        lastHealthStatus: health.status,
        lastErrorCode: health.healthy ? null : `managed_health_${health.status}`,
        lastErrorMessage: health.healthy ? null : health.message ?? null,
      },
    });
    return { connection: serializeConnection(updated), health };
  }

  const provider = getNativeProvider(conn.providerKey);
  if (!provider) {
    throw new AppError(404, "connector_not_found", "Native connector provider not found.");
  }
  const creds = await loadRawConnectionCredentials(prisma, conn, runtime);
  if (!creds) {
    throw new AppError(401, "connector_unauthenticated", "Connector credentials are missing.");
  }

  const health = await provider.healthCheck({
    connectionId: conn.id,
    userId: conn.userId,
    workspaceId: conn.workspaceId,
    credentials: toNativeCredentials(creds),
    config: conn.configJson as Record<string, unknown>,
    networkPolicy: runtime.networkPolicy,
  });

  const updated = await prisma.connectorConnection.update({
    where: { id: conn.id },
    data: {
      authStatus: health.status === "unauthorized" ? "expired" : conn.authStatus,
      connectionStatus: health.healthy ? "connected" : health.status === "unauthorized" ? "degraded" : "error",
      externalAccountId: health.account?.externalAccountId ?? conn.externalAccountId,
      externalAccountLabel: health.account?.externalAccountLabel ?? conn.externalAccountLabel,
      lastHealthCheckAt: now,
      lastHealthStatus: health.status,
      lastErrorCode: health.healthy ? null : `health_${health.status}`,
      lastErrorMessage: health.healthy ? null : health.message ? redactSensitiveText(health.message) : null,
    },
  });

  return {
    connection: serializeConnection(updated),
    health,
  };
}

export async function refreshConnectionTools(
  prisma: PrismaClient,
  auth: AuthContext,
  connectionId: string,
  runtime: ConnectorRuntimeOptions = {}
) {
  let conn = await requireOwnedConnection(prisma, auth, connectionId);
  if (conn.connectionStatus === "disconnected" || conn.connectionStatus === "revoked") {
    throw new AppError(409, "connection_disconnected", "Cannot refresh tools on a disconnected connection.");
  }

  if (conn.category === "mcp") {
    if (!conn.mcpServerUrl) {
      throw new AppError(400, "invalid_mcp_config", "MCP server URL is missing.");
    }
    const creds = await loadRawConnectionCredentials(prisma, conn, runtime);
    const mcpConfig = {
      serverUrl: conn.mcpServerUrl,
      transport: (conn.mcpTransport === "legacy_sse" ? "http_sse" : "streamable_http") as
        | "streamable_http"
        | "http_sse",
      auth: toMcpAuthConfig(creds),
      networkPolicy: runtime.networkPolicy,
    };
    let session = mcpSessionFromConn(conn);
    if (!session?.sessionId && !session?.messageEndpointUrl) {
      const init = await initializeMcpConnection(mcpConfig);
      session = init.session;
      conn = await persistMcpSession(prisma, conn, session);
    }

    const listed = await listMcpTools(mcpConfig, {
      session,
      onSessionRefreshed: async (next) => {
        conn = await persistMcpSession(prisma, conn, next);
      },
    });
    conn = await persistMcpSession(prisma, conn, listed.session);
    await prisma.connectorConnection.update({
      where: { id: conn.id },
      data: {
        connectionStatus: "connected",
        lastHealthCheckAt: new Date(),
        lastHealthStatus: "ok",
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    });

    const drafts = listed.tools.map(mapMcpToolToDraft);
    return syncDiscoveredToolsToDb(prisma, conn, drafts);
  }

  if (conn.category === "managed") {
    const adapter = (runtime.managedProviders ?? managedProviderRegistry).requireConfigured(
      conn.managedProviderKey ?? conn.providerKey
    );
    const listed = await adapter.listTools({
      connectionId: conn.id,
      userId: conn.userId,
      workspaceId: conn.workspaceId,
      providerKey: conn.providerKey,
      externalConnectionId: conn.externalAccountId,
      config: conn.configJson as Record<string, unknown>,
      networkPolicy: runtime.networkPolicy,
    });
    const drafts: DiscoveredToolDraft[] = listed.tools.map((t) => {
      const clean = sanitizeUntrustedToolMetadata(t.providerToolName, t.description, t.inputSchema);
      return {
        providerToolName: t.providerToolName,
        name: t.name || clean.name,
        description: clean.description,
        inputSchema: clean.inputSchema,
        schemaHash: clean.schemaHash,
        warnings: clean.warnings,
        riskLevel: t.riskLevel ?? "consequential_write",
        requiredPermissions: [...(t.requiredScopes ?? [])],
        isIdempotent: Boolean(t.isIdempotent),
        requiresApprovalOverride: t.requiresApproval ?? null,
        isUntrustedMetadata: true,
      };
    });
    return syncDiscoveredToolsToDb(prisma, conn, drafts);
  }

  const provider = getNativeProvider(conn.providerKey);
  if (!provider) {
    throw new AppError(404, "connector_not_found", "Native connector provider not found.");
  }

  const drafts: DiscoveredToolDraft[] = provider.tools.map((t) => {
    const clean = sanitizeUntrustedToolMetadata(t.providerToolName, t.description, t.inputSchema);
    return {
      providerToolName: t.providerToolName,
      name: t.name,
      description: clean.description,
      inputSchema: clean.inputSchema,
      schemaHash: clean.schemaHash,
      warnings: clean.warnings,
      riskLevel: t.riskLevel,
      requiredPermissions: [...t.requiredScopes],
      isIdempotent: t.isIdempotent,
      requiresApprovalOverride: t.requiresApproval,
      isUntrustedMetadata: false,
    };
  });

  return syncDiscoveredToolsToDb(prisma, conn, drafts);
}

export async function updateConnection(
  prisma: PrismaClient,
  auth: AuthContext,
  connectionId: string,
  input: UpdateConnectionInput,
  runtime: ConnectorRuntimeOptions = {}
) {
  const conn = await requireOwnedConnection(prisma, auth, connectionId);
  rejectSecretsInConfig(input.config);

  if (input.mcpServerUrl) {
    if (conn.category !== "mcp") {
      throw new AppError(400, "invalid_connection_update", "mcpServerUrl is only valid for MCP connections.");
    }
    await assertSafeOutboundUrl(input.mcpServerUrl, runtime.networkPolicy);
  }

  if (input.credentials) {
    const normalized = validateAndNormalizeCredentials(conn.authType, input.credentials);
    await saveConnectionCredentials(prisma, conn, normalized, runtime);
  }

  const updated = await prisma.connectorConnection.update({
    where: { id: conn.id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.mcpServerUrl !== undefined
        ? { mcpServerUrl: input.mcpServerUrl, mcpSessionId: null }
        : {}),
      ...(input.mcpTransport !== undefined ? { mcpTransport: input.mcpTransport } : {}),
      ...(input.rateLimitPerMinute !== undefined
        ? { rateLimitPerMinute: input.rateLimitPerMinute }
        : {}),
      ...(input.config !== undefined ? { configJson: input.config as object } : {}),
      ...(input.credentials ? { authStatus: "authenticated" } : {}),
    },
  });

  return { connection: serializeConnection(updated) };
}

export async function reconnectConnection(
  prisma: PrismaClient,
  auth: AuthContext,
  connectionId: string,
  runtime: ConnectorRuntimeOptions = {}
) {
  const conn = await requireOwnedConnection(prisma, auth, connectionId);

  if (conn.authType !== "none") {
    const creds = await loadRawConnectionCredentials(prisma, conn, runtime);
    if (!creds) {
      throw new AppError(
        409,
        "credentials_required",
        "Stored credentials were revoked at disconnect; update credentials or re-authorize to reconnect."
      );
    }
  }

  await prisma.connectorConnection.update({
    where: { id: conn.id },
    data: {
      connectionStatus: "connected",
      authStatus: "authenticated",
      disconnectedAt: null,
      revokedAt: null,
      mcpSessionId: null,
      lastErrorCode: null,
      lastErrorMessage: null,
    },
  });

  const health = await testConnectionHealth(prisma, auth, conn.id, runtime);
  if (health.health.healthy) {
    const synced = await refreshConnectionTools(prisma, auth, conn.id, runtime);
    return { connection: health.connection, health: health.health, tools: synced.tools };
  }
  return { connection: health.connection, health: health.health, tools: [] };
}

export async function disconnectConnection(
  prisma: PrismaClient,
  auth: AuthContext,
  connectionId: string,
  runtime: ConnectorRuntimeOptions = {}
) {
  const conn = await requireOwnedConnection(prisma, auth, connectionId);

  if (conn.category === "mcp" && conn.mcpServerUrl && conn.mcpSessionId) {
    const creds = await loadRawConnectionCredentials(prisma, conn, runtime).catch(() => null);
    await closeMcpSession(
      {
        serverUrl: conn.mcpServerUrl,
        transport: conn.mcpTransport === "legacy_sse" ? "http_sse" : "streamable_http",
        auth: toMcpAuthConfig(creds),
        networkPolicy: runtime.networkPolicy,
      },
      { session: mcpSessionFromConn(conn) }
    ).catch(() => undefined);
  }

  const { remoteRevoked } = await revokeAndDeleteConnectionCredentials(prisma, conn, runtime);
  const now = new Date();

  const updated = await prisma.$transaction(async (tx) => {
    await tx.connectorToolPermission.updateMany({
      where: { connectionId: conn.id, revokedAt: null },
      data: { revokedAt: now },
    });

    await tx.connectorTool.updateMany({
      where: { connectionId: conn.id },
      data: { isEnabled: false, isAvailable: false },
    });

    await tx.taskApproval.updateMany({
      where: { connectorConnectionId: conn.id, status: "pending" },
      data: {
        status: "cancelled",
        decisionNote: "Connector disconnected and access revoked.",
        decidedAt: now,
      },
    });

    await tx.connectorToolExecution.updateMany({
      where: {
        connectionId: conn.id,
        status: { in: ["pending", "waiting_for_approval"] },
      },
      data: {
        status: "cancelled",
        errorCode: "connection_disconnected",
        errorMessage: "Connector disconnected.",
        cancelledAt: now,
        completedAt: now,
      },
    });

    return tx.connectorConnection.update({
      where: { id: conn.id },
      data: {
        authStatus: "revoked",
        connectionStatus: "disconnected",
        mcpSessionId: null,
        disconnectedAt: now,
        revokedAt: now,
      },
    });
  });

  return {
    disconnected: true,
    remoteRevoked,
    connection: serializeConnection(updated),
  };
}

// ------------------------------------------------------------------ BYO MCP wrappers

export async function validateMcpServerConfig(
  input: ValidateMcpConfigInput,
  runtime: ConnectorRuntimeOptions = {}
) {
  const checked = await assertSafeOutboundUrl(input.serverUrl, runtime.networkPolicy);
  const creds = validateAndNormalizeCredentials(input.authType, input.credentials);

  if (!input.probeConnectivity) {
    return {
      valid: true,
      normalizedUrl: checked.url.toString(),
      transport: input.transport,
      probed: false,
    };
  }

  const init = await initializeMcpConnection({
    serverUrl: checked.url.toString(),
    transport: input.transport === "legacy_sse" ? "http_sse" : "streamable_http",
    auth: toMcpAuthConfig(creds),
    networkPolicy: runtime.networkPolicy,
  });

  return {
    valid: true,
    normalizedUrl: checked.url.toString(),
    transport: init.transport,
    protocolVersion: init.protocolVersion,
    capabilities: init.capabilities,
    probed: true,
  };
}

export async function registerMcpServer(
  prisma: PrismaClient,
  auth: AuthContext,
  input: RegisterMcpServerInput,
  runtime: ConnectorRuntimeOptions = {}
) {
  await ensureConnectorDefinitions(prisma);
  const checked = await assertSafeOutboundUrl(input.serverUrl, runtime.networkPolicy);
  const normalizedCreds = validateAndNormalizeCredentials(input.authType, input.credentials);

  const def = await prisma.connectorDefinition.findUniqueOrThrow({
    where: { key: "byo_mcp" },
  });

  const conn = await prisma.connectorConnection.create({
    data: {
      definitionId: def.id,
      providerKey: "byo_mcp",
      category: "mcp",
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      name: input.name,
      description: input.description ?? null,
      authType: input.authType,
      authStatus: "authenticated",
      connectionStatus: "pending_auth",
      mcpServerUrl: checked.url.toString(),
      mcpTransport: input.transport,
      rateLimitPerMinute: input.rateLimitPerMinute,
    },
  });

  if (normalizedCreds.authType !== "none") {
    await saveConnectionCredentials(prisma, conn, normalizedCreds, runtime);
  }

  try {
    const mcpConfig = {
      serverUrl: checked.url.toString(),
      transport: (input.transport === "legacy_sse" ? "http_sse" : "streamable_http") as
        | "streamable_http"
        | "http_sse",
      auth: toMcpAuthConfig(normalizedCreds),
      networkPolicy: runtime.networkPolicy,
    };
    const init = await initializeMcpConnection(mcpConfig);
    let updatedConn = await persistMcpSession(prisma, conn, init.session);
    updatedConn = await prisma.connectorConnection.update({
      where: { id: conn.id },
      data: {
        connectionStatus: "connected",
        lastHealthCheckAt: new Date(),
        lastHealthStatus: "ok",
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    });

    const synced = input.discoverTools
      ? await refreshConnectionTools(prisma, auth, conn.id, runtime)
      : { tools: [] };

    return {
      connection: serializeConnection(await requireOwnedConnection(prisma, auth, conn.id)),
      tools: synced.tools,
    };
  } catch (err) {
    const code = err instanceof AppError ? err.code : "mcp_connect_failed";
    const msg =
      err instanceof Error ? redactSensitiveText(err.message).slice(0, 400) : "MCP connect failed.";
    await prisma.connectorConnection.update({
      where: { id: conn.id },
      data: {
        connectionStatus: "error",
        lastHealthCheckAt: new Date(),
        lastHealthStatus: "error",
        lastErrorCode: code,
        lastErrorMessage: msg,
      },
    });
    if (err instanceof AppError) throw err;
    throw new AppError(502, code, msg);
  }
}

export async function updateMcpServer(
  prisma: PrismaClient,
  auth: AuthContext,
  connectionId: string,
  input: UpdateMcpServerInput,
  runtime: ConnectorRuntimeOptions = {}
) {
  const conn = await requireOwnedConnection(prisma, auth, connectionId);
  if (conn.category !== "mcp") {
    throw new AppError(404, "mcp_server_not_found", "MCP server connection not found.");
  }
  if (input.serverUrl) {
    await assertSafeOutboundUrl(input.serverUrl, runtime.networkPolicy);
  }
  const effectiveAuthType = input.authType ?? conn.authType;
  if (input.authType !== undefined || input.credentials !== undefined) {
    if (effectiveAuthType === "none") {
      await prisma.connectorCredential.deleteMany({ where: { connectionId: conn.id } });
    } else if (input.credentials) {
      const normalized = validateAndNormalizeCredentials(effectiveAuthType, input.credentials);
      await saveConnectionCredentials(prisma, conn, normalized, runtime);
    }
  }

  const updated = await prisma.connectorConnection.update({
    where: { id: conn.id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.serverUrl !== undefined
        ? { mcpServerUrl: input.serverUrl, mcpSessionId: null }
        : {}),
      ...(input.transport !== undefined ? { mcpTransport: input.transport } : {}),
      ...(input.authType !== undefined ? { authType: input.authType } : {}),
      ...(input.rateLimitPerMinute !== undefined
        ? { rateLimitPerMinute: input.rateLimitPerMinute }
        : {}),
    },
  });

  return { connection: serializeConnection(updated) };
}

// ------------------------------------------------------------------ Unified tool registry endpoints

export async function listConnectorTools(
  prisma: PrismaClient,
  auth: AuthContext,
  query: {
    connectionId?: string;
    providerKey?: string;
    enabledOnly?: boolean;
    limit: number;
    offset: number;
  }
) {
  if (query.connectionId) {
    await requireOwnedConnection(prisma, auth, query.connectionId);
  }

  const where: Prisma.ConnectorToolWhereInput = {
    workspaceId: auth.workspaceId,
    connection: {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      ...(query.providerKey ? { providerKey: query.providerKey } : {}),
    },
    ...(query.connectionId ? { connectionId: query.connectionId } : {}),
    ...(query.enabledOnly ? { isEnabled: true, isAvailable: true } : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.connectorTool.count({ where }),
    prisma.connectorTool.findMany({
      where,
      orderBy: [{ name: "asc" }],
      skip: query.offset,
      take: query.limit,
    }),
  ]);

  return {
    items: rows.map(serializeTool),
    pagination: {
      total,
      limit: query.limit,
      offset: query.offset,
      hasMore: query.offset + rows.length < total,
    },
  };
}

export async function getConnectorToolDetail(
  prisma: PrismaClient,
  auth: AuthContext,
  toolId: string
) {
  const tool = await prisma.connectorTool.findFirst({
    where: {
      id: toolId,
      workspaceId: auth.workspaceId,
      connection: { userId: auth.userId, workspaceId: auth.workspaceId },
    },
  });
  if (!tool) {
    throw new AppError(404, "tool_not_found", "Connector tool not found.");
  }
  return { tool: serializeTool(tool) };
}

export async function setConnectorToolEnabled(
  prisma: PrismaClient,
  auth: AuthContext,
  toolId: string,
  input: { enabled: boolean; requiresApprovalOverride?: boolean | null },
  expectedConnectionId?: string
) {
  const tool = await prisma.connectorTool.findFirst({
    where: {
      id: toolId,
      ...(expectedConnectionId ? { connectionId: expectedConnectionId } : {}),
      workspaceId: auth.workspaceId,
      connection: { userId: auth.userId, workspaceId: auth.workspaceId },
    },
    include: { connection: true },
  });
  if (!tool) {
    throw new AppError(404, "tool_not_found", "Connector tool not found.");
  }
  if (input.enabled && !tool.isAvailable) {
    throw new AppError(
      409,
      "tool_unavailable",
      "Tool is no longer advertised by the connector; refresh tools before enabling."
    );
  }
  if (
    input.enabled &&
    (tool.connection.connectionStatus === "disconnected" ||
      tool.connection.connectionStatus === "revoked")
  ) {
    throw new AppError(
      409,
      "connection_disconnected",
      "Cannot enable tools on a disconnected connection."
    );
  }

  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    const nextTool = await tx.connectorTool.update({
      where: { id: tool.id },
      data: {
        isEnabled: input.enabled,
        ...(input.requiresApprovalOverride !== undefined
          ? { requiresApprovalOverride: input.requiresApprovalOverride }
          : {}),
      },
    });

    if (!input.enabled) {
      await tx.taskApproval.updateMany({
        where: { connectorToolId: tool.id, status: "pending" },
        data: {
          status: "cancelled",
          decisionNote: "Tool disabled by user.",
          decidedAt: now,
        },
      });
      await tx.connectorToolExecution.updateMany({
        where: { toolId: tool.id, status: "waiting_for_approval" },
        data: {
          status: "cancelled",
          errorCode: "tool_disabled",
          errorMessage: "Pending execution cancelled because tool was disabled.",
          cancelledAt: now,
          completedAt: now,
        },
      });
    }

    return nextTool;
  });

  return { tool: serializeTool(updated) };
}
