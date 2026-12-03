import { createHmac } from "node:crypto";

export function buildCanonical(
  timestamp: number,
  method: string,
  pathAndQuery: string
): string {
  return `${timestamp}.${method.toUpperCase()}.${pathAndQuery}`;
}

export function signInternalRequest(
  secret: string,
  method: string,
  pathAndQuery: string,
  now?: number
): { "x-internal-timestamp": string; "x-internal-signature": string } {
  const timestamp = now ?? Math.floor(Date.now() / 1000);
  const canonical = buildCanonical(timestamp, method, pathAndQuery);
  const signature = createHmac("sha256", secret).update(canonical).digest("hex");
  return {
    "x-internal-timestamp": String(timestamp),
    "x-internal-signature": signature,
  };
}
