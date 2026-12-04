import { AppError } from "../../../shared/errors.js";
import {
  assertNoHeaderCrlf,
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

const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const GMAIL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const GMAIL_DEFAULT_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/userinfo.email",
] as const;

const gmailOAuthConfig = createGoogleOAuthConfig({
  providerLabel: "Gmail",
  defaultScopes: GMAIL_DEFAULT_SCOPES,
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
      emailAddress?: string;
      messagesTotal?: number;
      threadsTotal?: number;
      historyId?: string;
    }>({
      method: "GET",
      url: options?.overrides?.userInfoEndpoint ?? `${GMAIL_API_BASE}/profile`,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
      networkPolicy: options?.networkPolicy ?? options?.overrides?.networkPolicy,
      signal: options?.signal,
      providerLabel: "Gmail",
    });

    const email = data.emailAddress ?? "me";
    return {
      externalAccountId: email,
      externalAccountLabel: email,
      email,
      metadata: {
        messagesTotal: data.messagesTotal ?? null,
        threadsTotal: data.threadsTotal ?? null,
      },
    };
  },
});

const RECIPIENT_SCHEMA = {
  anyOf: [
    { type: "string", minLength: 3, maxLength: 1000 },
    {
      type: "array",
      minItems: 1,
      maxItems: 50,
      items: { type: "string", minLength: 3, maxLength: 320 },
    },
  ],
};

const GMAIL_TOOLS: readonly NativeToolDefinition[] = Object.freeze([
  {
    providerToolName: "search_emails",
    name: "Search Emails",
    description: "Search messages in the connected Gmail mailbox.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 500 },
        maxResults: { type: "integer", minimum: 1, maximum: 50 },
        pageToken: { type: "string", maxLength: 512 },
        labelIds: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: 100 },
          maxItems: 20,
        },
        includeSpamTrash: { type: "boolean" },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    rateLimitPerMinute: 60,
  },
  {
    providerToolName: "get_email",
    name: "Get Email",
    description: "Retrieve a specific Gmail message by message ID.",
    inputSchema: {
      type: "object",
      required: ["messageId"],
      properties: {
        messageId: { type: "string", minLength: 1, maxLength: 128 },
        format: {
          type: "string",
          enum: ["minimal", "full", "metadata"],
        },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    rateLimitPerMinute: 60,
  },
  {
    providerToolName: "create_draft",
    name: "Create Email Draft",
    description: "Create a draft email in the connected Gmail mailbox.",
    inputSchema: {
      type: "object",
      required: ["to", "subject", "body"],
      properties: {
        to: RECIPIENT_SCHEMA,
        cc: RECIPIENT_SCHEMA,
        bcc: RECIPIENT_SCHEMA,
        replyTo: { type: "string", minLength: 3, maxLength: 320 },
        subject: { type: "string", minLength: 1, maxLength: 998 },
        body: { type: "string", maxLength: 100000 },
        threadId: { type: "string", minLength: 1, maxLength: 128 },
      },
      additionalProperties: false,
    },
    riskLevel: "low_risk_write",
    isIdempotent: false,
    requiresApproval: false,
    requiredScopes: ["https://www.googleapis.com/auth/gmail.compose"],
    rateLimitPerMinute: 20,
  },
  {
    providerToolName: "send_email",
    name: "Send Email",
    description: "Send an email from the connected Gmail account.",
    inputSchema: {
      type: "object",
      required: ["to", "subject", "body"],
      properties: {
        to: RECIPIENT_SCHEMA,
        cc: RECIPIENT_SCHEMA,
        bcc: RECIPIENT_SCHEMA,
        replyTo: { type: "string", minLength: 3, maxLength: 320 },
        subject: { type: "string", minLength: 1, maxLength: 998 },
        body: { type: "string", maxLength: 100000 },
        threadId: { type: "string", minLength: 1, maxLength: 128 },
      },
      additionalProperties: false,
    },
    riskLevel: "consequential_write",
    isIdempotent: false,
    requiresApproval: true,
    requiredScopes: ["https://www.googleapis.com/auth/gmail.send"],
    rateLimitPerMinute: 10,
  },
]);

function normalizeAndValidateAddressList(
  raw: unknown,
  fieldName: string
): string {
  const entries = Array.isArray(raw)
    ? raw.map((v) => String(v))
    : typeof raw === "string"
      ? raw.split(",")
      : [];

  const cleaned: string[] = [];
  for (const item of entries) {
    assertNoHeaderCrlf(item, fieldName);
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!trimmed.includes("@")) {
      throw new AppError(
        400,
        "invalid_tool_arguments",
        `Field '${fieldName}' contains an invalid email address.`
      );
    }
    cleaned.push(trimmed);
  }

  if (cleaned.length === 0) {
    throw new AppError(
      400,
      "invalid_tool_arguments",
      `Field '${fieldName}' must include at least one valid email address.`
    );
  }

  const joined = cleaned.join(", ");
  assertNoHeaderCrlf(joined, fieldName);
  return joined;
}

function buildRfc2822EncodedMessage(args: Record<string, unknown>): {
  raw: string;
  threadId?: string;
} {
  const toHeader = normalizeAndValidateAddressList(args.to, "to");
  const subjectRaw = String(args.subject ?? "");
  assertNoHeaderCrlf(subjectRaw, "subject");
  const subject = subjectRaw.trim();
  if (!subject) {
    throw new AppError(
      400,
      "invalid_tool_arguments",
      "Email subject must not be empty."
    );
  }

  const headers: string[] = [`To: ${toHeader}`];

  if (args.cc !== undefined) {
    headers.push(`Cc: ${normalizeAndValidateAddressList(args.cc, "cc")}`);
  }
  if (args.bcc !== undefined) {
    headers.push(`Bcc: ${normalizeAndValidateAddressList(args.bcc, "bcc")}`);
  }
  if (args.replyTo !== undefined) {
    headers.push(
      `Reply-To: ${normalizeAndValidateAddressList(args.replyTo, "replyTo")}`
    );
  }

  let threadId: string | undefined;
  if (args.threadId !== undefined) {
    threadId = assertSafeIdentifier(args.threadId, "threadId", GMAIL_ID_RE);
  }

  headers.push(`Subject: ${subject}`);
  headers.push("MIME-Version: 1.0");
  headers.push('Content-Type: text/plain; charset="UTF-8"');

  const bodyText = typeof args.body === "string" ? args.body : "";
  const mimeMessage = `${headers.join("\r\n")}\r\n\r\n${bodyText}`;
  const raw = Buffer.from(mimeMessage, "utf8").toString("base64url");

  return { raw, ...(threadId ? { threadId } : {}) };
}

function extractTextFromGmailPayload(
  payload: Record<string, unknown> | undefined
): string {
  if (!payload) return "";

  const body =
    payload.body && typeof payload.body === "object"
      ? (payload.body as Record<string, unknown>)
      : null;
  if (
    payload.mimeType === "text/plain" &&
    body &&
    typeof body.data === "string" &&
    body.data.length > 0
  ) {
    return Buffer.from(body.data, "base64url").toString("utf8");
  }

  const parts = Array.isArray(payload.parts) ? payload.parts : [];
  for (const part of parts) {
    if (part && typeof part === "object" && !Array.isArray(part)) {
      const extracted = extractTextFromGmailPayload(
        part as Record<string, unknown>
      );
      if (extracted) return extracted;
    }
  }

  if (body && typeof body.data === "string" && body.data.length > 0) {
    return Buffer.from(body.data, "base64url").toString("utf8");
  }

  return "";
}

export const gmailProvider: NativeConnectorProvider = {
  key: "gmail",
  name: "Gmail",
  description:
    "Search, read, draft, and send emails via the official Gmail REST API with OAuth2 PKCE.",
  authTypes: ["oauth2"],
  defaultScopes: GMAIL_DEFAULT_SCOPES,
  oauthConfig: gmailOAuthConfig,
  tools: GMAIL_TOOLS,

  async healthCheck(ctx: NativeExecutionContext) {
    return runNativeProfileHealthCheck(gmailOAuthConfig, ctx);
  },

  async executeTool(
    ctx: NativeExecutionContext,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<NativeToolExecutionResult> {
    const token = requireAccessToken(ctx.credentials);
    const { validatedArgs } = validateToolArgs(GMAIL_TOOLS, toolName, args);

    if (toolName === "search_emails") {
      const maxResults =
        typeof validatedArgs.maxResults === "number"
          ? validatedArgs.maxResults
          : 10;
      const params = new URLSearchParams({
        maxResults: String(maxResults),
      });
      if (typeof validatedArgs.query === "string" && validatedArgs.query.trim()) {
        params.set("q", validatedArgs.query.trim());
      }
      if (
        typeof validatedArgs.pageToken === "string" &&
        validatedArgs.pageToken.trim()
      ) {
        params.set("pageToken", validatedArgs.pageToken.trim());
      }
      if (typeof validatedArgs.includeSpamTrash === "boolean") {
        params.set("includeSpamTrash", String(validatedArgs.includeSpamTrash));
      }
      if (Array.isArray(validatedArgs.labelIds)) {
        for (const labelId of validatedArgs.labelIds) {
          params.append("labelIds", String(labelId));
        }
      }

      const { data } = await nativeHttpJsonRequest<{
        messages?: Array<{ id?: string; threadId?: string }>;
        nextPageToken?: string;
        resultSizeEstimate?: number;
      }>({
        method: "GET",
        url: `${GMAIL_API_BASE}/messages?${params.toString()}`,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "Gmail",
      });

      return {
        data: {
          messages: Array.isArray(data.messages) ? data.messages : [],
          nextPageToken: data.nextPageToken ?? null,
          resultSizeEstimate: data.resultSizeEstimate ?? 0,
        },
        untrusted: true,
      };
    }

    if (toolName === "get_email") {
      const messageId = assertSafeIdentifier(
        validatedArgs.messageId,
        "messageId",
        GMAIL_ID_RE
      );
      const format =
        typeof validatedArgs.format === "string" ? validatedArgs.format : "full";
      const params = new URLSearchParams({ format });

      const { data } = await nativeHttpJsonRequest<{
        id?: string;
        threadId?: string;
        labelIds?: string[];
        snippet?: string;
        internalDate?: string;
        payload?: Record<string, unknown>;
      }>({
        method: "GET",
        url: `${GMAIL_API_BASE}/messages/${encodeURIComponent(messageId)}?${params.toString()}`,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "Gmail",
      });

      const payloadHeaders = Array.isArray(data.payload?.headers)
        ? (data.payload!.headers as Array<{ name?: string; value?: string }>)
        : [];
      const headerMap: Record<string, string> = {};
      for (const h of payloadHeaders) {
        if (typeof h.name === "string" && typeof h.value === "string") {
          const lower = h.name.toLowerCase();
          if (["from", "to", "cc", "subject", "date", "reply-to"].includes(lower)) {
            headerMap[lower] = h.value;
          }
        }
      }

      const bodyText = extractTextFromGmailPayload(data.payload);

      return {
        data: {
          id: data.id ?? messageId,
          threadId: data.threadId ?? null,
          labelIds: data.labelIds ?? [],
          snippet: data.snippet ?? "",
          headers: headerMap,
          bodyText,
          internalDate: data.internalDate ?? null,
        },
        untrusted: true,
      };
    }

    if (toolName === "create_draft") {
      const mime = buildRfc2822EncodedMessage(validatedArgs);
      const { data } = await nativeHttpJsonRequest<{
        id?: string;
        message?: { id?: string; threadId?: string; labelIds?: string[] };
      }>({
        method: "POST",
        url: `${GMAIL_API_BASE}/drafts`,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          message: {
            raw: mime.raw,
            ...(mime.threadId ? { threadId: mime.threadId } : {}),
          },
        }),
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "Gmail",
      });

      return {
        data: {
          draftId: data.id ?? null,
          messageId: data.message?.id ?? null,
          threadId: data.message?.threadId ?? null,
          labelIds: data.message?.labelIds ?? [],
        },
      };
    }

    // send_email
    const mime = buildRfc2822EncodedMessage(validatedArgs);
    const { data } = await nativeHttpJsonRequest<{
      id?: string;
      threadId?: string;
      labelIds?: string[];
    }>({
      method: "POST",
      url: `${GMAIL_API_BASE}/messages/send`,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        raw: mime.raw,
        ...(mime.threadId ? { threadId: mime.threadId } : {}),
      }),
      networkPolicy: ctx.networkPolicy,
      signal: ctx.signal,
      timeoutMs: ctx.timeoutMs,
      maxResponseBytes: ctx.maxResponseBytes,
      providerLabel: "Gmail",
    });

    return {
      data: {
        messageId: data.id ?? null,
        threadId: data.threadId ?? null,
        labelIds: data.labelIds ?? [],
        sent: true,
      },
    };
  },
};
