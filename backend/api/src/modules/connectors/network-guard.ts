import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { AppError } from "../../shared/errors.js";

export interface DnsAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsAddress[]>;

export interface SafeHttpRequestOptions {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
}

export interface SafeHttpResponse {
  status: number;
  url: string;
  headers: Record<string, string>;
  body: Buffer;
  truncated?: boolean;
}

export type SafeHttpTransportFn = (
  req: SafeHttpRequestOptions & { resolvedAddress?: string; resolvedFamily?: 4 | 6 }
) => Promise<SafeHttpResponse>;

export interface NetworkSecurityPolicy {
  allowPrivateUrls?: boolean;
  allowHttpUrls?: boolean;
  allowedHosts?: string[];
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  dnsLookup?: DnsLookupFn;
  transport?: SafeHttpTransportFn;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144; // 256 KiB
const DEFAULT_MAX_REDIRECTS = 3;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "0.0.0.0",
  "metadata",
  "metadata.google.internal",
  "metadata.aws.internal",
  "instance-data",
  "kubernetes.default.svc",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
];

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "cookie",
]);

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return -1;
  }
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

function isBlockedIpv4Int(addr: number): boolean {
  if (addr < 0) return true;
  const b0 = (addr >>> 24) & 0xff;
  const b1 = (addr >>> 16) & 0xff;
  const b2 = (addr >>> 8) & 0xff;

  if (b0 === 0) return true; // 0.0.0.0/8
  if (b0 === 10) return true; // 10.0.0.0/8
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true; // 100.64.0.0/10 CGNAT
  if (b0 === 127) return true; // 127.0.0.0/8 loopback
  if (b0 === 169 && b1 === 254) return true; // 169.254.0.0/16 link-local & cloud IMDS
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true; // 172.16.0.0/12
  if (b0 === 192 && b1 === 0 && (b2 === 0 || b2 === 2)) return true; // 192.0.0.0/24 & TEST-NET-1
  if (b0 === 192 && b1 === 168) return true; // 192.168.0.0/16
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return true; // 198.18.0.0/15 benchmarking
  if (b0 === 198 && b1 === 51 && b2 === 100) return true; // 198.51.100.0/24
  if (b0 === 203 && b1 === 0 && b2 === 113) return true; // 203.0.113.0/24
  if (b0 >= 224) return true; // multicast & reserved
  return false;
}

function expandIpv6Words(ip: string): number[] | null {
  const clean = ip.toLowerCase().split("%")[0]!;
  // Convert trailing dotted-quad (e.g., ::ffff:127.0.0.1) to 2 hex words first
  const lastColon = clean.lastIndexOf(":");
  let normalized = clean;
  if (lastColon >= 0 && clean.slice(lastColon + 1).includes(".")) {
    const v4Int = ipv4ToInt(clean.slice(lastColon + 1));
    if (v4Int < 0) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    normalized = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];

  const missing = halves.length === 1 ? 0 : 8 - (left.length + right.length);
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 1) return null;

  const full = [...left, ...Array(missing).fill("0"), ...right];
  if (full.length !== 8) return null;
  const words: number[] = [];
  for (const w of full) {
    if (!/^[0-9a-f]{1,4}$/.test(w)) return null;
    words.push(parseInt(w, 16));
  }
  return words;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0]!;
  const family = net.isIP(cleaned);
  if (family === 4) {
    return isBlockedIpv4Int(ipv4ToInt(cleaned));
  }
  if (family === 6) {
    const w = expandIpv6Words(cleaned);
    if (!w) return true;

    const allZeroExceptLast = w.slice(0, 7).every((x) => x === 0);
    if (allZeroExceptLast && (w[7] === 0 || w[7] === 1)) {
      return true; // :: or ::1
    }

    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (
      w[0] === 0 &&
      w[1] === 0 &&
      w[2] === 0 &&
      w[3] === 0 &&
      w[4] === 0 &&
      (w[5] === 0xffff || w[5] === 0)
    ) {
      const v4Int = ((w[6]! << 16) | w[7]!) >>> 0;
      return isBlockedIpv4Int(v4Int);
    }

    // 64:ff9b::/96 NAT64
    if (
      w[0] === 0x0064 &&
      w[1] === 0xff9b &&
      w[2] === 0 &&
      w[3] === 0 &&
      w[4] === 0 &&
      w[5] === 0
    ) {
      const v4Int = ((w[6]! << 16) | w[7]!) >>> 0;
      return isBlockedIpv4Int(v4Int);
    }

    // fc00::/7 (Unique local, includes fd00:ec2::254 IMDSv2 IPv6)
    if ((w[0]! & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (Link-local) & fec0::/10 (site-local)
    if ((w[0]! & 0xffc0) === 0xfe80 || (w[0]! & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (Multicast)
    if ((w[0]! & 0xff00) === 0xff00) return true;
    // 2001:db8::/32 docs & 100::/64 discard
    if (w[0] === 0x2001 && w[1] === 0x0db8) return true;
    if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true;
    return false;
  }
  return true;
}

async function defaultDnsLookup(hostname: string): Promise<DnsAddress[]> {
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({
    address: r.address,
    family: r.family === 6 ? 6 : 4,
  }));
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  policy: NetworkSecurityPolicy = {}
): Promise<{ url: URL; resolved: DnsAddress }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new AppError(400, "invalid_connector_url", "URL is not a valid URL.");
  }

  if (parsed.username || parsed.password) {
    throw new AppError(400, "invalid_connector_url", "URL must not contain embedded credentials.");
  }

  const allowPrivate = Boolean(
    policy.allowPrivateUrls ?? process.env.MCP_ALLOW_PRIVATE_URLS === "true"
  );
  const allowHttp = Boolean(policy.allowHttpUrls ?? allowPrivate);

  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) {
    throw new AppError(
      400,
      "insecure_connector_url",
      "Connector URLs must use HTTPS."
    );
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new AppError(400, "invalid_connector_url", "Connector URL hostname is empty.");
  }

  if (
    policy.allowedHosts &&
    policy.allowedHosts.length > 0 &&
    !policy.allowedHosts.map((h) => h.toLowerCase()).includes(hostname)
  ) {
    throw new AppError(403, "ssrf_blocked", "Host is not in the permitted host allowlist.");
  }

  if (!allowPrivate) {
    if (
      BLOCKED_HOSTNAMES.has(hostname) ||
      BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
    ) {
      throw new AppError(403, "ssrf_blocked", "Internal or metadata hostnames are blocked.");
    }
  }

  if (net.isIP(hostname) !== 0) {
    if (!allowPrivate && isBlockedIpAddress(hostname)) {
      throw new AppError(403, "ssrf_blocked", "Private, loopback, or reserved IP addresses are blocked.");
    }
    return {
      url: parsed,
      resolved: { address: hostname, family: net.isIP(hostname) === 6 ? 6 : 4 },
    };
  }

  const lookupFn = policy.dnsLookup ?? defaultDnsLookup;
  let addresses: DnsAddress[];
  try {
    addresses = await lookupFn(hostname);
  } catch {
    throw new AppError(502, "dns_resolution_failed", `Could not resolve host '${hostname}'.`);
  }

  if (!addresses || addresses.length === 0) {
    throw new AppError(502, "dns_resolution_failed", `No IP addresses resolved for '${hostname}'.`);
  }

  if (!allowPrivate) {
    for (const entry of addresses) {
      if (isBlockedIpAddress(entry.address)) {
        throw new AppError(
          403,
          "ssrf_blocked",
          "Target hostname resolved to a blocked private or internal IP address."
        );
      }
    }
  }

  return { url: parsed, resolved: addresses[0]! };
}

function executePinnedNodeRequest(
  parsed: URL,
  resolved: DnsAddress,
  options: SafeHttpRequestOptions
): Promise<SafeHttpResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const isHttps = parsed.protocol === "https:";
  const transport = isHttps ? https : http;

  return new Promise<SafeHttpResponse>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new AppError(499, "execution_cancelled", "Request cancelled."));
      return;
    }

    let settled = false;
    const finishErr = (err: unknown) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      reject(err);
    };

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method.toUpperCase(),
        headers: options.headers,
        lookup: (_host, _opts, cb) => {
          cb(null, resolved.address, resolved.family);
        },
        servername: isHttps && net.isIP(parsed.hostname) === 0 ? parsed.hostname : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;

        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxResponseBytes) {
            req.destroy();
            finishErr(
              new AppError(
                502,
                "response_too_large",
                `External response exceeded ${maxResponseBytes} byte limit.`
              )
            );
            return;
          }
          chunks.push(chunk);
        });

        res.on("end", () => {
          if (settled) return;
          settled = true;
          options.signal?.removeEventListener("abort", onAbort);
          const normHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") normHeaders[k.toLowerCase()] = v;
            else if (Array.isArray(v)) normHeaders[k.toLowerCase()] = v.join(", ");
          }
          resolve({
            status: res.statusCode ?? 500,
            url: parsed.toString(),
            headers: normHeaders,
            body: Buffer.concat(chunks),
          });
        });

        res.on("error", (err) => {
          finishErr(new AppError(502, "upstream_network_error", err.message));
        });
      }
    );

    const onAbort = () => {
      req.destroy();
      finishErr(new AppError(499, "execution_cancelled", "Tool execution cancelled."));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finishErr(
        new AppError(504, "connector_timeout", `Upstream request timed out after ${timeoutMs}ms.`)
      );
    });

    req.on("error", (err) => {
      finishErr(new AppError(502, "upstream_network_error", err.message));
    });

    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!SENSITIVE_HEADER_NAMES.has(k.toLowerCase())) {
      out[k] = v;
    }
  }
  return out;
}

export async function safeOutboundHttpRequest(
  options: SafeHttpRequestOptions,
  policy: NetworkSecurityPolicy = {}
): Promise<SafeHttpResponse> {
  const maxRedirects = options.maxRedirects ?? policy.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? policy.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes =
    options.maxResponseBytes ?? policy.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  let currentUrl = options.url;
  let currentMethod = options.method.toUpperCase();
  let currentBody = options.body;
  let currentHeaders = { ...(options.headers ?? {}) };
  let initialOrigin: string | null = null;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const { url: parsed, resolved } = await assertSafeOutboundUrl(currentUrl, policy);
    if (initialOrigin === null) {
      initialOrigin = parsed.origin;
    } else if (parsed.origin !== initialOrigin) {
      currentHeaders = stripSensitiveHeaders(currentHeaders);
    }

    const res = policy.transport
      ? await policy.transport({
          ...options,
          method: currentMethod,
          url: parsed.toString(),
          headers: currentHeaders,
          body: currentBody,
          timeoutMs,
          maxResponseBytes,
          resolvedAddress: resolved.address,
          resolvedFamily: resolved.family,
        })
      : await executePinnedNodeRequest(parsed, resolved, {
          ...options,
          method: currentMethod,
          url: parsed.toString(),
          headers: currentHeaders,
          body: currentBody,
          timeoutMs,
          maxResponseBytes,
        });

    if (res.body && res.body.length > maxResponseBytes) {
      throw new AppError(
        502,
        "response_too_large",
        `External response exceeded ${maxResponseBytes} byte limit.`
      );
    }

    const location = res.headers["location"];
    if (
      res.status >= 300 &&
      res.status < 400 &&
      location &&
      [301, 302, 303, 307, 308].includes(res.status)
    ) {
      if (hop === maxRedirects) {
        throw new AppError(502, "too_many_redirects", "Exceeded maximum safe HTTP redirects.");
      }
      const nextUrl = new URL(location, parsed).toString();
      if ([301, 302, 303].includes(res.status)) {
        currentMethod = "GET";
        currentBody = undefined;
      }
      currentUrl = nextUrl;
      continue;
    }

    return res;
  }

  throw new AppError(502, "too_many_redirects", "Exceeded maximum safe HTTP redirects.");
}
