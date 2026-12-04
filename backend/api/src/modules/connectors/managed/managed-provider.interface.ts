import type {
  ConnectorAuthStatus,
  ConnectorConnectionStatus,
  ConnectorRiskLevel,
} from "@prisma/client";
import type { NetworkSecurityPolicy } from "../network-guard.js";

export interface ManagedConnectorToolkitInfo {
  toolkitKey: string;
  name: string;
  description?: string;
  authSchemes?: string[];
  metadata?: Record<string, unknown>;
}

export interface ManagedConnectorAuthSessionInput {
  connectionId: string;
  userId: string;
  workspaceId: string;
  providerKey: string;
  redirectUri: string;
  state?: string;
  scopes?: string[];
  config?: Record<string, unknown>;
  networkPolicy?: NetworkSecurityPolicy;
  signal?: AbortSignal;
}

export interface ManagedConnectorAuthSessionResult {
  authorizationUrl: string;
  externalConnectionId?: string;
  expiresAt?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ManagedConnectorCallbackInput {
  connectionId: string;
  userId: string;
  workspaceId: string;
  providerKey: string;
  code?: string;
  externalConnectionId?: string;
  callbackParams?: Record<string, string>;
  config?: Record<string, unknown>;
  networkPolicy?: NetworkSecurityPolicy;
  signal?: AbortSignal;
}

export interface ManagedConnectorLookupInput {
  connectionId: string;
  userId: string;
  workspaceId: string;
  providerKey: string;
  externalConnectionId?: string | null;
  config?: Record<string, unknown>;
  networkPolicy?: NetworkSecurityPolicy;
  signal?: AbortSignal;
}

export interface ManagedConnectorConnectionState {
  externalConnectionId: string;
  externalAccountId?: string | null;
  externalAccountLabel?: string | null;
  authStatus: ConnectorAuthStatus;
  connectionStatus: ConnectorConnectionStatus;
  scopes?: string[];
  metadata?: Record<string, unknown>;
}

export interface ManagedConnectorToolSpec {
  providerToolName: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  riskLevel?: ConnectorRiskLevel;
  isIdempotent?: boolean;
  requiresApproval?: boolean;
  requiredScopes?: string[];
  rateLimitPerMinute?: number;
  metadata?: Record<string, unknown>;
}

export interface ManagedConnectorListToolsInput extends ManagedConnectorLookupInput {
  cursor?: string;
  limit?: number;
}

export interface ManagedConnectorListToolsResult {
  tools: ManagedConnectorToolSpec[];
  nextCursor?: string | null;
  truncated?: boolean;
}

export interface ManagedConnectorExecuteToolInput extends ManagedConnectorLookupInput {
  providerToolName: string;
  args: Record<string, unknown>;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface ManagedConnectorExecuteToolResult {
  data: unknown;
  truncated?: boolean;
  untrusted: true;
  providerCostMicroUsd?: number;
  metadata?: Record<string, unknown>;
}

export interface ManagedConnectorHealthCheckResult {
  healthy: boolean;
  status: "ok" | "degraded" | "unauthorized" | "error";
  latencyMs: number;
  message?: string;
}

export interface ManagedConnectorProviderAdapter {
  readonly key: string;
  readonly name: string;
  readonly description?: string;
  isConfigured(): boolean;
  listSupportedToolkits?(options?: {
    networkPolicy?: NetworkSecurityPolicy;
    signal?: AbortSignal;
  }): Promise<ManagedConnectorToolkitInfo[]>;
  initiateAuth?(
    input: ManagedConnectorAuthSessionInput
  ): Promise<ManagedConnectorAuthSessionResult>;
  completeAuth?(
    input: ManagedConnectorCallbackInput
  ): Promise<ManagedConnectorConnectionState>;
  getConnectionState?(
    input: ManagedConnectorLookupInput
  ): Promise<ManagedConnectorConnectionState>;
  listTools(
    input: ManagedConnectorListToolsInput
  ): Promise<ManagedConnectorListToolsResult>;
  executeTool(
    input: ManagedConnectorExecuteToolInput
  ): Promise<ManagedConnectorExecuteToolResult>;
  healthCheck?(
    input: ManagedConnectorLookupInput
  ): Promise<ManagedConnectorHealthCheckResult>;
  disconnect?(
    input: ManagedConnectorLookupInput
  ): Promise<{ disconnected: boolean }>;
}
