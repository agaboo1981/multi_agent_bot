import type { ConnectorAuthType, ConnectorRiskLevel } from "@prisma/client";
import { AppError } from "../../../shared/errors.js";
import { redactSensitiveText } from "../../../shared/secret-guard.js";
import {
  safeOutboundHttpRequest,
  type NetworkSecurityPolicy,
  type SafeHttpResponse,
} from "../network-guard.js";
import { assertValidToolInput } from "../schema-validator.js";

export const NATIVE_CONNECTOR_KEYS = [
  "github",
  "gmail",
  "google_calendar",
  "google_drive",
  "notion",
  "slack",
] as const;

export type NativeConnectorKey = (typeof NATIVE_CONNECTOR_KEYS)[number];
export type NativeAuthType = ConnectorAuthType;
export type NativeToolRiskLevel = ConnectorRiskLevel;

export interface NativeToolDefinition {
  providerToolName: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  riskLevel: NativeToolRiskLevel;
  isIdempotent: boolean;
  requiresApproval: boolean;
  requiredScopes: readonly string[];
  rateLimitPerMinute: number;
}

export interface NativeCredentials {
  authType: NativeAuthType;
  accessToken?: string;
  refreshToken?: string;
  tokenType?: string;
  expiresAt?: string | null;
  scopes?: string[];
  apiKey?: string;
  headers?: Record<string, string>;
  metadata?: Record<string, unknown>;
}

export interface NativeOAuthClientOverrides {
  clientId?: string;
  clientSecret?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  revocationEndpoint?: string;
  userInfoEndpoint?: string;
  networkPolicy?: NetworkSecurityPolicy;
}

export interface NativeOAuthBuildAuthUrlInput {
  redirectUri: string;
  state: string;
  scopes?: string[];
  codeChallenge?: string;
  codeChallengeMethod?: "S256";
  overrides?: NativeOAuthClientOverrides;
}

export interface NativeOAuthBuildAuthUrlResult {
  url: string;
  scopes: string[];
  pkceSupported: boolean;
}

export interface NativeOAuthExchangeCodeInput {
  code: string;
  redirectUri: string;
  codeVerifier?: string;
  overrides?: NativeOAuthClientOverrides;
  networkPolicy?: NetworkSecurityPolicy;
  signal?: AbortSignal;
}

export interface NativeOAuthRefreshTokenInput {
  refreshToken: string;
  scopes?: string[];
  overrides?: NativeOAuthClientOverrides;
  networkPolicy?: NetworkSecurityPolicy;
  signal?: AbortSignal;
}

export interface NativeOAuthRevokeTokenInput {
  token: string;
  tokenTypeHint?: "access_token" | "refresh_token";
  overrides?: NativeOAuthClientOverrides;
  networkPolicy?: NetworkSecurityPolicy;
  signal?: AbortSignal;
}

export interface NativeOAuthTokenResponse {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  expiresInSeconds?: number;
  expiresAt?: string | null;
  scopes?: string[];
  raw?: Record<string, unknown>;
}

export interface NativeAccountProfile {
  externalAccountId: string;
  externalAccountLabel: string;
  email?: string;
  name?: string;
  metadata?: Record<string, unknown>;
}

export interface NativeOAuthConfig {
  supportsPkce: boolean;
  supportsRefreshToken: boolean;
  supportsRevoke: boolean;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  buildAuthUrl(input: NativeOAuthBuildAuthUrlInput): NativeOAuthBuildAuthUrlResult;
  exchangeCode(input: NativeOAuthExchangeCodeInput): Promise<NativeOAuthTokenResponse>;
  refreshToken?(input: NativeOAuthRefreshTokenInput): Promise<NativeOAuthTokenResponse>;
  revokeToken?(input: NativeOAuthRevokeTokenInput): Promise<{ revoked: boolean }>;
  fetchAccountProfile(
    credentials: NativeCredentials,
    options?: {
      networkPolicy?: NetworkSecurityPolicy;
      signal?: AbortSignal;
      overrides?: NativeOAuthClientOverrides;
    }
  ): Promise<NativeAccountProfile>;
}

export interface NativeExecutionContext {
  connectionId?: string;
  userId?: string;
  workspaceId?: string;
  credentials: NativeCredentials;
  config?: Record<string, unknown>;
  networkPolicy?: NetworkSecurityPolicy;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface NativeHealthCheckResult {
  healthy: boolean;
  status: "ok" | "degraded" | "unauthorized" | "error";
  latencyMs: number;
  account?: NativeAccountProfile;
  message?: string;
}

export interface NativeToolExecutionResult {
  data: unknown;
  truncated?: boolean;
  untrusted?: boolean;
  metadata?: Record<string, unknown>;
}

export interface NativeConnectorProvider {
  readonly key: NativeConnectorKey;
  readonly name: string;
  readonly description: string;
  readonly authTypes: readonly NativeAuthType[];
  readonly defaultScopes: readonly string[];
  readonly oauthConfig?: NativeOAuthConfig;
  readonly tools: readonly NativeToolDefinition[];
  healthCheck(ctx: NativeExecutionContext): Promise<NativeHealthCheckResult>;
  executeTool(
    ctx: NativeExecutionContext,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<NativeToolExecutionResult>;
}

// eslint-disable-next-line no-control-regex
const CRLF_OR_CONTROL_RE = /[\r\n\u0000-\u001f\u007f]/;

export function assertNoHeaderCrlf(value: string, fieldName: string): string {
  if (CRLF_OR_CONTROL_RE.test(value)) {
    throw new AppError(
      400,
      "crlf_header_injection_rejected",
      `Field '${fieldName}' must not contain CR, LF, or control characters.`
    );
  }
  return value;
}

export function assertSafeIdentifier(
  value: unknown,
  fieldName: string,
  pattern: RegExp
): string {
  if (typeof value !== "string") {
    throw new AppError(
      400,
      "invalid_tool_arguments",
      `Field '${fieldName}' must be a string.`
    );
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    !pattern.test(trimmed)
  ) {
    throw new AppError(
      400,
      "invalid_tool_arguments",
      `Field '${fieldName}' failed identifier format validation.`
    );
  }
  return trimmed;
}

export function validateOAuthRedirectUri(redirectUri: string): string {
  let parsed: URL;
  try {
    parsed = new URL(redirectUri.trim());
  } catch {
    throw new AppError(400, "invalid_oauth_redirect_uri", "OAuth redirect URI is invalid.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new AppError(
      400,
      "invalid_oauth_redirect_uri",
      "OAuth redirect URI must use HTTP or HTTPS."
    );
  }
  return parsed.toString();
}

export function resolveOAuthClientCredentials(
  providerName: string,
  envClientIdKey: string,
  envClientSecretKey: string,
  overrides?: NativeOAuthClientOverrides,
  requireSecret = true
): { clientId: string; clientSecret: string } {
  const clientId = (overrides?.clientId ?? process.env[envClientIdKey])?.trim();
  const clientSecret = (overrides?.clientSecret ?? process.env[envClientSecretKey])?.trim();

  if (!clientId) {
    throw new AppError(
      503,
      "oauth_not_configured",
      `${providerName} OAuth client ID (${envClientIdKey}) is not configured.`
    );
  }
  if (requireSecret && !clientSecret) {
    throw new AppError(
      503,
      "oauth_not_configured",
      `${providerName} OAuth client secret (${envClientSecretKey}) is not configured.`
    );
  }
  return { clientId, clientSecret: clientSecret ?? "" };
}

export function requireAccessToken(credentials: NativeCredentials): string {
  const token = (credentials.accessToken ?? credentials.apiKey)?.trim();
  if (!token || CRLF_OR_CONTROL_RE.test(token)) {
    throw new AppError(
      401,
      "connector_credentials_missing",
      "Valid access token is required for this connector."
    );
  }
  return token;
}

export function validateToolArgs(
  tools: readonly NativeToolDefinition[],
  toolName: string,
  args: Record<string, unknown>
): { tool: NativeToolDefinition; validatedArgs: Record<string, unknown> } {
  const tool = tools.find((t) => t.providerToolName === toolName);
  if (!tool) {
    throw new AppError(
      404,
      "connector_tool_not_found",
      `Tool '${toolName}' is not registered on this native provider.`
    );
  }
  const validatedArgs = assertValidToolInput(tool.inputSchema, args);
  return { tool, validatedArgs };
}

export interface NativeHttpJsonOptions {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  networkPolicy?: NetworkSecurityPolicy;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
  providerLabel: string;
}

export async function nativeHttpJsonRequest<T = Record<string, unknown>>(
  opts: NativeHttpJsonOptions
): Promise<{ status: number; data: T; response: SafeHttpResponse }> {
  const res = await safeOutboundHttpRequest(
    {
      method: opts.method,
      url: opts.url,
      headers: opts.headers,
      body: opts.body,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      maxResponseBytes: opts.maxResponseBytes,
    },
    opts.networkPolicy ?? {}
  );

  const rawText = res.body.toString("utf8");
  let parsed: unknown = {};
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      if (res.status >= 200 && res.status < 300) {
        throw new AppError(
          502,
          "upstream_invalid_json",
          `${opts.providerLabel} returned non-JSON response body.`
        );
      }
      parsed = { message: rawText };
    }
  }

  if (res.status < 200 || res.status >= 300) {
    const safeSnippet = redactSensitiveText(rawText.trim().slice(0, 300));
    if (res.status === 401) {
      throw new AppError(
        401,
        "connector_unauthorized",
        `${opts.providerLabel} authentication failed or expired (401).`
      );
    }
    if (res.status === 403) {
      throw new AppError(
        403,
        "connector_forbidden",
        `${opts.providerLabel} denied access (403): ${safeSnippet || "insufficient permissions"}`
      );
    }
    if (res.status === 404) {
      throw new AppError(
        404,
        "connector_resource_not_found",
        `${opts.providerLabel} resource not found (404).`
      );
    }
    if (res.status === 429) {
      throw new AppError(
        429,
        "connector_rate_limited",
        `${opts.providerLabel} API rate limit exceeded (429).`
      );
    }
    throw new AppError(
      res.status >= 500 ? 502 : 400,
      "connector_upstream_error",
      `${opts.providerLabel} API error (HTTP ${res.status})${safeSnippet ? `: ${safeSnippet}` : "."}`
    );
  }

  return { status: res.status, data: parsed as T, response: res };
}

export async function runNativeProfileHealthCheck(
  oauthConfig: Pick<NativeOAuthConfig, "fetchAccountProfile">,
  ctx: NativeExecutionContext
): Promise<NativeHealthCheckResult> {
  const started = Date.now();
  try {
    const account = await oauthConfig.fetchAccountProfile(ctx.credentials, {
      networkPolicy: ctx.networkPolicy,
      signal: ctx.signal,
    });
    return {
      healthy: true,
      status: "ok",
      latencyMs: Math.max(0, Date.now() - started),
      account,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - started);
    if (err instanceof AppError) {
      return {
        healthy: false,
        status: err.statusCode === 401 || err.statusCode === 403 ? "unauthorized" : "error",
        latencyMs,
        message: redactSensitiveText(err.message),
      };
    }
    return {
      healthy: false,
      status: "error",
      latencyMs,
      message: redactSensitiveText(
        err instanceof Error ? err.message : "Health check failed."
      ),
    };
  }
}

export function createGoogleOAuthConfig(options: {
  providerLabel: string;
  defaultScopes: readonly string[];
  fetchAccountProfile: NativeOAuthConfig["fetchAccountProfile"];
}): NativeOAuthConfig {
  const authorizationEndpoint = "https://accounts.google.com/o/oauth2/v2/auth";
  const tokenEndpoint = "https://oauth2.googleapis.com/token";
  const revocationEndpoint = "https://oauth2.googleapis.com/revoke";

  return {
    supportsPkce: true,
    supportsRefreshToken: true,
    supportsRevoke: true,
    authorizationEndpoint,
    tokenEndpoint,
    revocationEndpoint,

    buildAuthUrl(input: NativeOAuthBuildAuthUrlInput): NativeOAuthBuildAuthUrlResult {
      const { clientId } = resolveOAuthClientCredentials(
        options.providerLabel,
        "GOOGLE_CLIENT_ID",
        "GOOGLE_CLIENT_SECRET",
        input.overrides,
        false
      );
      const redirectUri = validateOAuthRedirectUri(input.redirectUri);
      const scopes =
        input.scopes && input.scopes.length > 0
          ? input.scopes
          : [...options.defaultScopes];

      const authUrl = new URL(
        input.overrides?.authorizationEndpoint ?? authorizationEndpoint
      );
      authUrl.searchParams.set("client_id", clientId);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", scopes.join(" "));
      authUrl.searchParams.set("state", input.state);
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("include_granted_scopes", "true");
      authUrl.searchParams.set("prompt", "consent");

      if (input.codeChallenge) {
        authUrl.searchParams.set("code_challenge", input.codeChallenge);
        authUrl.searchParams.set(
          "code_challenge_method",
          input.codeChallengeMethod ?? "S256"
        );
      }

      return {
        url: authUrl.toString(),
        scopes,
        pkceSupported: true,
      };
    },

    async exchangeCode(
      input: NativeOAuthExchangeCodeInput
    ): Promise<NativeOAuthTokenResponse> {
      const { clientId, clientSecret } = resolveOAuthClientCredentials(
        options.providerLabel,
        "GOOGLE_CLIENT_ID",
        "GOOGLE_CLIENT_SECRET",
        input.overrides,
        true
      );
      const redirectUri = validateOAuthRedirectUri(input.redirectUri);
      const params = new URLSearchParams({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
      });
      if (input.codeVerifier) {
        params.set("code_verifier", input.codeVerifier);
      }

      const { data } = await nativeHttpJsonRequest<{
        access_token?: string;
        refresh_token?: string;
        token_type?: string;
        expires_in?: number;
        scope?: string;
      }>({
        method: "POST",
        url: input.overrides?.tokenEndpoint ?? tokenEndpoint,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: params.toString(),
        networkPolicy: input.networkPolicy ?? input.overrides?.networkPolicy,
        signal: input.signal,
        providerLabel: options.providerLabel,
      });

      if (!data.access_token) {
        throw new AppError(
          502,
          "oauth_token_exchange_failed",
          `${options.providerLabel} OAuth token response did not include access_token.`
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
            ? data.scope.split(/\s+/).filter(Boolean)
            : undefined,
      };
    },

    async refreshToken(
      input: NativeOAuthRefreshTokenInput
    ): Promise<NativeOAuthTokenResponse> {
      const { clientId, clientSecret } = resolveOAuthClientCredentials(
        options.providerLabel,
        "GOOGLE_CLIENT_ID",
        "GOOGLE_CLIENT_SECRET",
        input.overrides,
        true
      );
      const params = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: input.refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      });

      const { data } = await nativeHttpJsonRequest<{
        access_token?: string;
        refresh_token?: string;
        token_type?: string;
        expires_in?: number;
        scope?: string;
      }>({
        method: "POST",
        url: input.overrides?.tokenEndpoint ?? tokenEndpoint,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: params.toString(),
        networkPolicy: input.networkPolicy ?? input.overrides?.networkPolicy,
        signal: input.signal,
        providerLabel: options.providerLabel,
      });

      if (!data.access_token) {
        throw new AppError(
          502,
          "oauth_refresh_failed",
          `${options.providerLabel} refresh token response did not include access_token.`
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
            ? data.scope.split(/\s+/).filter(Boolean)
            : undefined,
      };
    },

    async revokeToken(
      input: NativeOAuthRevokeTokenInput
    ): Promise<{ revoked: boolean }> {
      const params = new URLSearchParams({ token: input.token });
      const res = await safeOutboundHttpRequest(
        {
          method: "POST",
          url: input.overrides?.revocationEndpoint ?? revocationEndpoint,
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: params.toString(),
          signal: input.signal,
        },
        input.networkPolicy ?? input.overrides?.networkPolicy ?? {}
      );

      if (res.status >= 200 && res.status < 300) {
        return { revoked: true };
      }

      // Google returns 400 invalid_token when a token is already expired/revoked
      if (res.status === 400) {
        return { revoked: true };
      }

      throw new AppError(
        502,
        "oauth_revoke_failed",
        `${options.providerLabel} token revocation failed (HTTP ${res.status}).`
      );
    },

    fetchAccountProfile: options.fetchAccountProfile,
  };
}
