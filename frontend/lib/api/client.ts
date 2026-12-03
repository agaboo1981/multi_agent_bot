export type TokenGetter = (options?: { skipCache?: boolean }) => Promise<string | null>;

export class ApiError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly retryable = false,
    public readonly issues?: unknown
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export type ApiFetchInit = RequestInit & {
  workspaceId?: string;
  retries?: number;
};

const RETRYABLE_STATUSES = new Set([502, 503, 504]);

function apiBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000").replace(/\/+$/, "");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function apiFetch<T>(
  getToken: TokenGetter,
  path: string,
  init: ApiFetchInit = {}
): Promise<T> {
  const { workspaceId, retries = 2, headers: extraHeaders, ...rest } = init;
  const method = (rest.method || "GET").toUpperCase();
  const maxAttempts = method === "GET" ? Math.max(0, retries) + 1 : 1;

  let refreshedTokenOnce = false;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const token = await getToken(refreshedTokenOnce ? { skipCache: true } : undefined);

    const headers: Record<string, string> = {
      ...(rest.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(workspaceId ? { "x-workspace-id": workspaceId } : {}),
      ...(extraHeaders as Record<string, string> | undefined),
    };

    let res: Response;
    try {
      res = await fetch(`${apiBaseUrl()}${path}`, {
        ...rest,
        method,
        headers,
      });
    } catch {
      const err = new ApiError(
        0,
        "network_error",
        "Network error contacting the API. Check your connection and try again.",
        true
      );
      if (attempt + 1 < maxAttempts) {
        await sleep(500 * Math.pow(2, attempt));
        continue;
      }
      throw err;
    }

    if (res.status === 401 && !refreshedTokenOnce) {
      refreshedTokenOnce = true;
      const freshToken = await getToken({ skipCache: true });
      if (freshToken) {
        // Retry once immediately with refreshed Clerk session token
        attempt -= 1;
        continue;
      }
    }

    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        error?: string;
        message?: string;
        issues?: unknown;
      } | null;

      const retryable = RETRYABLE_STATUSES.has(res.status);
      const err = new ApiError(
        res.status,
        body?.error || (res.status === 401 ? "unauthorized" : "request_failed"),
        body?.message || res.statusText || "Request failed.",
        retryable,
        body?.issues
      );

      if (res.status === 401 && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("noa:unauthorized"));
      }

      if (retryable && attempt + 1 < maxAttempts) {
        await sleep(500 * Math.pow(2, attempt));
        continue;
      }
      throw err;
    }

    if (res.status === 204) {
      return undefined as T;
    }

    return (await res.json()) as T;
  }

  throw new ApiError(0, "network_error", "Request failed after retries.", true);
}
