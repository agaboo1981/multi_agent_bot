import { AppError } from "../../../shared/errors.js";
import { redactSensitiveText } from "../../../shared/secret-guard.js";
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
  type NativeOAuthRefreshTokenInput,
  type NativeOAuthRevokeTokenInput,
  type NativeOAuthTokenResponse,
  type NativeToolDefinition,
  type NativeToolExecutionResult,
} from "./native-provider.interface.js";

const SLACK_API_BASE = "https://slack.com/api";
const SLACK_CHANNEL_ID_RE = /^[CGD][A-Z0-9]{6,20}$/;
const SLACK_TS_RE = /^\d{1,16}\.\d{1,10}$/;

const SLACK_DEFAULT_SCOPES = [
  "channels:read",
  "groups:read",
  "channels:history",
  "groups:history",
  "chat:write",
] as const;

interface SlackBaseResponse {
  ok?: boolean;
  error?: string;
}

function assertSlackApiOk<T extends SlackBaseResponse>(data: T): T {
  if (data.ok === true) {
    return data;
  }
  const errCode = data.error || "unknown_slack_error";
  if (
    errCode === "invalid_auth" ||
    errCode === "not_authed" ||
    errCode === "token_revoked" ||
    errCode === "token_expired" ||
    errCode === "account_inactive"
  ) {
    throw new AppError(
      401,
      "connector_unauthorized",
      `Slack authentication failed (${errCode}).`
    );
  }
  if (errCode === "missing_scope" || errCode === "not_allowed_token_type") {
    throw new AppError(
      403,
      "connector_forbidden",
      `Slack denied access (${errCode}).`
    );
  }
  if (errCode === "channel_not_found" || errCode === "thread_not_found") {
    throw new AppError(
      404,
      "connector_resource_not_found",
      `Slack resource not found (${errCode}).`
    );
  }
  if (errCode === "ratelimited") {
    throw new AppError(
      429,
      "connector_rate_limited",
      "Slack API rate limit exceeded."
    );
  }
  throw new AppError(
    400,
    "connector_upstream_error",
    `Slack API returned error: ${redactSensitiveText(errCode)}`
  );
}

const slackOAuthConfig: NativeOAuthConfig = {
  supportsPkce: false,
  supportsRefreshToken: true,
  supportsRevoke: true,
  authorizationEndpoint: "https://slack.com/oauth/v2/authorize",
  tokenEndpoint: "https://slack.com/api/oauth.v2.access",
  revocationEndpoint: "https://slack.com/api/auth.revoke",

  buildAuthUrl(input: NativeOAuthBuildAuthUrlInput) {
    const { clientId } = resolveOAuthClientCredentials(
      "Slack",
      "SLACK_CLIENT_ID",
      "SLACK_CLIENT_SECRET",
      input.overrides,
      false
    );
    const redirectUri = validateOAuthRedirectUri(input.redirectUri);
    const scopes =
      input.scopes && input.scopes.length > 0
        ? input.scopes
        : [...SLACK_DEFAULT_SCOPES];

    const url = new URL(
      input.overrides?.authorizationEndpoint ??
        "https://slack.com/oauth/v2/authorize"
    );
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("scope", scopes.join(","));
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", input.state);

    return {
      url: url.toString(),
      scopes,
      pkceSupported: false,
    };
  },

  async exchangeCode(
    input: NativeOAuthExchangeCodeInput
  ): Promise<NativeOAuthTokenResponse> {
    const { clientId, clientSecret } = resolveOAuthClientCredentials(
      "Slack",
      "SLACK_CLIENT_ID",
      "SLACK_CLIENT_SECRET",
      input.overrides,
      true
    );
    const redirectUri = validateOAuthRedirectUri(input.redirectUri);
    const params = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code: input.code,
      redirect_uri: redirectUri,
    });

    const { data } = await nativeHttpJsonRequest<
      SlackBaseResponse & {
        access_token?: string;
        refresh_token?: string;
        token_type?: string;
        expires_in?: number;
        scope?: string;
        team?: { id?: string; name?: string };
        bot_user_id?: string;
      }
    >({
      method: "POST",
      url: input.overrides?.tokenEndpoint ?? `${SLACK_API_BASE}/oauth.v2.access`,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: params.toString(),
      networkPolicy: input.networkPolicy ?? input.overrides?.networkPolicy,
      signal: input.signal,
      providerLabel: "Slack",
    });

    assertSlackApiOk(data);
    if (!data.access_token) {
      throw new AppError(
        502,
        "oauth_token_exchange_failed",
        "Slack OAuth response did not include access_token."
      );
    }

    const expiresInSeconds =
      typeof data.expires_in === "number" ? data.expires_in : undefined;

    return {
      accessToken: data.access_token,
      ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
      ...(data.token_type ? { tokenType: data.token_type } : {}),
      ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
      expiresAt:
        expiresInSeconds !== undefined
          ? new Date(Date.now() + expiresInSeconds * 1000).toISOString()
          : null,
      scopes:
        typeof data.scope === "string"
          ? data.scope
              .split(/[,\s]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined,
      raw: {
        ...(data.team ? { team: data.team } : {}),
        ...(data.bot_user_id ? { botUserId: data.bot_user_id } : {}),
      },
    };
  },

  async refreshToken(
    input: NativeOAuthRefreshTokenInput
  ): Promise<NativeOAuthTokenResponse> {
    const { clientId, clientSecret } = resolveOAuthClientCredentials(
      "Slack",
      "SLACK_CLIENT_ID",
      "SLACK_CLIENT_SECRET",
      input.overrides,
      true
    );
    const params = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
    });

    const { data } = await nativeHttpJsonRequest<
      SlackBaseResponse & {
        access_token?: string;
        refresh_token?: string;
        token_type?: string;
        expires_in?: number;
        scope?: string;
      }
    >({
      method: "POST",
      url: input.overrides?.tokenEndpoint ?? `${SLACK_API_BASE}/oauth.v2.access`,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: params.toString(),
      networkPolicy: input.networkPolicy ?? input.overrides?.networkPolicy,
      signal: input.signal,
      providerLabel: "Slack",
    });

    assertSlackApiOk(data);
    if (!data.access_token) {
      throw new AppError(
        401,
        "oauth_refresh_failed",
        "Slack OAuth refresh did not return access_token."
      );
    }

    const expiresInSeconds =
      typeof data.expires_in === "number" ? data.expires_in : undefined;

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? input.refreshToken,
      ...(data.token_type ? { tokenType: data.token_type } : {}),
      ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
      expiresAt:
        expiresInSeconds !== undefined
          ? new Date(Date.now() + expiresInSeconds * 1000).toISOString()
          : null,
      scopes:
        typeof data.scope === "string"
          ? data.scope
              .split(/[,\s]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined,
    };
  },

  async revokeToken(
    input: NativeOAuthRevokeTokenInput
  ): Promise<{ revoked: boolean }> {
    const { data } = await nativeHttpJsonRequest<
      SlackBaseResponse & { revoked?: boolean }
    >({
      method: "POST",
      url:
        input.overrides?.revocationEndpoint ?? `${SLACK_API_BASE}/auth.revoke`,
      headers: {
        authorization: `Bearer ${input.token}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({ token: input.token }).toString(),
      networkPolicy: input.networkPolicy ?? input.overrides?.networkPolicy,
      signal: input.signal,
      providerLabel: "Slack",
    });

    if (data.ok || data.error === "token_revoked" || data.error === "invalid_auth") {
      return { revoked: true };
    }
    assertSlackApiOk(data);
    return { revoked: Boolean(data.revoked ?? true) };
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
    const { data } = await nativeHttpJsonRequest<
      SlackBaseResponse & {
        url?: string;
        team?: string;
        user?: string;
        team_id?: string;
        user_id?: string;
        bot_id?: string;
      }
    >({
      method: "POST",
      url: options?.overrides?.userInfoEndpoint ?? `${SLACK_API_BASE}/auth.test`,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: "{}",
      networkPolicy: options?.networkPolicy ?? options?.overrides?.networkPolicy,
      signal: options?.signal,
      providerLabel: "Slack",
    });

    assertSlackApiOk(data);
    const accountId = [data.team_id, data.user_id ?? data.bot_id]
      .filter(Boolean)
      .join(":");
    const label = data.team
      ? `${data.user ?? data.bot_id ?? "slack-bot"} (${data.team})`
      : data.user ?? accountId;

    return {
      externalAccountId: accountId || "slack-workspace",
      externalAccountLabel: label,
      ...(data.user ? { name: data.user } : {}),
      metadata: {
        ...(data.team ? { team: data.team } : {}),
        ...(data.team_id ? { teamId: data.team_id } : {}),
        ...(data.user_id ? { userId: data.user_id } : {}),
        ...(data.bot_id ? { botId: data.bot_id } : {}),
        ...(data.url ? { workspaceUrl: data.url } : {}),
      },
    };
  },
};

const SLACK_TOOLS: readonly NativeToolDefinition[] = Object.freeze([
  {
    providerToolName: "list_channels",
    name: "List Slack Channels",
    description: "List public and private channels in the connected Slack workspace.",
    inputSchema: {
      type: "object",
      properties: {
        types: { type: "string", maxLength: 100 },
        excludeArchived: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        cursor: { type: "string", maxLength: 512 },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: ["channels:read"],
    rateLimitPerMinute: 30,
  },
  {
    providerToolName: "read_channel_history",
    name: "Read Channel History",
    description: "Read recent messages from a specific Slack channel.",
    inputSchema: {
      type: "object",
      required: ["channelId"],
      properties: {
        channelId: { type: "string", minLength: 7, maxLength: 21 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string", maxLength: 512 },
        oldest: { type: "string", maxLength: 32 },
        latest: { type: "string", maxLength: 32 },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: ["channels:history"],
    rateLimitPerMinute: 30,
  },
  {
    providerToolName: "post_message",
    name: "Post Slack Message",
    description: "Post a message to a Slack channel or thread.",
    inputSchema: {
      type: "object",
      required: ["channelId", "text"],
      properties: {
        channelId: { type: "string", minLength: 7, maxLength: 21 },
        text: { type: "string", minLength: 1, maxLength: 40000 },
        threadTs: { type: "string", maxLength: 32 },
      },
      additionalProperties: false,
    },
    riskLevel: "consequential_write",
    isIdempotent: false,
    requiresApproval: true,
    requiredScopes: ["chat:write"],
    rateLimitPerMinute: 20,
  },
]);

export const slackProvider: NativeConnectorProvider = {
  key: "slack",
  name: "Slack",
  description:
    "List channels, read channel message history, and post messages via Slack Web API.",
  authTypes: ["oauth2", "bearer_token"],
  defaultScopes: SLACK_DEFAULT_SCOPES,
  oauthConfig: slackOAuthConfig,
  tools: SLACK_TOOLS,

  async healthCheck(ctx: NativeExecutionContext) {
    return runNativeProfileHealthCheck(slackOAuthConfig, ctx);
  },

  async executeTool(
    ctx: NativeExecutionContext,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<NativeToolExecutionResult> {
    const token = requireAccessToken(ctx.credentials);
    const { validatedArgs } = validateToolArgs(SLACK_TOOLS, toolName, args);

    if (toolName === "list_channels") {
      const limit =
        typeof validatedArgs.limit === "number" ? validatedArgs.limit : 50;
      const excludeArchived =
        typeof validatedArgs.excludeArchived === "boolean"
          ? validatedArgs.excludeArchived
          : true;
      const params = new URLSearchParams({
        types:
          typeof validatedArgs.types === "string" && validatedArgs.types.trim()
            ? validatedArgs.types.trim()
            : "public_channel,private_channel",
        exclude_archived: String(excludeArchived),
        limit: String(limit),
      });
      if (typeof validatedArgs.cursor === "string" && validatedArgs.cursor.trim()) {
        params.set("cursor", validatedArgs.cursor.trim());
      }

      const { data } = await nativeHttpJsonRequest<
        SlackBaseResponse & {
          channels?: Array<Record<string, unknown>>;
          response_metadata?: { next_cursor?: string };
        }
      >({
        method: "GET",
        url: `${SLACK_API_BASE}/conversations.list?${params.toString()}`,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "Slack",
      });

      assertSlackApiOk(data);

      const channels = (Array.isArray(data.channels) ? data.channels : []).map(
        (ch) => ({
          id: ch.id,
          name: ch.name ?? null,
          isPrivate: Boolean(ch.is_private),
          isArchived: Boolean(ch.is_archived),
          numMembers: ch.num_members ?? null,
          topic:
            ch.topic && typeof ch.topic === "object"
              ? ((ch.topic as Record<string, unknown>).value ?? null)
              : null,
        })
      );

      return {
        data: {
          channels,
          nextCursor: data.response_metadata?.next_cursor || null,
        },
        untrusted: true,
      };
    }

    if (toolName === "read_channel_history") {
      const channelId = assertSafeIdentifier(
        validatedArgs.channelId,
        "channelId",
        SLACK_CHANNEL_ID_RE
      );
      const limit =
        typeof validatedArgs.limit === "number" ? validatedArgs.limit : 25;
      const params = new URLSearchParams({
        channel: channelId,
        limit: String(limit),
      });
      if (typeof validatedArgs.cursor === "string" && validatedArgs.cursor.trim()) {
        params.set("cursor", validatedArgs.cursor.trim());
      }
      if (validatedArgs.oldest !== undefined) {
        params.set(
          "oldest",
          assertSafeIdentifier(validatedArgs.oldest, "oldest", SLACK_TS_RE)
        );
      }
      if (validatedArgs.latest !== undefined) {
        params.set(
          "latest",
          assertSafeIdentifier(validatedArgs.latest, "latest", SLACK_TS_RE)
        );
      }

      const { data } = await nativeHttpJsonRequest<
        SlackBaseResponse & {
          messages?: Array<Record<string, unknown>>;
          has_more?: boolean;
          response_metadata?: { next_cursor?: string };
        }
      >({
        method: "GET",
        url: `${SLACK_API_BASE}/conversations.history?${params.toString()}`,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "Slack",
      });

      assertSlackApiOk(data);

      const messages = (Array.isArray(data.messages) ? data.messages : []).map(
        (m) => ({
          ts: m.ts ?? null,
          threadTs: m.thread_ts ?? null,
          user: m.user ?? m.bot_id ?? null,
          text: m.text ?? "",
          type: m.type ?? "message",
        })
      );

      return {
        data: {
          channelId,
          messages,
          hasMore: Boolean(data.has_more),
          nextCursor: data.response_metadata?.next_cursor || null,
        },
        untrusted: true,
      };
    }

    // post_message
    const channelId = assertSafeIdentifier(
      validatedArgs.channelId,
      "channelId",
      SLACK_CHANNEL_ID_RE
    );
    const text = String(validatedArgs.text);
    if (!text.trim()) {
      throw new AppError(
        400,
        "invalid_tool_arguments",
        "Slack message text must not be empty."
      );
    }

    const payload: Record<string, unknown> = {
      channel: channelId,
      text,
    };
    if (validatedArgs.threadTs !== undefined) {
      payload.thread_ts = assertSafeIdentifier(
        validatedArgs.threadTs,
        "threadTs",
        SLACK_TS_RE
      );
    }

    const { data } = await nativeHttpJsonRequest<
      SlackBaseResponse & {
        channel?: string;
        ts?: string;
        message?: Record<string, unknown>;
      }
    >({
      method: "POST",
      url: `${SLACK_API_BASE}/chat.postMessage`,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
        accept: "application/json",
      },
      body: JSON.stringify(payload),
      networkPolicy: ctx.networkPolicy,
      signal: ctx.signal,
      timeoutMs: ctx.timeoutMs,
      maxResponseBytes: ctx.maxResponseBytes,
      providerLabel: "Slack",
    });

    assertSlackApiOk(data);

    return {
      data: {
        channelId: data.channel ?? channelId,
        ts: data.ts ?? null,
        posted: true,
      },
    };
  },
};
