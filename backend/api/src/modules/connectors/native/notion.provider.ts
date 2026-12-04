import { AppError } from "../../../shared/errors.js";
import {
  assertSafeIdentifier,
  nativeHttpJsonRequest,
  requireAccessToken,
  resolveOAuthClientCredentials,
  runNativeProfileHealthCheck,
  validateOAuthRedirectUri,
  validateToolArgs,
  type NativeAccountProfile,
  type NativeConnectorProvider,
  type NativeCredentials,
  type NativeExecutionContext,
  type NativeOAuthBuildAuthUrlInput,
  type NativeOAuthClientOverrides,
  type NativeOAuthConfig,
  type NativeOAuthExchangeCodeInput,
  type NativeOAuthTokenResponse,
  type NativeToolDefinition,
  type NativeToolExecutionResult,
} from "./native-provider.interface.js";

const NOTION_API_BASE = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";
const NOTION_UUID_RE =
  /^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;

function notionHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "notion-version": NOTION_VERSION,
    accept: "application/json",
  };
}

const notionOAuthConfig: NativeOAuthConfig = {
  supportsPkce: false,
  supportsRefreshToken: false,
  supportsRevoke: false,
  authorizationEndpoint: "https://api.notion.com/v1/oauth/authorize",
  tokenEndpoint: "https://api.notion.com/v1/oauth/token",

  buildAuthUrl(input: NativeOAuthBuildAuthUrlInput) {
    const { clientId } = resolveOAuthClientCredentials(
      "Notion",
      "NOTION_CLIENT_ID",
      "NOTION_CLIENT_SECRET",
      input.overrides,
      false
    );
    const redirectUri = validateOAuthRedirectUri(input.redirectUri);

    const url = new URL(
      input.overrides?.authorizationEndpoint ??
        "https://api.notion.com/v1/oauth/authorize"
    );
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("owner", "user");
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", input.state);

    return {
      url: url.toString(),
      scopes: [],
      pkceSupported: false,
    };
  },

  async exchangeCode(
    input: NativeOAuthExchangeCodeInput
  ): Promise<NativeOAuthTokenResponse> {
    const { clientId, clientSecret } = resolveOAuthClientCredentials(
      "Notion",
      "NOTION_CLIENT_ID",
      "NOTION_CLIENT_SECRET",
      input.overrides,
      true
    );
    const redirectUri = validateOAuthRedirectUri(input.redirectUri);
    const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString(
      "base64"
    );

    const { data } = await nativeHttpJsonRequest<{
      access_token?: string;
      token_type?: string;
      bot_id?: string;
      workspace_id?: string;
      workspace_name?: string;
      owner?: Record<string, unknown>;
    }>({
      method: "POST",
      url: input.overrides?.tokenEndpoint ?? `${NOTION_API_BASE}/oauth/token`,
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: redirectUri,
      }),
      networkPolicy: input.networkPolicy ?? input.overrides?.networkPolicy,
      signal: input.signal,
      providerLabel: "Notion",
    });

    if (!data.access_token) {
      throw new AppError(
        502,
        "oauth_token_exchange_failed",
        "Notion OAuth token response did not include access_token."
      );
    }

    return {
      accessToken: data.access_token,
      ...(data.token_type ? { tokenType: data.token_type } : {}),
      expiresAt: null,
      raw: {
        ...(data.bot_id ? { botId: data.bot_id } : {}),
        ...(data.workspace_id ? { workspaceId: data.workspace_id } : {}),
        ...(data.workspace_name ? { workspaceName: data.workspace_name } : {}),
      },
    };
  },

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
      id: string;
      name?: string | null;
      type?: string;
      bot?: {
        workspace_name?: string | null;
        owner?: {
          type?: string;
          user?: {
            id?: string;
            name?: string;
            person?: { email?: string };
          };
        };
      };
    }>({
      method: "GET",
      url: options?.overrides?.userInfoEndpoint ?? `${NOTION_API_BASE}/users/me`,
      headers: notionHeaders(token),
      networkPolicy: options?.networkPolicy ?? options?.overrides?.networkPolicy,
      signal: options?.signal,
      providerLabel: "Notion",
    });

    const ownerUser = data.bot?.owner?.user;
    const workspaceName = data.bot?.workspace_name ?? undefined;
    const label =
      workspaceName || ownerUser?.name || data.name || data.id;
    const email = ownerUser?.person?.email;

    return {
      externalAccountId: data.id,
      externalAccountLabel: label,
      ...(email ? { email } : {}),
      ...(data.name || ownerUser?.name
        ? { name: ownerUser?.name ?? data.name ?? undefined }
        : {}),
      metadata: {
        type: data.type ?? null,
        ...(workspaceName ? { workspaceName } : {}),
      },
    };
  },
};

const NOTION_TOOLS: readonly NativeToolDefinition[] = Object.freeze([
  {
    providerToolName: "search_pages",
    name: "Search Notion Pages",
    description: "Search Notion pages and databases accessible to the integration.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 500 },
        filterObject: { type: "string", enum: ["page", "database"] },
        pageSize: { type: "integer", minimum: 1, maximum: 100 },
        startCursor: { type: "string", maxLength: 256 },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: [],
    rateLimitPerMinute: 30,
  },
  {
    providerToolName: "get_page",
    name: "Get Notion Page",
    description: "Retrieve properties and metadata for a Notion page.",
    inputSchema: {
      type: "object",
      required: ["pageId"],
      properties: {
        pageId: { type: "string", minLength: 32, maxLength: 36 },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: [],
    rateLimitPerMinute: 60,
  },
  {
    providerToolName: "create_page",
    name: "Create Notion Page",
    description: "Create a new Notion page under a parent page or database.",
    inputSchema: {
      type: "object",
      required: ["title"],
      properties: {
        parentPageId: { type: "string", minLength: 32, maxLength: 36 },
        parentDatabaseId: { type: "string", minLength: 32, maxLength: 36 },
        title: { type: "string", minLength: 1, maxLength: 500 },
        content: { type: "string", maxLength: 50000 },
        properties: { type: "object" },
      },
      additionalProperties: false,
    },
    riskLevel: "consequential_write",
    isIdempotent: false,
    requiresApproval: true,
    requiredScopes: [],
    rateLimitPerMinute: 20,
  },
]);

function chunkTextForNotionBlocks(content: string): Array<Record<string, unknown>> {
  const chunks: Array<Record<string, unknown>> = [];
  const paragraphs = content.split(/\r?\n\r?\n/);
  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) continue;
    for (let i = 0; i < trimmed.length; i += 1900) {
      chunks.push({
        object: "block",
        type: "paragraph",
        paragraph: {
          rich_text: [
            {
              type: "text",
              text: { content: trimmed.slice(i, i + 1900) },
            },
          ],
        },
      });
    }
  }
  return chunks.slice(0, 100);
}

export const notionProvider: NativeConnectorProvider = {
  key: "notion",
  name: "Notion",
  description:
    "Search, read, and create pages in Notion via the official Notion API.",
  authTypes: ["oauth2", "bearer_token"],
  defaultScopes: [],
  oauthConfig: notionOAuthConfig,
  tools: NOTION_TOOLS,

  async healthCheck(ctx: NativeExecutionContext) {
    return runNativeProfileHealthCheck(notionOAuthConfig, ctx);
  },

  async executeTool(
    ctx: NativeExecutionContext,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<NativeToolExecutionResult> {
    const token = requireAccessToken(ctx.credentials);
    const { validatedArgs } = validateToolArgs(NOTION_TOOLS, toolName, args);

    if (toolName === "search_pages") {
      const pageSize =
        typeof validatedArgs.pageSize === "number"
          ? validatedArgs.pageSize
          : 20;
      const body: Record<string, unknown> = { page_size: pageSize };
      if (typeof validatedArgs.query === "string" && validatedArgs.query.trim()) {
        body.query = validatedArgs.query.trim();
      }
      if (typeof validatedArgs.filterObject === "string") {
        body.filter = {
          property: "object",
          value: validatedArgs.filterObject,
        };
      }
      if (
        typeof validatedArgs.startCursor === "string" &&
        validatedArgs.startCursor.trim()
      ) {
        body.start_cursor = validatedArgs.startCursor.trim();
      }

      const { data } = await nativeHttpJsonRequest<{
        results?: Array<Record<string, unknown>>;
        has_more?: boolean;
        next_cursor?: string | null;
      }>({
        method: "POST",
        url: `${NOTION_API_BASE}/search`,
        headers: {
          ...notionHeaders(token),
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "Notion",
      });

      return {
        data: {
          results: Array.isArray(data.results) ? data.results : [],
          hasMore: Boolean(data.has_more),
          nextCursor: data.next_cursor ?? null,
        },
        untrusted: true,
      };
    }

    if (toolName === "get_page") {
      const pageId = assertSafeIdentifier(
        validatedArgs.pageId,
        "pageId",
        NOTION_UUID_RE
      );

      const { data } = await nativeHttpJsonRequest<Record<string, unknown>>({
        method: "GET",
        url: `${NOTION_API_BASE}/pages/${encodeURIComponent(pageId)}`,
        headers: notionHeaders(token),
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "Notion",
      });

      return {
        data,
        untrusted: true,
      };
    }

    // create_page
    const hasParentPage = validatedArgs.parentPageId !== undefined;
    const hasParentDb = validatedArgs.parentDatabaseId !== undefined;
    if ((hasParentPage && hasParentDb) || (!hasParentPage && !hasParentDb)) {
      throw new AppError(
        400,
        "invalid_tool_arguments",
        "Specify exactly one of 'parentPageId' or 'parentDatabaseId'."
      );
    }

    const title = String(validatedArgs.title).trim();
    if (!title) {
      throw new AppError(
        400,
        "invalid_tool_arguments",
        "Notion page title must not be empty."
      );
    }

    const parent = hasParentPage
      ? {
          page_id: assertSafeIdentifier(
            validatedArgs.parentPageId,
            "parentPageId",
            NOTION_UUID_RE
          ),
        }
      : {
          database_id: assertSafeIdentifier(
            validatedArgs.parentDatabaseId,
            "parentDatabaseId",
            NOTION_UUID_RE
          ),
        };

    const customProperties =
      validatedArgs.properties &&
      typeof validatedArgs.properties === "object" &&
      !Array.isArray(validatedArgs.properties)
        ? (validatedArgs.properties as Record<string, unknown>)
        : undefined;

    const properties: Record<string, unknown> = customProperties
      ? { ...customProperties }
      : {
          [hasParentPage ? "title" : "Name"]: {
            title: [{ text: { content: title } }],
          },
        };

    if (customProperties && hasParentPage && !("title" in customProperties)) {
      properties.title = {
        title: [{ text: { content: title } }],
      };
    }

    const payload: Record<string, unknown> = {
      parent,
      properties,
    };

    if (typeof validatedArgs.content === "string" && validatedArgs.content.trim()) {
      const children = chunkTextForNotionBlocks(validatedArgs.content);
      if (children.length > 0) {
        payload.children = children;
      }
    }

    const { data } = await nativeHttpJsonRequest<Record<string, unknown>>({
      method: "POST",
      url: `${NOTION_API_BASE}/pages`,
      headers: {
        ...notionHeaders(token),
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      networkPolicy: ctx.networkPolicy,
      signal: ctx.signal,
      timeoutMs: ctx.timeoutMs,
      maxResponseBytes: ctx.maxResponseBytes,
      providerLabel: "Notion",
    });

    return {
      data: {
        id: data.id ?? null,
        url: data.url ?? null,
        createdTime: data.created_time ?? null,
        lastEditedTime: data.last_edited_time ?? null,
      },
    };
  },
};
