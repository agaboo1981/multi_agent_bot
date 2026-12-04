import type {
  ConnectorAuthType,
  ConnectorConnection,
  PrismaClient,
} from "@prisma/client";
import { AppError } from "../../shared/errors.js";
import { redactSensitiveText } from "../../shared/secret-guard.js";
import { decryptSecretPayload, encryptSecretPayload } from "./crypto.service.js";
import type { McpAuthConfig } from "./mcp/mcp.client.js";
import type {
  NativeConnectorKey,
  NativeCredentials,
  NativeOAuthClientOverrides,
} from "./native/native-provider.interface.js";
import { getNativeProvider } from "./native/native.registry.js";
import type { NetworkSecurityPolicy } from "./network-guard.js";

export interface StoredCredentialPayload extends Record<string, unknown> {
  authType: ConnectorAuthType;
  accessToken?: string;
  refreshToken?: string;
  tokenType?: string;
  apiKey?: string;
  bearerToken?: string;
  headerName?: string;
  headerValue?: string;
  expiresAt?: string | null;
  scopes?: string[];
}

export interface CredentialRuntimeOptions {
  encryptionKey?: string | Buffer;
  networkPolicy?: NetworkSecurityPolicy;
  oauthOverrides?: Partial<Record<NativeConnectorKey, NativeOAuthClientOverrides>>;
}

const REFRESH_BUFFER_MS = 60_000;
const inFlightRefreshes = new Map<string, Promise<StoredCredentialPayload>>();

export async function saveConnectionCredentials(
  prisma: PrismaClient,
  conn: Pick<ConnectorConnection, "id" | "userId" | "workspaceId">,
  payload: StoredCredentialPayload,
  runtime: CredentialRuntimeOptions = {}
): Promise<void> {
  const encryptedPayload = encryptSecretPayload(
    payload,
    {
      connectionId: conn.id,
      userId: conn.userId,
      workspaceId: conn.workspaceId,
      purpose: "credential",
    },
    runtime.encryptionKey
  );

  const expiresAt = payload.expiresAt ? new Date(payload.expiresAt) : null;

  await prisma.connectorCredential.upsert({
    where: { connectionId: conn.id },
    update: {
      authType: payload.authType,
      encryptedPayload,
      keyVersion: "v1",
      expiresAt,
      revokedAt: null,
      lastRefreshedAt: payload.refreshToken ? new Date() : undefined,
    },
    create: {
      connectionId: conn.id,
      userId: conn.userId,
      workspaceId: conn.workspaceId,
      authType: payload.authType,
      encryptedPayload,
      keyVersion: "v1",
      expiresAt,
    },
  });
}

export async function loadRawConnectionCredentials(
  prisma: PrismaClient,
  conn: Pick<ConnectorConnection, "id" | "userId" | "workspaceId" | "authType">,
  runtime: CredentialRuntimeOptions = {}
): Promise<StoredCredentialPayload | null> {
  if (conn.authType === "none") {
    return { authType: "none" };
  }

  const row = await prisma.connectorCredential.findFirst({
    where: {
      connectionId: conn.id,
      userId: conn.userId,
      workspaceId: conn.workspaceId,
      revokedAt: null,
    },
  });
  if (!row) {
    return null;
  }

  return decryptSecretPayload<StoredCredentialPayload>(
    row.encryptedPayload,
    {
      connectionId: conn.id,
      userId: conn.userId,
      workspaceId: conn.workspaceId,
      purpose: "credential",
    },
    runtime.encryptionKey
  );
}

export async function loadFreshConnectionCredentials(
  prisma: PrismaClient,
  conn: ConnectorConnection,
  runtime: CredentialRuntimeOptions = {},
  options: { forceRefresh?: boolean } = {}
): Promise<StoredCredentialPayload> {
  const payload = await loadRawConnectionCredentials(prisma, conn, runtime);
  if (!payload) {
    throw new AppError(
      401,
      "connector_unauthenticated",
      "Connector connection does not have active credentials."
    );
  }

  if (payload.authType !== "oauth2") {
    return payload;
  }

  const expiresMs = payload.expiresAt ? Date.parse(payload.expiresAt) : NaN;
  const needsRefresh =
    Boolean(options.forceRefresh) ||
    (Number.isFinite(expiresMs) && expiresMs <= Date.now() + REFRESH_BUFFER_MS);

  if (!needsRefresh) {
    return payload;
  }

  if (!payload.refreshToken) {
    await prisma.connectorConnection.update({
      where: { id: conn.id },
      data: {
        authStatus: "expired",
        connectionStatus: "degraded",
        lastErrorCode: "oauth_token_expired",
        lastErrorMessage: "OAuth access token expired and no refresh token is available.",
      },
    });
    throw new AppError(
      401,
      "oauth_token_expired",
      "OAuth access token expired and no refresh token is available."
    );
  }

  const existingRefresh = inFlightRefreshes.get(conn.id);
  if (existingRefresh) {
    return existingRefresh;
  }

  const refreshPromise = (async (): Promise<StoredCredentialPayload> => {
    const provider = getNativeProvider(conn.providerKey);
    if (!provider?.oauthConfig?.refreshToken) {
      throw new AppError(
        400,
        "oauth_refresh_unsupported",
        `Provider '${conn.providerKey}' does not support OAuth token refresh.`
      );
    }

    try {
      const overrides = runtime.oauthOverrides?.[provider.key];
      const tokenRes = await provider.oauthConfig.refreshToken({
        refreshToken: payload.refreshToken!,
        scopes: payload.scopes,
        overrides,
        networkPolicy: runtime.networkPolicy,
      });

      const nextPayload: StoredCredentialPayload = {
        authType: "oauth2",
        accessToken: tokenRes.accessToken,
        refreshToken: tokenRes.refreshToken ?? payload.refreshToken,
        tokenType: tokenRes.tokenType ?? payload.tokenType ?? "Bearer",
        expiresAt:
          tokenRes.expiresAt ??
          (tokenRes.expiresInSeconds
            ? new Date(Date.now() + tokenRes.expiresInSeconds * 1000).toISOString()
            : null),
        scopes: tokenRes.scopes ?? payload.scopes,
      };

      await saveConnectionCredentials(prisma, conn, nextPayload, runtime);
      await prisma.connectorConnection.update({
        where: { id: conn.id },
        data: {
          authStatus: "authenticated",
          connectionStatus: "connected",
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });
      return nextPayload;
    } catch (err) {
      const msg =
        err instanceof Error
          ? redactSensitiveText(err.message).slice(0, 400)
          : "OAuth token refresh failed.";
      await prisma.connectorConnection.update({
        where: { id: conn.id },
        data: {
          authStatus: "refresh_failed",
          connectionStatus: "degraded",
          lastErrorCode: "oauth_refresh_failed",
          lastErrorMessage: msg,
        },
      });
      if (err instanceof AppError) throw err;
      throw new AppError(401, "oauth_refresh_failed", msg);
    } finally {
      inFlightRefreshes.delete(conn.id);
    }
  })();

  inFlightRefreshes.set(conn.id, refreshPromise);
  return refreshPromise;
}

export async function revokeAndDeleteConnectionCredentials(
  prisma: PrismaClient,
  conn: ConnectorConnection,
  runtime: CredentialRuntimeOptions = {}
): Promise<{ remoteRevoked: boolean }> {
  let remoteRevoked = false;
  const payload = await loadRawConnectionCredentials(prisma, conn, runtime).catch(
    () => null
  );

  if (payload && conn.category === "native") {
    const provider = getNativeProvider(conn.providerKey);
    const tokenToRevoke = payload.refreshToken ?? payload.accessToken;
    if (provider?.oauthConfig?.revokeToken && tokenToRevoke) {
      try {
        const res = await provider.oauthConfig.revokeToken({
          token: tokenToRevoke,
          tokenTypeHint: payload.refreshToken ? "refresh_token" : "access_token",
          overrides: runtime.oauthOverrides?.[provider.key],
          networkPolicy: runtime.networkPolicy,
        });
        remoteRevoked = res.revoked;
      } catch {
        remoteRevoked = false;
      }
    }
  }

  await prisma.connectorCredential.deleteMany({
    where: {
      connectionId: conn.id,
      userId: conn.userId,
      workspaceId: conn.workspaceId,
    },
  });

  return { remoteRevoked };
}

export function toNativeCredentials(payload: StoredCredentialPayload): NativeCredentials {
  return {
    authType: payload.authType,
    accessToken: payload.accessToken,
    refreshToken: payload.refreshToken,
    tokenType: payload.tokenType,
    expiresAt: payload.expiresAt,
    scopes: payload.scopes,
    apiKey: payload.apiKey ?? payload.bearerToken ?? payload.accessToken,
    headers:
      payload.headerName && payload.headerValue
        ? { [payload.headerName]: payload.headerValue }
        : undefined,
  };
}

export function toMcpAuthConfig(payload: StoredCredentialPayload | null): McpAuthConfig {
  if (!payload || payload.authType === "none") {
    return { type: "none" };
  }
  if (payload.authType === "bearer_token") {
    const token = payload.bearerToken ?? payload.accessToken ?? payload.apiKey;
    if (!token) {
      throw new AppError(401, "connector_unauthenticated", "Missing bearer token.");
    }
    return { type: "bearer_token", token };
  }
  if (payload.authType === "oauth2") {
    if (!payload.accessToken) {
      throw new AppError(401, "connector_unauthenticated", "Missing OAuth access token.");
    }
    return { type: "oauth2", accessToken: payload.accessToken };
  }
  if (payload.authType === "api_key") {
    const apiKey = payload.apiKey ?? payload.bearerToken ?? payload.accessToken;
    if (!apiKey) {
      throw new AppError(401, "connector_unauthenticated", "Missing API key.");
    }
    return {
      type: "api_key",
      apiKey,
      ...(payload.headerName ? { headerName: payload.headerName } : {}),
    };
  }
  if (payload.authType === "custom_header") {
    if (!payload.headerName || !payload.headerValue) {
      throw new AppError(401, "connector_unauthenticated", "Missing custom header credentials.");
    }
    return {
      type: "custom_header",
      headerName: payload.headerName,
      headerValue: payload.headerValue,
    };
  }
  return { type: "none" };
}
