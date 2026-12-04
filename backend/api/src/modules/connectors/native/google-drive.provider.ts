import {
  assertSafeIdentifier,
  createGoogleOAuthConfig,
  nativeHttpJsonRequest,
  requireAccessToken,
  runNativeProfileHealthCheck,
  validateToolArgs,
  type NativeAccountProfile,
  type NativeConnectorProvider,
  type NativeCredentials,
  type NativeExecutionContext,
  type NativeOAuthClientOverrides,
  type NativeToolDefinition,
  type NativeToolExecutionResult,
} from "./native-provider.interface.js";

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_FILE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const GOOGLE_DRIVE_DEFAULT_SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/drive.metadata.readonly",
  "https://www.googleapis.com/auth/userinfo.email",
] as const;

const googleDriveOAuthConfig = createGoogleOAuthConfig({
  providerLabel: "Google Drive",
  defaultScopes: GOOGLE_DRIVE_DEFAULT_SCOPES,
  async fetchAccountProfile(
    credentials: NativeCredentials,
    options?: {
      networkPolicy?: NativeExecutionContext["networkPolicy"];
      signal?: AbortSignal;
      overrides?: NativeOAuthClientOverrides;
    }
  ): Promise<NativeAccountProfile> {
    const token = requireAccessToken(credentials);
    const { data } = await nativeHttpJsonRequest<{
      user?: {
        displayName?: string;
        emailAddress?: string;
        permissionId?: string;
      };
    }>({
      method: "GET",
      url:
        options?.overrides?.userInfoEndpoint ??
        `${DRIVE_API_BASE}/about?fields=${encodeURIComponent("user(displayName,emailAddress,permissionId)")}`,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
      networkPolicy: options?.networkPolicy ?? options?.overrides?.networkPolicy,
      signal: options?.signal,
      providerLabel: "Google Drive",
    });

    const user = data.user ?? {};
    const externalAccountId =
      user.permissionId || user.emailAddress || "google-drive-user";
    const externalAccountLabel =
      user.emailAddress || user.displayName || externalAccountId;

    return {
      externalAccountId,
      externalAccountLabel,
      ...(user.emailAddress ? { email: user.emailAddress } : {}),
      ...(user.displayName ? { name: user.displayName } : {}),
    };
  },
});

const GOOGLE_DRIVE_TOOLS: readonly NativeToolDefinition[] = Object.freeze([
  {
    providerToolName: "list_files",
    name: "List Google Drive Files",
    description: "Search and list files stored in Google Drive.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 500 },
        pageSize: { type: "integer", minimum: 1, maximum: 100 },
        pageToken: { type: "string", maxLength: 512 },
        orderBy: { type: "string", maxLength: 120 },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: [
      "https://www.googleapis.com/auth/drive.metadata.readonly",
    ],
    rateLimitPerMinute: 60,
  },
  {
    providerToolName: "get_file_metadata",
    name: "Get File Metadata",
    description: "Retrieve metadata for a specific Google Drive file.",
    inputSchema: {
      type: "object",
      required: ["fileId"],
      properties: {
        fileId: { type: "string", minLength: 1, maxLength: 128 },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: [
      "https://www.googleapis.com/auth/drive.metadata.readonly",
    ],
    rateLimitPerMinute: 60,
  },
]);

export const googleDriveProvider: NativeConnectorProvider = {
  key: "google_drive",
  name: "Google Drive",
  description:
    "List files and read file metadata from Google Drive via Drive API v3.",
  authTypes: ["oauth2"],
  defaultScopes: GOOGLE_DRIVE_DEFAULT_SCOPES,
  oauthConfig: googleDriveOAuthConfig,
  tools: GOOGLE_DRIVE_TOOLS,

  async healthCheck(ctx: NativeExecutionContext) {
    return runNativeProfileHealthCheck(googleDriveOAuthConfig, ctx);
  },

  async executeTool(
    ctx: NativeExecutionContext,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<NativeToolExecutionResult> {
    const token = requireAccessToken(ctx.credentials);
    const { validatedArgs } = validateToolArgs(
      GOOGLE_DRIVE_TOOLS,
      toolName,
      args
    );

    if (toolName === "list_files") {
      const pageSize =
        typeof validatedArgs.pageSize === "number"
          ? validatedArgs.pageSize
          : 20;
      const params = new URLSearchParams({
        pageSize: String(pageSize),
        fields:
          "nextPageToken,files(id,name,mimeType,size,modifiedTime,webViewLink,owners(displayName,emailAddress))",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });

      const q =
        typeof validatedArgs.query === "string" && validatedArgs.query.trim()
          ? validatedArgs.query.trim()
          : "trashed = false";
      params.set("q", q);

      if (
        typeof validatedArgs.pageToken === "string" &&
        validatedArgs.pageToken.trim()
      ) {
        params.set("pageToken", validatedArgs.pageToken.trim());
      }
      if (
        typeof validatedArgs.orderBy === "string" &&
        validatedArgs.orderBy.trim()
      ) {
        params.set("orderBy", validatedArgs.orderBy.trim());
      }

      const { data } = await nativeHttpJsonRequest<{
        files?: Array<Record<string, unknown>>;
        nextPageToken?: string;
      }>({
        method: "GET",
        url: `${DRIVE_API_BASE}/files?${params.toString()}`,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "Google Drive",
      });

      return {
        data: {
          files: Array.isArray(data.files) ? data.files : [],
          nextPageToken: data.nextPageToken ?? null,
        },
        untrusted: true,
      };
    }

    // get_file_metadata
    const fileId = assertSafeIdentifier(
      validatedArgs.fileId,
      "fileId",
      DRIVE_FILE_ID_RE
    );
    const params = new URLSearchParams({
      fields:
        "id,name,mimeType,size,createdTime,modifiedTime,webViewLink,description,parents,owners(displayName,emailAddress)",
      supportsAllDrives: "true",
    });

    const { data } = await nativeHttpJsonRequest<Record<string, unknown>>({
      method: "GET",
      url: `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?${params.toString()}`,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
      networkPolicy: ctx.networkPolicy,
      signal: ctx.signal,
      timeoutMs: ctx.timeoutMs,
      maxResponseBytes: ctx.maxResponseBytes,
      providerLabel: "Google Drive",
    });

    return {
      data,
      untrusted: true,
    };
  },
};
