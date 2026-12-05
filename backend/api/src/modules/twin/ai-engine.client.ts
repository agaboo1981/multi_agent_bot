import type { ApprovalActionType, ProfileDomain } from "@prisma/client";
import { signInternalRequest } from "../../shared/internal-signature.js";
import type { SpecialistResultPayload } from "../tasks/tasks.schemas.js";
import type { SpecialistTeamKey } from "../tasks/teams.catalog.js";

export interface ModelPolicyPayload {
  maxCostTier?: number;
  allowedProviders?: string[];
  maxTokenBudget?: number;
}

export interface AiEngineUsageModelCallPayload {
  provider?: string;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  reportedCostUsd?: number;
}

export interface AiEngineUsagePayload {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  provider?: string;
  model?: string;
  aiRequests?: number;
  specialistExecutions?: number;
  billableToolCalls?: number;
  durationMs?: number;
  reportedCostUsd?: number;
  modelCalls?: AiEngineUsageModelCallPayload[];
}

export type TwinRespondRequest = {
  userId: string;
  workspaceId: string;
  conversationId: string;
  projectId?: string | null;
  messageId: string;
  message: string;
  history: { role: "user" | "assistant"; content: string }[];
  modelPolicy?: ModelPolicyPayload;
};

export type TwinRespondResponse = {
  content: string;
  engineTaskId?: string;
  usage?: AiEngineUsagePayload;
};

export interface SpecialistTaskExecuteRequest {
  taskId: string;
  parentTaskId: string | null;
  userId: string;
  workspaceId: string;
  conversationId: string | null;
  projectId?: string | null;
  projectSlug: string | null;
  teamKey: SpecialistTeamKey;
  assignedAgentRole: string;
  objective: string;
  acceptanceCriteria: string[];
  context: {
    relevantProfileDomains: ProfileDomain[];
    memories: Array<{
      id: string;
      category: string;
      title: string | null;
      content: string;
      projectSlug: string | null;
      sensitivity: string;
      status: string;
    }>;
    recentMessages: Array<{
      role: "user" | "assistant";
      content: string;
      createdAt: string;
    }>;
    documentRefs: string[];
    notes: string | null;
    allowCollaboration: boolean;
    requestedRoles?: string[];
    teamV2Enabled?: boolean;
  };
  checkpoint?: {
    attempt: number;
    phase: string;
    stepIndex: number;
    state: Record<string, unknown>;
  } | null;
  approvedActions: ApprovalActionType[];
  attempt: number;
  delegationDepth: number;
  timeoutMs: number;
  modelPolicy?: ModelPolicyPayload;
}

export interface SpecialistToolEventPayload {
  toolName: string;
  agentRole?: string;
  status?: "ok" | "error" | "blocked";
  durationMs?: number;
  details?: Record<string, unknown>;
}

export interface SpecialistCollaborationEventPayload {
  fromAgent: string;
  toAgent: string;
  subtaskObjective?: string;
  status?: string;
  durationMs?: number;
  summary?: string;
  details?: Record<string, unknown>;
}

export interface SpecialistApprovalRequestPayload {
  actionType: ApprovalActionType;
  requestedByAgent?: string;
  title: string;
  description: string;
  actionPayload?: Record<string, unknown>;
}

export interface SpecialistTaskExecuteResponse {
  status: "completed" | "waiting_for_approval" | "failed" | "checkpoint_yield";
  teamKey: string;
  assignedAgentRole: string;
  consolidatedResponse?: string | null;
  result?: SpecialistResultPayload | null;
  approvalRequest?: SpecialistApprovalRequestPayload | null;
  toolEvents?: SpecialistToolEventPayload[];
  collaboration?: SpecialistCollaborationEventPayload[];
  usage?: AiEngineUsagePayload;
  verificationStatus?: string | null;
  specialistPlan?: Record<string, unknown> | null;
  error?: {
    code: string;
    message: string;
    retryable?: boolean;
  } | null;
}

export type AiEngineErrorCode =
  | "ai_engine_timeout"
  | "ai_engine_unavailable"
  | "ai_engine_error";

export class AiEngineError extends Error {
  constructor(
    public readonly code: AiEngineErrorCode,
    message: string,
    public readonly retryable: boolean
  ) {
    super(message);
    this.name = "AiEngineError";
  }
}

export interface AiEngineClient {
  respond(req: TwinRespondRequest): Promise<TwinRespondResponse>;
  executeSpecialistTask?(
    req: SpecialistTaskExecuteRequest
  ): Promise<SpecialistTaskExecuteResponse>;
}

export interface SpecialistAiEngineClient extends AiEngineClient {
  executeSpecialistTask(
    req: SpecialistTaskExecuteRequest
  ): Promise<SpecialistTaskExecuteResponse>;
}

const RESPOND_PATH = "/internal/v1/twin/respond";
const SPECIALIST_TASK_EXECUTE_PATH = "/internal/v1/twin/tasks/execute";

export function createAiEngineClient(env: {
  AI_ENGINE_URL: string;
  INTERNAL_SERVICE_SECRET: string;
  AI_ENGINE_TIMEOUT_MS: number;
}): SpecialistAiEngineClient {
  const baseUrl = env.AI_ENGINE_URL.replace(/\/+$/, "");

  return {
    async respond(req: TwinRespondRequest): Promise<TwinRespondResponse> {
      const headers = {
        "content-type": "application/json",
        ...signInternalRequest(env.INTERNAL_SERVICE_SECRET, "POST", RESPOND_PATH),
      };

      let res: Response;
      try {
        res = await fetch(`${baseUrl}${RESPOND_PATH}`, {
          method: "POST",
          headers,
          body: JSON.stringify(req),
          signal: AbortSignal.timeout(env.AI_ENGINE_TIMEOUT_MS),
        });
      } catch (err) {
        if (
          err instanceof Error &&
          (err.name === "TimeoutError" || err.name === "AbortError")
        ) {
          throw new AiEngineError(
            "ai_engine_timeout",
            "AI engine request timed out.",
            false
          );
        }
        throw new AiEngineError(
          "ai_engine_unavailable",
          "AI engine could not be reached.",
          true
        );
      }

      if (!res.ok) {
        const retryable = res.status >= 500;
        const code: AiEngineErrorCode =
          res.status === 502 || res.status === 503 || res.status === 504
            ? "ai_engine_unavailable"
            : "ai_engine_error";
        throw new AiEngineError(
          code,
          `AI engine returned HTTP ${res.status}.`,
          retryable
        );
      }

      const body = (await res.json()) as Partial<TwinRespondResponse>;
      if (typeof body.content !== "string") {
        throw new AiEngineError(
          "ai_engine_error",
          "AI engine returned an invalid response payload.",
          false
        );
      }

      return {
        content: body.content,
        engineTaskId: typeof body.engineTaskId === "string" ? body.engineTaskId : undefined,
        ...(body.usage && typeof body.usage === "object"
          ? { usage: body.usage as AiEngineUsagePayload }
          : {}),
      };
    },

    async executeSpecialistTask(
      req: SpecialistTaskExecuteRequest
    ): Promise<SpecialistTaskExecuteResponse> {
      const headers = {
        "content-type": "application/json",
        ...signInternalRequest(
          env.INTERNAL_SERVICE_SECRET,
          "POST",
          SPECIALIST_TASK_EXECUTE_PATH
        ),
      };

      const timeoutMs = Math.max(
        1000,
        Math.min(req.timeoutMs || env.AI_ENGINE_TIMEOUT_MS, 180000)
      );

      let res: Response;
      try {
        res = await fetch(`${baseUrl}${SPECIALIST_TASK_EXECUTE_PATH}`, {
          method: "POST",
          headers,
          body: JSON.stringify(req),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (
          err instanceof Error &&
          (err.name === "TimeoutError" || err.name === "AbortError")
        ) {
          throw new AiEngineError(
            "ai_engine_timeout",
            "AI engine specialist task timed out.",
            false
          );
        }
        throw new AiEngineError(
          "ai_engine_unavailable",
          "AI engine could not be reached.",
          true
        );
      }

      if (!res.ok) {
        const retryable = res.status >= 500;
        const code: AiEngineErrorCode =
          res.status === 502 || res.status === 503 || res.status === 504
            ? "ai_engine_unavailable"
            : "ai_engine_error";
        throw new AiEngineError(
          code,
          `AI engine returned HTTP ${res.status}.`,
          retryable
        );
      }

      const body = (await res.json()) as Record<string, unknown>;
      if (
        body.status !== "completed" &&
        body.status !== "waiting_for_approval" &&
        body.status !== "failed"
      ) {
        throw new AiEngineError(
          "ai_engine_error",
          "AI engine returned an invalid specialist task status.",
          false
        );
      }

      const rawCollabList = Array.isArray(body.collaboration)
        ? body.collaboration
        : body.collaboration &&
            typeof body.collaboration === "object" &&
            Array.isArray((body.collaboration as { delegations?: unknown }).delegations)
          ? (body.collaboration as { delegations: unknown[] }).delegations
          : undefined;

      const normalizedCollaboration: SpecialistCollaborationEventPayload[] | undefined =
        rawCollabList?.map((entry) => {
          const item = (entry && typeof entry === "object" ? entry : {}) as Record<
            string,
            unknown
          >;
          const fromAgent = String(item.fromAgent ?? item.fromRole ?? "unknown");
          const toAgent = String(item.toAgent ?? item.toRole ?? "unknown");
          const subtaskObjective =
            typeof (item.subtaskObjective ?? item.objective) === "string"
              ? String(item.subtaskObjective ?? item.objective)
              : undefined;
          const status =
            typeof item.status === "string"
              ? item.status
              : item.allowed === false
                ? "blocked"
                : item.success === false
                  ? "failed"
                  : "completed";
          return {
            fromAgent,
            toAgent,
            subtaskObjective,
            status,
            durationMs:
              typeof item.durationMs === "number"
                ? Math.round(item.durationMs)
                : undefined,
            summary:
              typeof (item.summary ?? item.reason) === "string"
                ? String(item.summary ?? item.reason)
                : undefined,
            details:
              item.details && typeof item.details === "object"
                ? (item.details as Record<string, unknown>)
                : {
                    ...(typeof item.depth === "number" ? { depth: item.depth } : {}),
                    ...(typeof item.allowed === "boolean"
                      ? { allowed: item.allowed }
                      : {}),
                  },
          };
        });

      return {
        status: body.status,
        teamKey: typeof body.teamKey === "string" ? body.teamKey : req.teamKey,
        assignedAgentRole:
          typeof body.assignedAgentRole === "string"
            ? body.assignedAgentRole
            : req.assignedAgentRole,
        consolidatedResponse:
          typeof body.consolidatedResponse === "string" || body.consolidatedResponse === null
            ? body.consolidatedResponse
            : null,
        result: (body.result as SpecialistResultPayload | null | undefined) ?? null,
        approvalRequest:
          (body.approvalRequest as SpecialistApprovalRequestPayload | null | undefined) ??
          null,
        toolEvents: Array.isArray(body.toolEvents)
          ? (body.toolEvents as SpecialistToolEventPayload[])
          : undefined,
        collaboration: normalizedCollaboration,
        ...(body.usage && typeof body.usage === "object"
          ? { usage: body.usage as AiEngineUsagePayload }
          : {}),
        error:
          (body.error as SpecialistTaskExecuteResponse["error"] | undefined) ?? null,
      };
    },
  };
}
