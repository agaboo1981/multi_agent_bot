import { AppError } from "../../../shared/errors.js";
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

const CALENDAR_API_BASE = "https://www.googleapis.com/calendar/v3";
const CALENDAR_ID_RE = /^[A-Za-z0-9._@+-]{1,256}$/;

const GOOGLE_CALENDAR_DEFAULT_SCOPES = [
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/userinfo.email",
] as const;

const googleCalendarOAuthConfig = createGoogleOAuthConfig({
  providerLabel: "Google Calendar",
  defaultScopes: GOOGLE_CALENDAR_DEFAULT_SCOPES,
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
      id?: string;
      summary?: string;
      timeZone?: string;
    }>({
      method: "GET",
      url:
        options?.overrides?.userInfoEndpoint ??
        `${CALENDAR_API_BASE}/calendars/primary`,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
      networkPolicy: options?.networkPolicy ?? options?.overrides?.networkPolicy,
      signal: options?.signal,
      providerLabel: "Google Calendar",
    });

    const id = data.id ?? "primary";
    return {
      externalAccountId: id,
      externalAccountLabel: data.summary || id,
      ...(id.includes("@") ? { email: id } : {}),
      ...(data.summary ? { name: data.summary } : {}),
      metadata: {
        timeZone: data.timeZone ?? null,
      },
    };
  },
});

const GOOGLE_CALENDAR_TOOLS: readonly NativeToolDefinition[] = Object.freeze([
  {
    providerToolName: "list_events",
    name: "List Calendar Events",
    description: "List upcoming or filtered events from Google Calendar.",
    inputSchema: {
      type: "object",
      properties: {
        calendarId: { type: "string", minLength: 1, maxLength: 256 },
        timeMin: { type: "string", minLength: 1, maxLength: 64 },
        timeMax: { type: "string", minLength: 1, maxLength: 64 },
        query: { type: "string", maxLength: 256 },
        maxResults: { type: "integer", minimum: 1, maximum: 100 },
        pageToken: { type: "string", maxLength: 512 },
        singleEvents: { type: "boolean" },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: ["https://www.googleapis.com/auth/calendar.readonly"],
    rateLimitPerMinute: 60,
  },
  {
    providerToolName: "check_availability",
    name: "Check Calendar Availability",
    description:
      "Query free/busy availability across one or more Google Calendars.",
    inputSchema: {
      type: "object",
      required: ["timeMin", "timeMax"],
      properties: {
        timeMin: { type: "string", minLength: 1, maxLength: 64 },
        timeMax: { type: "string", minLength: 1, maxLength: 64 },
        calendarIds: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: 256 },
          minItems: 1,
          maxItems: 20,
        },
        timeZone: { type: "string", minLength: 1, maxLength: 64 },
      },
      additionalProperties: false,
    },
    riskLevel: "read_only",
    isIdempotent: true,
    requiresApproval: false,
    requiredScopes: ["https://www.googleapis.com/auth/calendar.readonly"],
    rateLimitPerMinute: 60,
  },
  {
    providerToolName: "create_event",
    name: "Create Calendar Event",
    description: "Create a new event on a Google Calendar.",
    inputSchema: {
      type: "object",
      required: ["summary", "startTime", "endTime"],
      properties: {
        calendarId: { type: "string", minLength: 1, maxLength: 256 },
        summary: { type: "string", minLength: 1, maxLength: 500 },
        description: { type: "string", maxLength: 8192 },
        location: { type: "string", maxLength: 500 },
        startTime: { type: "string", minLength: 1, maxLength: 64 },
        endTime: { type: "string", minLength: 1, maxLength: 64 },
        timeZone: { type: "string", minLength: 1, maxLength: 64 },
        attendees: {
          type: "array",
          items: { type: "string", minLength: 3, maxLength: 320 },
          maxItems: 50,
        },
      },
      additionalProperties: false,
    },
    riskLevel: "consequential_write",
    isIdempotent: false,
    requiresApproval: true,
    requiredScopes: ["https://www.googleapis.com/auth/calendar.events"],
    rateLimitPerMinute: 20,
  },
]);

function assertValidIsoDate(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string" || Number.isNaN(Date.parse(raw))) {
    throw new AppError(
      400,
      "invalid_tool_arguments",
      `Field '${fieldName}' must be a valid ISO-8601 date/time string.`
    );
  }
  return raw;
}

export const googleCalendarProvider: NativeConnectorProvider = {
  key: "google_calendar",
  name: "Google Calendar",
  description:
    "View events, check free/busy availability, and create events via Google Calendar API v3.",
  authTypes: ["oauth2"],
  defaultScopes: GOOGLE_CALENDAR_DEFAULT_SCOPES,
  oauthConfig: googleCalendarOAuthConfig,
  tools: GOOGLE_CALENDAR_TOOLS,

  async healthCheck(ctx: NativeExecutionContext) {
    return runNativeProfileHealthCheck(googleCalendarOAuthConfig, ctx);
  },

  async executeTool(
    ctx: NativeExecutionContext,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<NativeToolExecutionResult> {
    const token = requireAccessToken(ctx.credentials);
    const { validatedArgs } = validateToolArgs(
      GOOGLE_CALENDAR_TOOLS,
      toolName,
      args
    );

    if (toolName === "list_events") {
      const calendarId = assertSafeIdentifier(
        validatedArgs.calendarId ?? "primary",
        "calendarId",
        CALENDAR_ID_RE
      );
      const maxResults =
        typeof validatedArgs.maxResults === "number"
          ? validatedArgs.maxResults
          : 25;
      const singleEvents =
        typeof validatedArgs.singleEvents === "boolean"
          ? validatedArgs.singleEvents
          : true;

      const params = new URLSearchParams({
        maxResults: String(maxResults),
        singleEvents: String(singleEvents),
      });
      if (singleEvents) {
        params.set("orderBy", "startTime");
      }
      if (validatedArgs.timeMin !== undefined) {
        params.set(
          "timeMin",
          assertValidIsoDate(validatedArgs.timeMin, "timeMin")
        );
      }
      if (validatedArgs.timeMax !== undefined) {
        params.set(
          "timeMax",
          assertValidIsoDate(validatedArgs.timeMax, "timeMax")
        );
      }
      if (typeof validatedArgs.query === "string" && validatedArgs.query.trim()) {
        params.set("q", validatedArgs.query.trim());
      }
      if (
        typeof validatedArgs.pageToken === "string" &&
        validatedArgs.pageToken.trim()
      ) {
        params.set("pageToken", validatedArgs.pageToken.trim());
      }

      const { data } = await nativeHttpJsonRequest<{
        items?: Array<Record<string, unknown>>;
        nextPageToken?: string;
        timeZone?: string;
      }>({
        method: "GET",
        url: `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "Google Calendar",
      });

      const events = (Array.isArray(data.items) ? data.items : []).map((ev) => ({
        id: ev.id ?? null,
        summary: ev.summary ?? null,
        status: ev.status ?? null,
        htmlLink: ev.htmlLink ?? null,
        start: ev.start ?? null,
        end: ev.end ?? null,
        location: ev.location ?? null,
      }));

      return {
        data: {
          calendarId,
          timeZone: data.timeZone ?? null,
          events,
          nextPageToken: data.nextPageToken ?? null,
        },
        untrusted: true,
      };
    }

    if (toolName === "check_availability") {
      const timeMin = assertValidIsoDate(validatedArgs.timeMin, "timeMin");
      const timeMax = assertValidIsoDate(validatedArgs.timeMax, "timeMax");
      if (Date.parse(timeMin) >= Date.parse(timeMax)) {
        throw new AppError(
          400,
          "invalid_tool_arguments",
          "timeMin must be earlier than timeMax."
        );
      }

      const rawCalendarIds = Array.isArray(validatedArgs.calendarIds)
        ? validatedArgs.calendarIds
        : ["primary"];
      const calendarIds = rawCalendarIds.map((id) =>
        assertSafeIdentifier(id, "calendarIds", CALENDAR_ID_RE)
      );

      const { data } = await nativeHttpJsonRequest<{
        timeMin?: string;
        timeMax?: string;
        calendars?: Record<string, { busy?: unknown[]; errors?: unknown[] }>;
      }>({
        method: "POST",
        url: `${CALENDAR_API_BASE}/freeBusy`,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          timeMin,
          timeMax,
          ...(typeof validatedArgs.timeZone === "string"
            ? { timeZone: validatedArgs.timeZone }
            : {}),
          items: calendarIds.map((id) => ({ id })),
        }),
        networkPolicy: ctx.networkPolicy,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        providerLabel: "Google Calendar",
      });

      return {
        data: {
          timeMin: data.timeMin ?? timeMin,
          timeMax: data.timeMax ?? timeMax,
          calendars: data.calendars ?? {},
        },
        untrusted: true,
      };
    }

    // create_event
    const calendarId = assertSafeIdentifier(
      validatedArgs.calendarId ?? "primary",
      "calendarId",
      CALENDAR_ID_RE
    );
    const startTime = assertValidIsoDate(validatedArgs.startTime, "startTime");
    const endTime = assertValidIsoDate(validatedArgs.endTime, "endTime");
    if (Date.parse(startTime) >= Date.parse(endTime)) {
      throw new AppError(
        400,
        "invalid_tool_arguments",
        "startTime must be earlier than endTime."
      );
    }

    const summary = String(validatedArgs.summary).trim();
    if (!summary) {
      throw new AppError(
        400,
        "invalid_tool_arguments",
        "Event summary must not be empty."
      );
    }

    const timeZone =
      typeof validatedArgs.timeZone === "string"
        ? validatedArgs.timeZone
        : undefined;

    const payload: Record<string, unknown> = {
      summary,
      start: {
        dateTime: startTime,
        ...(timeZone ? { timeZone } : {}),
      },
      end: {
        dateTime: endTime,
        ...(timeZone ? { timeZone } : {}),
      },
    };
    if (typeof validatedArgs.description === "string") {
      payload.description = validatedArgs.description;
    }
    if (typeof validatedArgs.location === "string") {
      payload.location = validatedArgs.location;
    }
    if (Array.isArray(validatedArgs.attendees)) {
      payload.attendees = validatedArgs.attendees.map((email) => ({
        email: String(email).trim(),
      }));
    }

    const { data } = await nativeHttpJsonRequest<Record<string, unknown>>({
      method: "POST",
      url: `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events`,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(payload),
      networkPolicy: ctx.networkPolicy,
      signal: ctx.signal,
      timeoutMs: ctx.timeoutMs,
      maxResponseBytes: ctx.maxResponseBytes,
      providerLabel: "Google Calendar",
    });

    return {
      data: {
        id: data.id ?? null,
        summary: data.summary ?? summary,
        status: data.status ?? null,
        htmlLink: data.htmlLink ?? null,
        start: data.start ?? null,
        end: data.end ?? null,
      },
    };
  },
};
