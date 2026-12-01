/**
 * Typed TypeScript source for the Node.js async HTTP/MCP probe worker.
 * Mirror runtime entrypoint: ../probe_worker.mjs (zero third-party deps).
 */

export interface ProbeResult {
  url: string;
  ok: boolean;
  status: number;
  latency_ms: number;
  blocked: boolean;
  error?: string;
}

export interface McpProbeResult {
  url: string;
  ok: boolean;
  status: number;
  requires_oauth: boolean;
  latency_ms: number;
  blocked: boolean;
  error?: string;
}

export function isBlockedTarget(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "invalid_url";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `disallowed_scheme:${parsed.protocol}`;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return `blocked_internal_host:${host}`;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (
      a === 127 ||
      a === 10 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return `blocked_private_ipv4:${host}`;
    }
  }
  if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) {
    return `blocked_private_ipv6:${host}`;
  }
  return null;
}

export async function probeUrl(rawUrl: string, timeoutMs = 5000): Promise<ProbeResult> {
  const blockedReason = isBlockedTarget(rawUrl);
  if (blockedReason) {
    return {
      url: rawUrl,
      ok: false,
      status: 0,
      latency_ms: 0,
      blocked: true,
      error: blockedReason,
    };
  }
  const t0 = performance.now();
  try {
    let resp = await fetch(rawUrl, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.status === 405) {
      resp = await fetch(rawUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    }
    const latency = Math.round((performance.now() - t0) * 100) / 100;
    return {
      url: rawUrl,
      ok: resp.status >= 200 && resp.status < 400,
      status: resp.status,
      latency_ms: latency,
      blocked: false,
    };
  } catch (err) {
    const latency = Math.round((performance.now() - t0) * 100) / 100;
    return {
      url: rawUrl,
      ok: false,
      status: 0,
      latency_ms: latency,
      blocked: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function probeMcp(rawUrl: string, timeoutMs = 5000): Promise<McpProbeResult> {
  const blockedReason = isBlockedTarget(rawUrl);
  if (blockedReason) {
    return {
      url: rawUrl,
      ok: false,
      status: 0,
      requires_oauth: false,
      latency_ms: 0,
      blocked: true,
      error: blockedReason,
    };
  }
  const t0 = performance.now();
  try {
    const resp = await fetch(rawUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "cortex-node-worker", version: "0.1.0" },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latency = Math.round((performance.now() - t0) * 100) / 100;
    const wwwAuth = resp.headers.get("www-authenticate") ?? "";
    return {
      url: rawUrl,
      ok: resp.ok || resp.status === 401,
      status: resp.status,
      requires_oauth: resp.status === 401 && wwwAuth.toLowerCase().includes("bearer"),
      latency_ms: latency,
      blocked: false,
    };
  } catch (err) {
    const latency = Math.round((performance.now() - t0) * 100) / 100;
    return {
      url: rawUrl,
      ok: false,
      status: 0,
      requires_oauth: false,
      latency_ms: latency,
      blocked: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
