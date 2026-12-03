import { signInternalRequest } from "../../shared/internal-signature.js";

export type TwinRespondRequest = {
  userId: string;
  workspaceId: string;
  conversationId: string;
  messageId: string;
  message: string;
  history: { role: "user" | "assistant"; content: string }[];
};

export type TwinRespondResponse = {
  content: string;
  engineTaskId?: string;
};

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
}

const RESPOND_PATH = "/internal/v1/twin/respond";

export function createAiEngineClient(env: {
  AI_ENGINE_URL: string;
  INTERNAL_SERVICE_SECRET: string;
  AI_ENGINE_TIMEOUT_MS: number;
}): AiEngineClient {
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
      };
    },
  };
}
