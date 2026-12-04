import { AppError } from "../../../shared/errors.js";
import { redactSensitiveText } from "../../../shared/secret-guard.js";
import { safeOutboundHttpRequest } from "../network-guard.js";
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

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

function githubHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "UserTwin-Connector/1.0",
  };
}

const GITHUB_DEFAULT_SCOPES = ["read:user", "repo"] as const;

const githubOAuthConfig: NativeOAuthConfig = {
  supportsPkce: true,
  supportsRefreshToken: true,
  supportsRevoke: true,
  authorizationEndpoint: "https://github.com/login/oauth/authorize",
  tokenEndpoint: "https://github.com/login/oauth/access_token",
  revocationEndpoint: "https://api.github.com/applications/{client_id}/token",

  buildAuthUrl(input: NativeOAuthBuildAuthUrlInput) {
    const { clientId } = resolveOAuthClientCredentials(
      "GitHub",
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET",
      input.overrides,
      false
    );
    const redirectUri = validateOAuthRedirectUri(input.redirectUri);
    const scopes =
      input.scopes && input.scopes.length > 0
        ? input.scopes
        : [...GITHUB_DEFAULT_SCOPES];

    const url = new URL(
      input.overrides?.authorizationEndpoint ??
        "https://github.com/login/oauth/authorize"
    );
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("scope", scopes.join(" "));
    url.searchParams.set("state", input.state);

    if (input.codeChallenge) {
      url.searchParams.set("code_challenge", input.codeChallenge);
      url.searchParams.set(
        "code_challenge_method",
        input.codeChallengeMethod ?? "S256"
      );
    }

    return {
      url: url.toString(),
      scopes,
      pkceSupported: true,
    };
  },

  async exchangeCode(
    input: NativeOAuthExchangeCodeInput
  ): Promise<NativeOAuthTokenResponse> {
    const { clientId, clientSecret } = resolveOAuthClientCredentials(
      "GitHub",
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET",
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
    if (input.codeVerifier) {
      params.set("code_verifier", input.codeVerifier);
    }

    const { data } = await nativeHttpJsonRequest<{
      access_token?: string;
      refresh_token?: string;
      token_type?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
    }>({
      method: "POST",
      url:
        input.overrides?.tokenEndpoint ??
        "https://github.com/login/oauth/access_token",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
        "user-agent": "UserTwin-Connector/1.0",
      },
      body: params.toString(),
      networkPolicy: input.networkPolicy ?? input.overrides?.networkPolicy,
      signal: input.signal,
      providerLabel: "GitHub",
    });

    if (data.error || !data.access_token) {
      throw new AppError(
        400,
        "oauth_token_exchange_failed",
        redactSensitiveText(
          data.error_description ||
            data.error ||
            "GitHub OAuth token exchange did not return an access token."
        )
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
    };
  },

  async refreshToken(
    input: NativeOAuthRefreshTokenInput
  ): Promise<NativeOAuthTokenResponse> {
    const { clientId, clientSecret } = resolveOAuthClientCredentials(
      "GitHub",
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET",
      input.overrides,
      true
    );
    const params = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
    });

    const { data } = await nativeHttpJsonRequest<{
      access_token?: string;
      refresh_token?: string;
      token_type?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
    }>({
      method: "POST",
      url:
        input.overrides?.tokenEndpoint ??
        "https://github.com/login/oauth/access_token",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
        "user-agent": "UserTwin-Connector/1.0",
      },
      body: params.toString(),
      networkPolicy: input.networkPolicy ?? input.overrides?.networkPolicy,
      signal: input.signal,
      providerLabel: "GitHub",
    });

    if (data.error || !data.access_token) {
      throw new AppError(
        401,
        "oauth_refresh_failed",
        redactSensitiveText(
          data.error_description ||
            data.error ||
            "GitHub OAuth refresh token exchange failed."
        )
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
    const { clientId, clientSecret } = resolveOAuthClientCredentials(
      "GitHub",
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET",
      input.overrides,
      true
    );
    const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString(
      "base64"
    );
    const url =
      input.overrides?.revocationEndpoint?.replace(
        "{client_id}",
        encodeURIComponent(clientId)
      ) ?? `${GITHUB_API_BASE}/applications/${encodeURIComponent(clientId)}/token`;

    const res = await safeOutboundHttpRequest(
      {
        method: "DELETE",
        url,
        headers: {
          authorization: `Basic ${basic}`,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "UserTwin-Connector/1.0",
        },
        body: JSON.stringify({ access_token: input.token }),
        signal: input.signal,
      },
      input.networkPolicy ?? input.overrides?.networkPolicy ?? {}
    );

    if (res.status === 204 || res.status === 200 || res.status === 404) {
      return { revoked: true };
    }

    throw new AppError(
      502,
      "oauth_revoke_failed",
      `GitHub token revocation failed (HTTP ${res.status}).`
    );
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
      id: number | string;
      login: string;
      name?: string | null;
      email?: string | null;
      html_url?: string;
    }>({
      method: "GET",
      url: options?.overrides?.userInfoEndpoint ?? `${GITHUB_API_BASE}/user`,
      headers: githubHeaders(token),
      networkPolicy: options?.networkPolicy ?? options?.overrides?.networkPolicy,
      signal: options?.signal,
      providerLabel: "GitHub",
    });

    return {
      externalAccountId: String(data.id),
      externalAccountLabel: `@${data.login}`,
      ...(data.email ? { email: data.email } : {}),
      ...(data.name ? { name: data.name } : {}),
      metadata: {
        login: data.login,
        ...(data.html_url ? { htmlUrl: data.html_url } : {}),
      },
    };
  },
};

const GITHUB_TOOLS: readonly NativeToolDefinition[] = Object.freeze([
  {
    providerToolName: "list_repositories",
    name: "List Repositories",
    description:
      "List GitHub repositories accessible to the authenticated user.",
    inputSchema: {
      type: "object",
      properties: {
        visibility: {
          type: "string",
          enum: ["all", "public", "private"],
        },
        sort: {
          type: "string",
          enum: ["created", "updated", "pushed", "full_name"],
        },
        perPage: { type: "integer", minimum: 1, maximum: 100 },
        page: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: ["repo"],
    rateLimitPerMinute: 60,
  },
  {
    providerToolName: "get_repository",
    name: "Get Repository",
    description: "Fetch metadata for a specific GitHub repository.",
    inputSchema: {
      type: "object",
      required: ["owner", "repo"],
      properties: {
        owner: { type: "string", minLength: 1, maxLength: 100 },
        repo: { type: "string", minLength: 1, maxLength: 100 },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: ["repo"],
    rateLimitPerMinute: 60,
  },
  {
    providerToolName: "search_issues",
    name: "Search Issues & Pull Requests",
    description: "Search GitHub issues and pull requests using a query string.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 256 },
        sort: {
          type: "string",
          enum: ["comments", "reactions", "created", "updated"],
        },
        order: { type: "string", enum: ["asc", "desc"] },
        perPage: { type: "integer", minimum: 1, maximum: 100 },
        page: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: ["repo"],
    rateLimitPerMinute: 30,
  },
  {
    providerToolName: "get_pull_request",
    name: "Get Pull Request",
    description: "Retrieve details of a specific GitHub pull request.",
    inputSchema: {
      type: "object",
      required: ["owner", "repo", "pullNumber"],
      properties: {
        owner: { type: "string", minLength: 1, maxLength: 100 },
        repo: { type: "string", minLength: 1, maxLength: 100 },
        pullNumber: { type: "integer", minimum: 1, maximum: 10000000 },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: ["repo"],
    rateLimitPerMinute: 60,
  },
  {
    providerToolName: "create_issue",
    name: "Create Issue",
    description: "Create a new issue in a GitHub repository.",
    inputSchema: {
      type: "object",
      required: ["owner", "repo", "title"],
      properties: {
        owner: { type: "string", minLength: 1, maxLength: 100 },
        repo: { type: "string", minLength: 1, maxLength: 100 },
        title: { type: "string", minLength: 1, maxLength: 256 },
        body: { type: "string", maxLength: 65536 },
        labels: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: 100 },
          maxItems: 20,
        },
        assignees: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: 100 },
          maxItems: 10,
        },
      },
      additionalProperties: false,
    },
    riskLevel: "consequential_write",
    isIdempotent: false,
    requiresApproval: true,
    requiredScopes: ["repo"],
    rateLimitPerMinute: 20,
  },
]);

export const githubProvider: NativeConnectorProvider = {
  key: "github",
  name: "GitHub",
  description:
    "Access repositories, issues, and pull requests on GitHub via REST API v3.",
  authTypes: ["oauth2", "bearer_token"],
  defaultScopes: GITHUB_DEFAULT_SCOPES,
  oauthConfig: githubOAuthConfig,
  tools: GITHUB_TOOLS,

  async healthCheck(ctx: NativeExecutionContext) {
    return runNativeProfileHealthCheck(githubOAuthConfig, ctx);
  },

  async executeTool(
    ctx: NativeExecutionContext,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<NativeToolExecutionResult> {
    const token = requireAccessToken(ctx.credentials);
    const { validatedArgs } = validateToolArgs(GITHUB_TOOLS, toolName, args);

    if (toolName === "list_repositories") {
      const perPage =
        typeof validatedArgs.perPage === "number" ? validatedArgs.perPage : 30;
      const page = typeof validatedArgs.page === "number" ? validatedArgs.page : 1;
      const params = new URLSearchParams({
        per_page: String(perPage),
        page: String(page),
        sort:
          typeof validatedArgs.sort === "string" ? validatedArgs.sort : "updated",
      });
      if (typeof validatedArgs.visibility === "string") {
        params.set("visibility", validatedArgs.visibility);
      }

      const { data } = await nativeHttpJsonRequest<Array<Record<string, unknown>>>({
        method: "GET",
        url: `${GITHUB_API_BASE}/user/repos?${params.toString()}`,
        headers: githubHeaders(token),
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "GitHub",
      });

      const repositories = (Array.isArray(data) ? data : []).map((repo) => ({
        id: repo.id,
        name: repo.name,
        fullName: repo.full_name,
        private: Boolean(repo.private),
        description: repo.description ?? null,
        htmlUrl: repo.html_url ?? null,
        defaultBranch: repo.default_branch ?? null,
        updatedAt: repo.updated_at ?? null,
      }));

      return {
        data: {
          repositories,
          page,
          perPage,
          hasMore: repositories.length === perPage,
        },
        untrusted: true,
      };
    }

    if (toolName === "get_repository") {
      const owner = assertSafeIdentifier(
        validatedArgs.owner,
        "owner",
        GITHUB_OWNER_RE
      );
      const repo = assertSafeIdentifier(
        validatedArgs.repo,
        "repo",
        GITHUB_REPO_RE
      );

      const { data } = await nativeHttpJsonRequest<Record<string, unknown>>({
        method: "GET",
        url: `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
        headers: githubHeaders(token),
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "GitHub",
      });

      return {
        data: {
          id: data.id,
          name: data.name,
          fullName: data.full_name,
          private: Boolean(data.private),
          description: data.description ?? null,
          htmlUrl: data.html_url ?? null,
          defaultBranch: data.default_branch ?? null,
          openIssuesCount: data.open_issues_count ?? 0,
          stargazersCount: data.stargazers_count ?? 0,
          forksCount: data.forks_count ?? 0,
          updatedAt: data.updated_at ?? null,
        },
        untrusted: true,
      };
    }

    if (toolName === "search_issues") {
      const query = String(validatedArgs.query).trim();
      if (!query) {
        throw new AppError(
          400,
          "invalid_tool_arguments",
          "Search query must not be empty."
        );
      }
      const perPage =
        typeof validatedArgs.perPage === "number" ? validatedArgs.perPage : 20;
      const page = typeof validatedArgs.page === "number" ? validatedArgs.page : 1;
      const params = new URLSearchParams({
        q: query,
        per_page: String(perPage),
        page: String(page),
      });
      if (typeof validatedArgs.sort === "string") {
        params.set("sort", validatedArgs.sort);
      }
      if (typeof validatedArgs.order === "string") {
        params.set("order", validatedArgs.order);
      }

      const { data } = await nativeHttpJsonRequest<{
        total_count?: number;
        incomplete_results?: boolean;
        items?: Array<Record<string, unknown>>;
      }>({
        method: "GET",
        url: `${GITHUB_API_BASE}/search/issues?${params.toString()}`,
        headers: githubHeaders(token),
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "GitHub",
      });

      const items = (Array.isArray(data.items) ? data.items : []).map((item) => ({
        id: item.id,
        number: item.number,
        title: item.title,
        state: item.state,
        htmlUrl: item.html_url ?? null,
        isPullRequest: Boolean(item.pull_request),
        createdAt: item.created_at ?? null,
        updatedAt: item.updated_at ?? null,
      }));

      return {
        data: {
          totalCount: data.total_count ?? items.length,
          incompleteResults: Boolean(data.incomplete_results),
          page,
          perPage,
          items,
        },
        untrusted: true,
      };
    }

    if (toolName === "get_pull_request") {
      const owner = assertSafeIdentifier(
        validatedArgs.owner,
        "owner",
        GITHUB_OWNER_RE
      );
      const repo = assertSafeIdentifier(
        validatedArgs.repo,
        "repo",
        GITHUB_REPO_RE
      );
      const pullNumber = validatedArgs.pullNumber as number;

      const { data } = await nativeHttpJsonRequest<Record<string, unknown>>({
        method: "GET",
        url: `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}`,
        headers: githubHeaders(token),
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "GitHub",
      });

      return {
        data: {
          id: data.id,
          number: data.number,
          title: data.title,
          state: data.state,
          draft: Boolean(data.draft),
          merged: Boolean(data.merged),
          htmlUrl: data.html_url ?? null,
          body: data.body ?? null,
          additions: data.additions ?? null,
          deletions: data.deletions ?? null,
          changedFiles: data.changed_files ?? null,
          createdAt: data.created_at ?? null,
          updatedAt: data.updated_at ?? null,
        },
        untrusted: true,
      };
    }

    // create_issue
    const owner = assertSafeIdentifier(
      validatedArgs.owner,
      "owner",
      GITHUB_OWNER_RE
    );
    const repo = assertSafeIdentifier(validatedArgs.repo, "repo", GITHUB_REPO_RE);
    const title = String(validatedArgs.title).trim();
    if (!title) {
      throw new AppError(
        400,
        "invalid_tool_arguments",
        "Issue title must not be empty."
      );
    }

    const payload: Record<string, unknown> = { title };
    if (typeof validatedArgs.body === "string") {
      payload.body = validatedArgs.body;
    }
    if (Array.isArray(validatedArgs.labels)) {
      payload.labels = validatedArgs.labels;
    }
    if (Array.isArray(validatedArgs.assignees)) {
      payload.assignees = validatedArgs.assignees;
    }

    const { data } = await nativeHttpJsonRequest<Record<string, unknown>>({
      method: "POST",
      url: `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
      headers: {
        ...githubHeaders(token),
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      networkPolicy: ctx.networkPolicy,
      signal: ctx.signal,
      timeoutMs: ctx.timeoutMs,
      maxResponseBytes: ctx.maxResponseBytes,
      providerLabel: "GitHub",
    });

    return {
      data: {
        id: data.id,
        number: data.number,
        title: data.title,
        state: data.state,
        htmlUrl: data.html_url ?? null,
        createdAt: data.created_at ?? null,
      },
      untrusted: true,
    };
  },
};
