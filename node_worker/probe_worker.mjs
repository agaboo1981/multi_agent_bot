import { readFileSync } from "node:fs";

function isBlockedTarget(rawUrl) {
  let parsed;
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

async function probeUrl(rawUrl, timeoutMs = 5000) {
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

async function probeMcp(rawUrl, timeoutMs = 5000) {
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

function getModeArg(argv) {
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--mode" && i + 1 < argv.length) {
      return argv[i + 1];
    }
  }
  return "health";
}

async function main() {
  const mode = getModeArg(process.argv);
  if (mode === "health") {
    process.stdout.write(
      JSON.stringify({
        engine: "nodejs",
        node_version: process.version,
        capabilities: ["probe_urls", "mcp_probe", "ssrf_guard"],
      }) + "\n"
    );
    return;
  }

  let rawInput = "";
  try {
    rawInput = readFileSync(0, "utf8");
  } catch {
    rawInput = "{}";
  }
  const payload = rawInput.trim() ? JSON.parse(rawInput) : {};
  const timeoutMs = Number(payload.timeout_ms || 5000);

  if (mode === "probe_urls") {
    const urls = Array.isArray(payload.urls) ? payload.urls.slice(0, 25) : [];
    const settled = await Promise.allSettled(urls.map((u) => probeUrl(String(u), timeoutMs)));
    const results = settled.map((s) =>
      s.status === "fulfilled" ? s.value : { ok: false, status: 0, blocked: false, error: String(s.reason) }
    );
    process.stdout.write(JSON.stringify({ results }) + "\n");
    return;
  }

  if (mode === "mcp_probe") {
    const urls = Array.isArray(payload.urls) ? payload.urls.slice(0, 15) : [];
    const settled = await Promise.allSettled(urls.map((u) => probeMcp(String(u), timeoutMs)));
    const results = settled.map((s) =>
      s.status === "fulfilled" ? s.value : { ok: false, status: 0, blocked: false, error: String(s.reason) }
    );
    process.stdout.write(JSON.stringify({ results }) + "\n");
    return;
  }

  process.stderr.write(`Unknown mode: ${mode}\n`);
  process.exit(3);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
