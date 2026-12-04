import { AppError } from "../../../shared/errors.js";
import {
  redactJsonDetails,
  redactSensitiveText,
} from "../../../shared/secret-guard.js";
import {
  assertSafeOutboundUrl,
  safeOutboundHttpRequest,
  type NetworkSecurityPolicy,
  type SafeHttpResponse,
} from "../network-guard.js";
import {
  sanitizeUntrustedToolMetadata,
  type SanitizedToolMetadata,
} from "../schema-validator.js";

export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export type McpProtocolVersion = (typeof MCP_SUPPORTED_PROTOCOL_VERSIONS)[number];

export const DEFAULT_MCP_PROTOCOL_VERSION: McpProtocolVersion = "2025-06-18";

export const DEFAULT_MCP_MAX_TOOL_PAGES = 20;
export const DEFAULT_MCP_MAX_TOOLS = 200;
export const DEFAULT_MCP_TIMEOUT_MS = 15_000;
export const DEFAULT_MCP_MAX_RESPONSE_BYTES = 262_144;
export const DEFAULT_MCP_MAX_TOOL_RESULT_BYTES = 131_072;

export type McpTransportMode = "auto" | "streamable_http" | "http_sse" | "legacy_sse" | "sse";
export type ResolvedMcpTransport = "streamable_http" | "http_sse";

export type McpAuthType =
  | "none"
  | "bearer_token"
  | "api_key"
  | "custom_header"
  | "oauth2";

export type McpAuthConfig =
  | { type: "none" }
  | { type: "bearer_token"; token: string }
  | { type: "oauth2"; accessToken: string }
  | {
      type: "api_key";
      apiKey: string;
      headerName?: string;
      prefix?: string;
    }
  | {
      type: "custom_header";
      headers?: Record<string, string>;
      headerName?: string;
      headerValue?: string;
    };

export interface McpClientInfo {
  name: string;
  version: string;
}

export interface McpSessionState {
  serverUrl: string;
  transport: ResolvedMcpTransport;
  protocolVersion: McpProtocolVersion;
  sessionId: string | null;
  messageEndpointUrl: string | null;
  capabilities: Record<string, unknown>;
  serverInfo: {
    name?: string;
    version?: string;
    title?: string;
  } | null;
  instructions?: string;
}

export interface McpConnectionConfig {
  serverUrl: string;
  transport?: McpTransportMode;
  protocolVersion?: McpProtocolVersion;
  sessionId?: string | null;
  messageEndpointUrl?: string | null;
  capabilities?: Record<string, unknown>;
  auth?: McpAuthConfig;
  networkPolicy?: NetworkSecurityPolicy;
  clientInfo?: McpClientInfo;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface McpRequestOptions {
  session?: Partial<McpSessionState>;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
  onSessionRefreshed?: (session: McpSessionState) => void | Promise<void>;
}

export interface McpInitializeOptions extends McpRequestOptions {
  capabilities?: Record<string, unknown>;
}

export interface McpInitializeResult extends McpSessionState {
  session: McpSessionState;
}

export interface McpPingResult {
  ok: boolean;
  latencyMs: number;
  reinitialized: boolean;
  session: McpSessionState;
}

export interface McpDiscoveredTool extends SanitizedToolMetadata {
  providerToolName: string;
  annotations?: Record<string, unknown>;
  isUntrustedMetadata: true;
}

export interface McpListToolsOptions extends McpRequestOptions {
  cursor?: string;
  maxPages?: number;
  maxTools?: number;
}

export interface McpListToolsResult {
  tools: McpDiscoveredTool[];
  truncated: boolean;
  pagesFetched: number;
  nextCursor: string | null;
  reinitialized: boolean;
  session: McpSessionState;
}

export interface McpCallToolOptions extends McpRequestOptions {
  maxResultBytes?: number;
}

export interface McpToolContentBlock {
  type: string;
  text?: string;
  mimeType?: string;
  data?: string;
  uri?: string;
  [key: string]: unknown;
}

export interface McpCallToolResult {
  toolName: string;
  content: McpToolContentBlock[];
  structuredContent?: unknown;
  text: string;
  isError: boolean;
  untrusted: true;
  truncated: boolean;
  reinitialized: boolean;
  session: McpSessionState;
}

export interface McpCloseSessionResult {
  closed: boolean;
  statusCode?: number;
}

export class McpClientError extends AppError {
  readonly retryable: boolean;

  constructor(
    code: string,
    message: string,
    statusCode = 502,
    retryable = false
  ) {
    super(statusCode, code, redactSensitiveText(message));
    this.name = "McpClientError";
    this.retryable = retryable;
  }
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

interface ParsedSseEvent {
  event: string;
  data: string;
  id?: string;
}

const UNSAFE_AUTH_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "proxy-connection",
  "te",
  "trailer",
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
]);

const VALID_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// eslint-disable-next-line no-control-regex
const HEADER_CONTROL_CHARS_RE = /[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

let rpcIdSequence = 1;

function nextRpcId(): number {
  const id = rpcIdSequence;
  rpcIdSequence = rpcIdSequence >= Number.MAX_SAFE_INTEGER ? 1 : rpcIdSequence + 1;
  return id;
}

function isSupportedProtocolVersion(value: unknown): value is McpProtocolVersion {
  return (
    typeof value === "string" &&
    (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(value)
  );
}

function getHeaderCaseInsensitive(
  headers: Record<string, string>,
  targetName: string
): string | undefined {
  const lower = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

function resolveDefaultTimeoutMs(
  config: McpConnectionConfig,
  options?: McpRequestOptions
): number {
  const envVal = Number(process.env.MCP_REQUEST_TIMEOUT_MS);
  const envTimeout =
    Number.isFinite(envVal) && envVal >= 500 ? envVal : undefined;
  return (
    options?.timeoutMs ??
    config.timeoutMs ??
    config.networkPolicy?.timeoutMs ??
    envTimeout ??
    DEFAULT_MCP_TIMEOUT_MS
  );
}

function resolveDefaultMaxResponseBytes(
  config: McpConnectionConfig,
  options?: McpRequestOptions
): number {
  const envVal = Number(process.env.MCP_MAX_RESPONSE_BYTES);
  const envMax = Number.isFinite(envVal) && envVal >= 1024 ? envVal : undefined;
  return (
    options?.maxResponseBytes ??
    config.maxResponseBytes ??
    config.networkPolicy?.maxResponseBytes ??
    envMax ??
    DEFAULT_MCP_MAX_RESPONSE_BYTES
  );
}

function assertValidHeaderEntry(rawName: string, rawValue: string): [string, string] {
  const name = rawName.trim();
  if (!name || name.startsWith(":") || !VALID_HEADER_NAME_RE.test(name)) {
    throw new McpClientError(
      "mcp_unsafe_header",
      `Invalid HTTP header name '${rawName}'.`,
      400,
      false
    );
  }
  if (UNSAFE_AUTH_HEADERS.has(name.toLowerCase())) {
    throw new McpClientError(
      "mcp_unsafe_header",
      `Header '${name}' is forbidden in MCP connector auth configuration.`,
      400,
      false
    );
  }
  if (HEADER_CONTROL_CHARS_RE.test(name) || HEADER_CONTROL_CHARS_RE.test(rawValue)) {
    throw new McpClientError(
      "mcp_unsafe_header",
      `Header '${name}' contains forbidden control or CRLF characters.`,
      400,
      false
    );
  }
  return [name, rawValue.trim()];
}

export function buildMcpAuthHeaders(auth?: McpAuthConfig): Record<string, string> {
  if (!auth || auth.type === "none") {
    return {};
  }

  if (auth.type === "bearer_token") {
    const token = auth.token?.trim();
    if (!token || HEADER_CONTROL_CHARS_RE.test(token)) {
      throw new McpClientError(
        "mcp_invalid_auth",
        "Bearer token must be a non-empty single-line string.",
        400,
        false
      );
    }
    return { authorization: `Bearer ${token}` };
  }

  if (auth.type === "oauth2") {
    const token = auth.accessToken?.trim();
    if (!token || HEADER_CONTROL_CHARS_RE.test(token)) {
      throw new McpClientError(
        "mcp_invalid_auth",
        "OAuth2 access token must be a non-empty single-line string.",
        400,
        false
      );
    }
    return { authorization: `Bearer ${token}` };
  }

  if (auth.type === "api_key") {
    const apiKey = auth.apiKey?.trim();
    if (!apiKey || HEADER_CONTROL_CHARS_RE.test(apiKey)) {
      throw new McpClientError(
        "mcp_invalid_auth",
        "API key must be a non-empty single-line string.",
        400,
        false
      );
    }
    const headerName = auth.headerName?.trim() || "x-api-key";
    const prefix = auth.prefix ?? "";
    if (HEADER_CONTROL_CHARS_RE.test(prefix)) {
      throw new McpClientError(
        "mcp_unsafe_header",
        "API key prefix contains forbidden control characters.",
        400,
        false
      );
    }
    const [safeName, safeVal] = assertValidHeaderEntry(
      headerName,
      `${prefix}${apiKey}`
    );
    return { [safeName]: safeVal };
  }

  if (auth.type === "custom_header") {
    const out: Record<string, string> = {};
    if (auth.headers && typeof auth.headers === "object") {
      for (const [k, v] of Object.entries(auth.headers)) {
        if (typeof v !== "string") {
          throw new McpClientError(
            "mcp_unsafe_header",
            `Custom header '${k}' value must be a string.`,
            400,
            false
          );
        }
        const [safeName, safeVal] = assertValidHeaderEntry(k, v);
        out[safeName] = safeVal;
      }
    }
    if (auth.headerName !== undefined) {
      if (typeof auth.headerValue !== "string") {
        throw new McpClientError(
          "mcp_unsafe_header",
          "Custom header value must be a string.",
          400,
          false
        );
      }
      const [safeName, safeVal] = assertValidHeaderEntry(
        auth.headerName,
        auth.headerValue
      );
      out[safeName] = safeVal;
    }
    if (Object.keys(out).length === 0) {
      throw new McpClientError(
        "mcp_invalid_auth",
        "Custom header auth requires at least one valid header.",
        400,
        false
      );
    }
    return out;
  }

  throw new McpClientError(
    "mcp_invalid_auth",
    "Unsupported MCP authentication mode.",
    400,
    false
  );
}

function toMcpClientError(err: unknown): McpClientError {
  if (err instanceof McpClientError) {
    return err;
  }
  if (err instanceof AppError) {
    const retryable =
      err.code === "connector_timeout" ||
      err.code === "upstream_network_error" ||
      err.statusCode === 429 ||
      err.statusCode === 503 ||
      err.statusCode === 504;
    return new McpClientError(err.code, err.message, err.statusCode, retryable);
  }
  return new McpClientError(
    "mcp_upstream_error",
    err instanceof Error ? err.message : "MCP request failed.",
    502,
    false
  );
}

function parseSseEvents(rawText: string): ParsedSseEvent[] {
  const lines = rawText.split(/\r\n|\n|\r/);
  const events: ParsedSseEvent[] = [];

  let currentEvent = "message";
  let dataLines: string[] = [];
  let currentId: string | undefined;

  const flush = () => {
    if (dataLines.length > 0 || currentId !== undefined) {
      events.push({
        event: currentEvent || "message",
        data: dataLines.join("\n"),
        ...(currentId !== undefined ? { id: currentId } : {}),
      });
    }
    currentEvent = "message";
    dataLines = [];
    currentId = undefined;
  };

  for (const line of lines) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) {
      continue;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }

    if (field === "event") {
      currentEvent = value;
    } else if (field === "data") {
      dataLines.push(value);
    } else if (field === "id") {
      currentId = value;
    }
  }

  flush();
  return events;
}

function extractJsonRpcFromSse(
  rawText: string,
  expectedId: number | string
): JsonRpcResponse {
  const events = parseSseEvents(rawText);
  const candidates: JsonRpcResponse[] = [];

  for (const ev of events) {
    if (!ev.data.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(ev.data);
    } catch {
      continue;
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rpc = item as JsonRpcResponse;
        if ("result" in rpc || "error" in rpc) {
          candidates.push(rpc);
        }
      }
    }
  }

  const exact = candidates.find((c) => c.id === expectedId);
  if (exact) {
    return exact;
  }
  if (candidates.length === 1 && (candidates[0]!.id === undefined || candidates[0]!.id === null)) {
    return candidates[0]!;
  }

  throw new McpClientError(
    "mcp_invalid_response",
    "MCP SSE stream did not contain a matching JSON-RPC response.",
    502,
    false
  );
}

function parseJsonRpcHttpResponse(
  res: SafeHttpResponse,
  expectedId: number | string
): JsonRpcResponse {
  const contentType = (
    getHeaderCaseInsensitive(res.headers, "content-type") ?? ""
  ).toLowerCase();
  const bodyText = res.body.toString("utf8");

  if (contentType.includes("text/event-stream")) {
    return extractJsonRpcFromSse(bodyText, expectedId);
  }

  if (!bodyText.trim()) {
    throw new McpClientError(
      "mcp_invalid_response",
      "MCP server returned an empty JSON-RPC response body.",
      502,
      false
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new McpClientError(
      "mcp_invalid_response",
      "MCP server returned malformed JSON.",
      502,
      false
    );
  }

  if (Array.isArray(parsed)) {
    const matched = parsed.find(
      (entry): entry is JsonRpcResponse =>
        Boolean(entry) &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        (entry as JsonRpcResponse).id === expectedId
    );
    if (!matched) {
      throw new McpClientError(
        "mcp_invalid_response",
        "MCP JSON-RPC batch response did not include matching request id.",
        502,
        false
      );
    }
    return matched;
  }

  if (!parsed || typeof parsed !== "object") {
    throw new McpClientError(
      "mcp_invalid_response",
      "MCP JSON-RPC response must be an object.",
      502,
      false
    );
  }

  return parsed as JsonRpcResponse;
}

function isSessionExpiredErrorResponse(
  status: number,
  bodyText: string,
  rpcError?: JsonRpcErrorObject
): boolean {
  if (status === 404) {
    return true;
  }
  const combined = `${bodyText} ${rpcError?.message ?? ""}`;
  return /(?:session.*(?:expired|invalid|not\s*found|unknown|terminated|required|missing)|(?:unknown|invalid|missing)\s+session)/i.test(
    combined
  );
}

function mapHttpErrorStatus(status: number, bodyText: string): McpClientError {
  const snippet = redactSensitiveText(bodyText.trim().slice(0, 300));
  if (status === 401) {
    return new McpClientError(
      "mcp_unauthorized",
      snippet ? `MCP server unauthorized (401): ${snippet}` : "MCP server returned 401 Unauthorized.",
      401,
      false
    );
  }
  if (status === 403) {
    return new McpClientError(
      "mcp_forbidden",
      snippet ? `MCP server forbidden (403): ${snippet}` : "MCP server returned 403 Forbidden.",
      403,
      false
    );
  }
  if (status === 404) {
    return new McpClientError(
      "mcp_session_expired",
      "MCP endpoint or session was not found (HTTP 404).",
      404,
      false
    );
  }
  if (status === 429) {
    return new McpClientError(
      "mcp_rate_limited",
      "MCP server rate limit exceeded (HTTP 429).",
      429,
      true
    );
  }
  if (status === 408 || status === 504) {
    return new McpClientError(
      "mcp_timeout",
      `MCP server timed out (HTTP ${status}).`,
      504,
      true
    );
  }
  if (status >= 500) {
    return new McpClientError(
      "mcp_upstream_error",
      snippet ? `MCP upstream error (HTTP ${status}): ${snippet}` : `MCP upstream error (HTTP ${status}).`,
      502,
      true
    );
  }
  return new McpClientError(
    "mcp_http_error",
    snippet ? `MCP HTTP error (${status}): ${snippet}` : `MCP server rejected request (HTTP ${status}).`,
    status >= 400 && status < 500 ? status : 502,
    false
  );
}

function mapJsonRpcError(rpcErr: JsonRpcErrorObject): McpClientError {
  const code = typeof rpcErr.code === "number" ? rpcErr.code : -32603;
  const msg = redactSensitiveText(
    typeof rpcErr.message === "string" && rpcErr.message.trim()
      ? rpcErr.message
      : `JSON-RPC error (${code})`
  );

  if (code === -32601) {
    return new McpClientError("mcp_method_not_found", msg, 400, false);
  }
  if (code === -32602 || code === -32600 || code === -32700) {
    return new McpClientError("mcp_invalid_request", msg, 400, false);
  }
  if (code === -32001 || code === -32002) {
    return new McpClientError("mcp_upstream_error", msg, 502, true);
  }
  const retryable = code <= -32000 && code >= -32099;
  return new McpClientError("mcp_rpc_error", msg, 502, retryable);
}

function buildCombinedSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) {
    return timeoutSignal;
  }
  return AbortSignal.any([callerSignal, timeoutSignal]);
}

async function performSafeRequest(
  url: string,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  config: McpConnectionConfig,
  options?: McpRequestOptions
): Promise<SafeHttpResponse> {
  const timeoutMs = resolveDefaultTimeoutMs(config, options);
  const maxResponseBytes = resolveDefaultMaxResponseBytes(config, options);
  const signal = buildCombinedSignal(options?.signal, timeoutMs);

  try {
    return await safeOutboundHttpRequest(
      {
        method,
        url,
        headers,
        ...(body !== undefined ? { body } : {}),
        timeoutMs,
        maxResponseBytes,
        signal,
      },
      config.networkPolicy ?? {}
    );
  } catch (err) {
    throw toMcpClientError(err);
  }
}

function buildInitialSessionState(
  config: McpConnectionConfig,
  options?: McpRequestOptions
): McpSessionState {
  const override = options?.session;
  const rawTransport = override?.transport ?? config.transport ?? "streamable_http";
  const resolvedTransport: ResolvedMcpTransport =
    rawTransport === "http_sse" || rawTransport === "legacy_sse" || rawTransport === "sse"
      ? "http_sse"
      : "streamable_http";

  const candidateVersion = override?.protocolVersion ?? config.protocolVersion;
  const protocolVersion: McpProtocolVersion = isSupportedProtocolVersion(candidateVersion)
    ? candidateVersion
    : DEFAULT_MCP_PROTOCOL_VERSION;

  return {
    serverUrl: override?.serverUrl ?? config.serverUrl,
    transport: resolvedTransport,
    protocolVersion,
    sessionId: override?.sessionId ?? config.sessionId ?? null,
    messageEndpointUrl:
      override?.messageEndpointUrl ?? config.messageEndpointUrl ?? null,
    capabilities: override?.capabilities ?? config.capabilities ?? {},
    serverInfo: override?.serverInfo ?? null,
    instructions: override?.instructions,
  };
}

function resolveTargetPostUrl(session: McpSessionState): string {
  if (session.transport === "http_sse") {
    return session.messageEndpointUrl || session.serverUrl;
  }
  return session.serverUrl;
}

function buildJsonRpcHeaders(
  authHeaders: Record<string, string>,
  session: McpSessionState,
  includeProtocolVersionHeader: boolean
): Record<string, string> {
  const headers: Record<string, string> = {
    ...authHeaders,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (includeProtocolVersionHeader) {
    headers["mcp-protocol-version"] = session.protocolVersion;
  }
  if (session.sessionId) {
    headers["mcp-session-id"] = session.sessionId;
  }
  return headers;
}

async function discoverLegacySseEndpoint(
  serverUrl: string,
  authHeaders: Record<string, string>,
  config: McpConnectionConfig,
  options?: McpRequestOptions
): Promise<string> {
  const res = await performSafeRequest(
    serverUrl,
    "GET",
    {
      ...authHeaders,
      accept: "text/event-stream",
      "cache-control": "no-cache",
    },
    undefined,
    config,
    options
  );

  if (res.status < 200 || res.status >= 300) {
    throw mapHttpErrorStatus(res.status, res.body.toString("utf8"));
  }

  const events = parseSseEvents(res.body.toString("utf8"));
  const endpointEvent = events.find(
    (ev) => ev.event.trim().toLowerCase() === "endpoint" && ev.data.trim().length > 0
  );

  if (!endpointEvent) {
    throw new McpClientError(
      "mcp_sse_endpoint_missing",
      "Legacy HTTP+SSE server did not emit an 'endpoint' event.",
      502,
      false
    );
  }

  const rawEndpoint = endpointEvent.data.trim();
  let resolvedUrl: string;
  try {
    resolvedUrl = new URL(rawEndpoint, res.url || serverUrl).toString();
  } catch {
    throw new McpClientError(
      "mcp_invalid_endpoint_url",
      "Legacy HTTP+SSE endpoint event contained an invalid URL.",
      502,
      false
    );
  }

  try {
    const validated = await assertSafeOutboundUrl(
      resolvedUrl,
      config.networkPolicy ?? {}
    );
    return validated.url.toString();
  } catch (err) {
    throw toMcpClientError(err);
  }
}

async function sendInitializedNotification(
  targetUrl: string,
  authHeaders: Record<string, string>,
  session: McpSessionState,
  config: McpConnectionConfig,
  options?: McpRequestOptions
): Promise<void> {
  const notification: JsonRpcNotification = {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  };

  const res = await performSafeRequest(
    targetUrl,
    "POST",
    buildJsonRpcHeaders(authHeaders, session, true),
    JSON.stringify(notification),
    config,
    options
  );

  if (res.status === 200 || res.status === 202 || res.status === 204) {
    return;
  }

  // Some servers return 404/405/etc. if notification fails; surface HTTP errors cleanly
  if (res.status >= 400) {
    throw mapHttpErrorStatus(res.status, res.body.toString("utf8"));
  }
}

function isProtocolVersionRejection(
  status: number,
  bodyText: string,
  rpcError?: JsonRpcErrorObject
): boolean {
  const combined = `${bodyText} ${rpcError?.message ?? ""}`;
  return (
    (status === 400 || rpcError?.code === -32602) &&
    /protocol\s*version|unsupported\s+version/i.test(combined)
  );
}

async function initializeStreamableHttp(
  config: McpConnectionConfig,
  authHeaders: Record<string, string>,
  attemptedVersions: McpProtocolVersion[],
  options?: McpInitializeOptions
): Promise<McpInitializeResult> {
  let lastError: McpClientError | null = null;

  for (let i = 0; i < attemptedVersions.length; i++) {
    const version = attemptedVersions[i]!;
    const rpcId = nextRpcId();
    const requestPayload: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: rpcId,
      method: "initialize",
      params: {
        protocolVersion: version,
        capabilities: options?.capabilities ?? {},
        clientInfo: config.clientInfo ?? {
          name: "user-twin-api",
          version: "1.0.0",
        },
      },
    };

    const res = await performSafeRequest(
      config.serverUrl,
      "POST",
      {
        ...authHeaders,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      JSON.stringify(requestPayload),
      config,
      options
    );

    const bodyText = res.body.toString("utf8");

    if (res.status < 200 || res.status >= 300) {
      if (
        i + 1 < attemptedVersions.length &&
        isProtocolVersionRejection(res.status, bodyText)
      ) {
        lastError = mapHttpErrorStatus(res.status, bodyText);
        continue;
      }
      throw mapHttpErrorStatus(res.status, bodyText);
    }

    const rpcResponse = parseJsonRpcHttpResponse(res, rpcId);
    if (rpcResponse.error) {
      if (
        i + 1 < attemptedVersions.length &&
        isProtocolVersionRejection(res.status, bodyText, rpcResponse.error)
      ) {
        lastError = mapJsonRpcError(rpcResponse.error);
        continue;
      }
      throw mapJsonRpcError(rpcResponse.error);
    }

    const resultObj =
      rpcResponse.result && typeof rpcResponse.result === "object" && !Array.isArray(rpcResponse.result)
        ? (rpcResponse.result as Record<string, unknown>)
        : {};

    const serverProtocol = resultObj.protocolVersion;
    let negotiatedVersion: McpProtocolVersion = version;
    if (serverProtocol !== undefined) {
      if (!isSupportedProtocolVersion(serverProtocol)) {
        throw new McpClientError(
          "mcp_unsupported_protocol_version",
          `MCP server negotiated unsupported protocol version '${String(serverProtocol)}'.`,
          400,
          false
        );
      }
      negotiatedVersion = serverProtocol;
    }

    const sessionId =
      getHeaderCaseInsensitive(res.headers, "mcp-session-id")?.trim() || null;
    const capabilities =
      resultObj.capabilities &&
      typeof resultObj.capabilities === "object" &&
      !Array.isArray(resultObj.capabilities)
        ? (resultObj.capabilities as Record<string, unknown>)
        : {};
    const serverInfoRaw =
      resultObj.serverInfo &&
      typeof resultObj.serverInfo === "object" &&
      !Array.isArray(resultObj.serverInfo)
        ? (resultObj.serverInfo as Record<string, unknown>)
        : null;
    const serverInfo = serverInfoRaw
      ? {
          ...(typeof serverInfoRaw.name === "string" ? { name: serverInfoRaw.name } : {}),
          ...(typeof serverInfoRaw.version === "string"
            ? { version: serverInfoRaw.version }
            : {}),
          ...(typeof serverInfoRaw.title === "string" ? { title: serverInfoRaw.title } : {}),
        }
      : null;

    const session: McpSessionState = {
      serverUrl: config.serverUrl,
      transport: "streamable_http",
      protocolVersion: negotiatedVersion,
      sessionId,
      messageEndpointUrl: null,
      capabilities,
      serverInfo,
      ...(typeof resultObj.instructions === "string"
        ? { instructions: redactSensitiveText(resultObj.instructions) }
        : {}),
    };

    await sendInitializedNotification(
      config.serverUrl,
      authHeaders,
      session,
      config,
      options
    );

    if (options?.onSessionRefreshed) {
      await options.onSessionRefreshed(session);
    }

    return {
      ...session,
      session,
    };
  }

  throw (
    lastError ??
    new McpClientError(
      "mcp_unsupported_protocol_version",
      "Unable to negotiate a supported MCP protocol version.",
      400,
      false
    )
  );
}

async function initializeLegacyHttpSse(
  config: McpConnectionConfig,
  authHeaders: Record<string, string>,
  attemptedVersions: McpProtocolVersion[],
  options?: McpInitializeOptions
): Promise<McpInitializeResult> {
  const endpointUrl = await discoverLegacySseEndpoint(
    config.serverUrl,
    authHeaders,
    config,
    options
  );

  let lastError: McpClientError | null = null;
  for (let i = 0; i < attemptedVersions.length; i++) {
    const version = attemptedVersions[i]!;
    const rpcId = nextRpcId();
    const requestPayload: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: rpcId,
      method: "initialize",
      params: {
        protocolVersion: version,
        capabilities: options?.capabilities ?? {},
        clientInfo: config.clientInfo ?? {
          name: "user-twin-api",
          version: "1.0.0",
        },
      },
    };

    const res = await performSafeRequest(
      endpointUrl,
      "POST",
      {
        ...authHeaders,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      JSON.stringify(requestPayload),
      config,
      options
    );

    const bodyText = res.body.toString("utf8");
    if (res.status < 200 || res.status >= 300) {
      if (
        i + 1 < attemptedVersions.length &&
        isProtocolVersionRejection(res.status, bodyText)
      ) {
        lastError = mapHttpErrorStatus(res.status, bodyText);
        continue;
      }
      throw mapHttpErrorStatus(res.status, bodyText);
    }

    const rpcResponse = parseJsonRpcHttpResponse(res, rpcId);
    if (rpcResponse.error) {
      if (
        i + 1 < attemptedVersions.length &&
        isProtocolVersionRejection(res.status, bodyText, rpcResponse.error)
      ) {
        lastError = mapJsonRpcError(rpcResponse.error);
        continue;
      }
      throw mapJsonRpcError(rpcResponse.error);
    }

    const resultObj =
      rpcResponse.result && typeof rpcResponse.result === "object" && !Array.isArray(rpcResponse.result)
        ? (rpcResponse.result as Record<string, unknown>)
        : {};

    const serverProtocol = resultObj.protocolVersion;
    let negotiatedVersion: McpProtocolVersion = version;
    if (serverProtocol !== undefined) {
      if (!isSupportedProtocolVersion(serverProtocol)) {
        throw new McpClientError(
          "mcp_unsupported_protocol_version",
          `MCP server negotiated unsupported protocol version '${String(serverProtocol)}'.`,
          400,
          false
        );
      }
      negotiatedVersion = serverProtocol;
    }

    const sessionId =
      getHeaderCaseInsensitive(res.headers, "mcp-session-id")?.trim() || null;
    const capabilities =
      resultObj.capabilities &&
      typeof resultObj.capabilities === "object" &&
      !Array.isArray(resultObj.capabilities)
        ? (resultObj.capabilities as Record<string, unknown>)
        : {};
    const serverInfoRaw =
      resultObj.serverInfo &&
      typeof resultObj.serverInfo === "object" &&
      !Array.isArray(resultObj.serverInfo)
        ? (resultObj.serverInfo as Record<string, unknown>)
        : null;
    const serverInfo = serverInfoRaw
      ? {
          ...(typeof serverInfoRaw.name === "string" ? { name: serverInfoRaw.name } : {}),
          ...(typeof serverInfoRaw.version === "string"
            ? { version: serverInfoRaw.version }
            : {}),
          ...(typeof serverInfoRaw.title === "string" ? { title: serverInfoRaw.title } : {}),
        }
      : null;

    const session: McpSessionState = {
      serverUrl: config.serverUrl,
      transport: "http_sse",
      protocolVersion: negotiatedVersion,
      sessionId,
      messageEndpointUrl: endpointUrl,
      capabilities,
      serverInfo,
      ...(typeof resultObj.instructions === "string"
        ? { instructions: redactSensitiveText(resultObj.instructions) }
        : {}),
    };

    await sendInitializedNotification(
      endpointUrl,
      authHeaders,
      session,
      config,
      options
    );

    if (options?.onSessionRefreshed) {
      await options.onSessionRefreshed(session);
    }

    return {
      ...session,
      session,
    };
  }

  throw (
    lastError ??
    new McpClientError(
      "mcp_unsupported_protocol_version",
      "Unable to negotiate a supported MCP protocol version.",
      400,
      false
    )
  );
}

export async function initializeMcpConnection(
  config: McpConnectionConfig,
  options?: McpInitializeOptions
): Promise<McpInitializeResult> {
  const authHeaders = buildMcpAuthHeaders(config.auth);
  const mode = options?.session?.transport ?? config.transport ?? "auto";

  const attemptedVersions: McpProtocolVersion[] =
    config.protocolVersion && isSupportedProtocolVersion(config.protocolVersion)
      ? [config.protocolVersion]
      : [...MCP_SUPPORTED_PROTOCOL_VERSIONS];

  if (mode === "http_sse" || mode === "legacy_sse" || mode === "sse") {
    return initializeLegacyHttpSse(config, authHeaders, attemptedVersions, options);
  }

  if (mode === "streamable_http") {
    return initializeStreamableHttp(config, authHeaders, attemptedVersions, options);
  }

  // "auto": Try Streamable HTTP primary transport first, falling back to legacy HTTP+SSE on 404/405/501
  try {
    return await initializeStreamableHttp(
      config,
      authHeaders,
      attemptedVersions,
      options
    );
  } catch (err) {
    if (
      err instanceof McpClientError &&
      (err.statusCode === 404 || err.statusCode === 405 || err.statusCode === 501)
    ) {
      return initializeLegacyHttpSse(config, authHeaders, attemptedVersions, options);
    }
    throw err;
  }
}

async function executeJsonRpcWithSingleReinit(
  config: McpConnectionConfig,
  method: string,
  params: Record<string, unknown> | undefined,
  options?: McpRequestOptions,
  allowReinit = true
): Promise<{
  result: unknown;
  session: McpSessionState;
  reinitialized: boolean;
}> {
  const authHeaders = buildMcpAuthHeaders(config.auth);
  let session = buildInitialSessionState(config, options);
  let reinitialized = !allowReinit;

  if (session.transport === "http_sse" && !session.messageEndpointUrl) {
    const initRes = await initializeMcpConnection(config, options);
    session = initRes.session;
    reinitialized = true;
  }

  const dispatchOnce = async (activeSession: McpSessionState): Promise<unknown> => {
    if (activeSession.transport === "http_sse" && activeSession.messageEndpointUrl) {
      try {
        await assertSafeOutboundUrl(
          activeSession.messageEndpointUrl,
          config.networkPolicy ?? {}
        );
      } catch (err) {
        throw toMcpClientError(err);
      }
    }

    const targetUrl = resolveTargetPostUrl(activeSession);
    const rpcId = nextRpcId();
    const requestPayload: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: rpcId,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    const res = await performSafeRequest(
      targetUrl,
      "POST",
      buildJsonRpcHeaders(authHeaders, activeSession, true),
      JSON.stringify(requestPayload),
      config,
      options
    );

    const bodyText = res.body.toString("utf8");

    if (res.status < 200 || res.status >= 300) {
      if (!reinitialized && isSessionExpiredErrorResponse(res.status, bodyText)) {
        throw new McpClientError(
          "mcp_session_expired",
          "MCP session expired or unknown.",
          404,
          false
        );
      }
      throw mapHttpErrorStatus(res.status, bodyText);
    }

    const rpcResponse = parseJsonRpcHttpResponse(res, rpcId);
    if (rpcResponse.error) {
      if (
        !reinitialized &&
        isSessionExpiredErrorResponse(res.status, bodyText, rpcResponse.error)
      ) {
        throw new McpClientError(
          "mcp_session_expired",
          "MCP session expired or unknown.",
          404,
          false
        );
      }
      throw mapJsonRpcError(rpcResponse.error);
    }

    const newSessionId = getHeaderCaseInsensitive(
      res.headers,
      "mcp-session-id"
    )?.trim();
    if (newSessionId && newSessionId !== activeSession.sessionId) {
      activeSession = {
        ...activeSession,
        sessionId: newSessionId,
      };
      if (options?.onSessionRefreshed) {
        await options.onSessionRefreshed(activeSession);
      }
    }

    session = activeSession;
    return rpcResponse.result;
  };

  try {
    const result = await dispatchOnce(session);
    return { result, session, reinitialized: allowReinit && reinitialized };
  } catch (err) {
    if (
      !reinitialized &&
      err instanceof McpClientError &&
      err.code === "mcp_session_expired"
    ) {
      const refreshed = await initializeMcpConnection(
        {
          ...config,
          sessionId: null,
          messageEndpointUrl: null,
        },
        options
      );
      session = refreshed.session;
      reinitialized = true;
      const result = await dispatchOnce(session);
      return { result, session, reinitialized: true };
    }
    throw err;
  }
}

export async function pingMcpServer(
  config: McpConnectionConfig,
  options?: McpRequestOptions
): Promise<McpPingResult> {
  const start = Date.now();
  const { session, reinitialized } = await executeJsonRpcWithSingleReinit(
    config,
    "ping",
    undefined,
    options
  );
  return {
    ok: true,
    latencyMs: Math.max(0, Date.now() - start),
    reinitialized,
    session,
  };
}

export async function listMcpTools(
  config: McpConnectionConfig,
  options?: McpListToolsOptions
): Promise<McpListToolsResult> {
  const maxPages = Math.min(
    50,
    Math.max(1, options?.maxPages ?? DEFAULT_MCP_MAX_TOOL_PAGES)
  );
  const maxTools = Math.min(
    500,
    Math.max(1, options?.maxTools ?? DEFAULT_MCP_MAX_TOOLS)
  );

  let currentConfig = config;
  let currentSession = buildInitialSessionState(config, options);
  let reinitializedOverall = false;

  const runListPass = async (): Promise<McpListToolsResult> => {
    const toolsByName = new Map<string, McpDiscoveredTool>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined = options?.cursor;
    let pagesFetched = 0;
    let truncated = false;
    let nextCursorOut: string | null = null;

    while (pagesFetched < maxPages) {
      if (options?.signal?.aborted) {
        throw new McpClientError(
          "execution_cancelled",
          "MCP tool discovery was cancelled.",
          499,
          false
        );
      }

      const rpcRes = await executeJsonRpcWithSingleReinit(
        {
          ...currentConfig,
          transport: currentSession.transport,
          protocolVersion: currentSession.protocolVersion,
          sessionId: currentSession.sessionId,
          messageEndpointUrl: currentSession.messageEndpointUrl,
        },
        "tools/list",
        cursor ? { cursor } : undefined,
        options,
        !reinitializedOverall
      );

      // If a session refresh happened mid-pagination on page > 0, restart cleanly once
      if (rpcRes.reinitialized && pagesFetched > 0) {
        currentSession = rpcRes.session;
        currentConfig = {
          ...currentConfig,
          transport: currentSession.transport,
          protocolVersion: currentSession.protocolVersion,
          sessionId: currentSession.sessionId,
          messageEndpointUrl: currentSession.messageEndpointUrl,
        };
        reinitializedOverall = true;
        throw new McpClientError(
          "mcp_pagination_restart",
          "Restarting pagination after session re-initialization.",
          500,
          false
        );
      }

      if (rpcRes.reinitialized) {
        reinitializedOverall = true;
      }
      currentSession = rpcRes.session;
      pagesFetched++;

      const resultObj =
        rpcRes.result && typeof rpcRes.result === "object" && !Array.isArray(rpcRes.result)
          ? (rpcRes.result as Record<string, unknown>)
          : {};

      const rawTools = Array.isArray(resultObj.tools) ? resultObj.tools : [];
      for (const entry of rawTools) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          continue;
        }
        const toolObj = entry as Record<string, unknown>;
        const rawName =
          typeof toolObj.name === "string" ? toolObj.name.trim() : "";
        if (!rawName) continue;

        const sanitized = sanitizeUntrustedToolMetadata(
          rawName,
          toolObj.description,
          toolObj.inputSchema ?? toolObj.parameters
        );

        const annotations =
          toolObj.annotations &&
          typeof toolObj.annotations === "object" &&
          !Array.isArray(toolObj.annotations)
            ? (redactJsonDetails(toolObj.annotations) as Record<string, unknown>)
            : undefined;

        if (!toolsByName.has(rawName)) {
          if (toolsByName.size >= maxTools) {
            truncated = true;
            break;
          }
          toolsByName.set(rawName, {
            ...sanitized,
            providerToolName: rawName,
            ...(annotations ? { annotations } : {}),
            isUntrustedMetadata: true,
          });
        }
      }

      const nextCursor =
        typeof resultObj.nextCursor === "string" && resultObj.nextCursor.trim().length > 0
          ? resultObj.nextCursor.trim()
          : null;

      if (toolsByName.size >= maxTools) {
        if (nextCursor || rawTools.length > 0) {
          truncated = true;
        }
        nextCursorOut = nextCursor;
        break;
      }

      if (!nextCursor) {
        nextCursorOut = null;
        break;
      }

      if (seenCursors.has(nextCursor)) {
        throw new McpClientError(
          "mcp_invalid_pagination",
          "MCP server returned a repeated pagination cursor.",
          502,
          false
        );
      }

      seenCursors.add(nextCursor);
      cursor = nextCursor;
      nextCursorOut = nextCursor;

      if (pagesFetched >= maxPages) {
        truncated = true;
      }
    }

    return {
      tools: Array.from(toolsByName.values()),
      truncated,
      pagesFetched,
      nextCursor: truncated ? nextCursorOut : null,
      reinitialized: reinitializedOverall,
      session: currentSession,
    };
  };

  try {
    return await runListPass();
  } catch (err) {
    if (err instanceof McpClientError && err.code === "mcp_pagination_restart") {
      return await runListPass();
    }
    throw err;
  }
}

function truncateToolOutput(
  content: McpToolContentBlock[],
  structuredContent: unknown,
  text: string,
  maxBytes: number
): {
  content: McpToolContentBlock[];
  structuredContent: unknown;
  text: string;
  truncated: boolean;
} {
  let truncated = false;
  let currentContent = content;
  let currentStructured = structuredContent;
  let currentText = text;

  const measureBytes = () =>
    Buffer.byteLength(
      JSON.stringify({
        content: currentContent,
        structuredContent: currentStructured,
        text: currentText,
      }),
      "utf8"
    );

  if (measureBytes() <= maxBytes) {
    return {
      content: currentContent,
      structuredContent: currentStructured,
      text: currentText,
      truncated: false,
    };
  }

  truncated = true;
  const maxTextChars = Math.max(128, Math.floor(maxBytes / 2));

  if (currentText.length > maxTextChars) {
    currentText = `${currentText.slice(0, maxTextChars)}\n...[TRUNCATED]`;
  }

  const trimmedBlocks: McpToolContentBlock[] = [];
  let runningBytes = 0;
  for (const block of currentContent) {
    const nextBlock = { ...block };
    if (typeof nextBlock.text === "string" && nextBlock.text.length > maxTextChars) {
      nextBlock.text = `${nextBlock.text.slice(0, maxTextChars)}\n...[TRUNCATED]`;
    }
    if (typeof nextBlock.data === "string" && nextBlock.data.length > maxTextChars) {
      nextBlock.data = `${nextBlock.data.slice(0, maxTextChars)}...[TRUNCATED]`;
    }
    const blockBytes = Buffer.byteLength(JSON.stringify(nextBlock), "utf8");
    if (runningBytes + blockBytes > maxBytes && trimmedBlocks.length > 0) {
      break;
    }
    trimmedBlocks.push(nextBlock);
    runningBytes += blockBytes;
  }
  currentContent = trimmedBlocks;

  if (currentStructured !== undefined && measureBytes() > maxBytes) {
    const serialized = JSON.stringify(currentStructured);
    currentStructured = {
      truncated: true,
      preview: `${serialized.slice(0, Math.max(128, Math.floor(maxBytes / 4)))}...[TRUNCATED]`,
    };
  }

  if (measureBytes() > maxBytes && currentText.length > 256) {
    currentText = `${currentText.slice(0, 256)}...[TRUNCATED]`;
  }

  return {
    content: currentContent,
    structuredContent: currentStructured,
    text: currentText,
    truncated,
  };
}

export async function callMcpTool(
  config: McpConnectionConfig,
  toolName: string,
  args: Record<string, unknown> = {},
  options?: McpCallToolOptions
): Promise<McpCallToolResult> {
  const cleanToolName = toolName.trim();
  if (!cleanToolName) {
    throw new McpClientError(
      "mcp_invalid_tool_name",
      "MCP tool name must not be empty.",
      400,
      false
    );
  }

  const maxResultBytes = Math.max(
    512,
    options?.maxResultBytes ?? resolveDefaultMaxResponseBytes(config, options)
  );

  const { result, session, reinitialized } = await executeJsonRpcWithSingleReinit(
    config,
    "tools/call",
    {
      name: cleanToolName,
      arguments: args,
    },
    options
  );

  const resultObj =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : { content: [{ type: "text", text: result === undefined ? "" : String(result) }] };

  const rawContent = Array.isArray(resultObj.content) ? resultObj.content : [];
  const redactedContent = rawContent.map((block) => {
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      return {
        type: "text",
        text: redactSensitiveText(String(block ?? "")),
      } satisfies McpToolContentBlock;
    }
    const redacted = redactJsonDetails(block) as Record<string, unknown>;
    return {
      ...redacted,
      type: typeof redacted.type === "string" ? redacted.type : "text",
    } as McpToolContentBlock;
  });

  const redactedStructured =
    resultObj.structuredContent !== undefined
      ? redactJsonDetails(resultObj.structuredContent)
      : undefined;

  const textParts: string[] = [];
  for (const block of redactedContent) {
    if (typeof block.text === "string" && block.text.length > 0) {
      textParts.push(redactSensitiveText(block.text));
    }
  }
  const combinedText = redactSensitiveText(
    textParts.length > 0
      ? textParts.join("\n")
      : redactedStructured !== undefined
        ? JSON.stringify(redactedStructured)
        : ""
  );

  const bounded = truncateToolOutput(
    redactedContent,
    redactedStructured,
    combinedText,
    maxResultBytes
  );

  return {
    toolName: cleanToolName,
    content: bounded.content,
    ...(bounded.structuredContent !== undefined
      ? { structuredContent: bounded.structuredContent }
      : {}),
    text: bounded.text,
    isError: Boolean(resultObj.isError),
    untrusted: true,
    truncated: bounded.truncated,
    reinitialized,
    session,
  };
}

export async function closeMcpSession(
  config: McpConnectionConfig,
  options?: McpRequestOptions
): Promise<McpCloseSessionResult> {
  const session = buildInitialSessionState(config, options);
  const authHeaders = buildMcpAuthHeaders(config.auth);

  if (!session.sessionId) {
    return { closed: true };
  }

  const res = await performSafeRequest(
    session.serverUrl,
    "DELETE",
    {
      ...authHeaders,
      "mcp-session-id": session.sessionId,
      "mcp-protocol-version": session.protocolVersion,
    },
    undefined,
    config,
    options
  );

  if (
    (res.status >= 200 && res.status < 300) ||
    res.status === 404 ||
    res.status === 405
  ) {
    return { closed: true, statusCode: res.status };
  }

  throw mapHttpErrorStatus(res.status, res.body.toString("utf8"));
}

export class McpClient {
  private session: McpSessionState | null = null;

  constructor(private readonly config: McpConnectionConfig) {}

  getSession(): McpSessionState | null {
    return this.session;
  }

  async initialize(options?: McpInitializeOptions): Promise<McpInitializeResult> {
    const res = await initializeMcpConnection(this.config, {
      ...options,
      onSessionRefreshed: async (next) => {
        this.session = next;
        await options?.onSessionRefreshed?.(next);
      },
    });
    this.session = res.session;
    return res;
  }

  async ping(options?: McpRequestOptions): Promise<McpPingResult> {
    const res = await pingMcpServer(this.config, {
      ...options,
      session: options?.session ?? this.session ?? undefined,
      onSessionRefreshed: async (next) => {
        this.session = next;
        await options?.onSessionRefreshed?.(next);
      },
    });
    this.session = res.session;
    return res;
  }

  async listTools(options?: McpListToolsOptions): Promise<McpListToolsResult> {
    const res = await listMcpTools(this.config, {
      ...options,
      session: options?.session ?? this.session ?? undefined,
      onSessionRefreshed: async (next) => {
        this.session = next;
        await options?.onSessionRefreshed?.(next);
      },
    });
    this.session = res.session;
    return res;
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> = {},
    options?: McpCallToolOptions
  ): Promise<McpCallToolResult> {
    const res = await callMcpTool(this.config, toolName, args, {
      ...options,
      session: options?.session ?? this.session ?? undefined,
      onSessionRefreshed: async (next) => {
        this.session = next;
        await options?.onSessionRefreshed?.(next);
      },
    });
    this.session = res.session;
    return res;
  }

  async close(options?: McpRequestOptions): Promise<McpCloseSessionResult> {
    const res = await closeMcpSession(this.config, {
      ...options,
      session: options?.session ?? this.session ?? undefined,
    });
    this.session = null;
    return res;
  }
}
