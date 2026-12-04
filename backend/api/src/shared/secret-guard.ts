const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [^-\r\n]{1,64}-----/,
  /\bsk-or-v1-[A-Za-z0-9_.-]{8,}\b/,
  /\bsk-ant-[A-Za-z0-9_.-]{8,}\b/,
  /\bgithub_pat_[A-Za-z0-9_.-]{8,}\b/,
  /\bghp_[A-Za-z0-9_.-]{8,}\b/,
  /\bsk-[A-Za-z0-9_.-]{10,}\b/,
  /\bAIza[0-9A-Za-z\-_]{8,}\b/,
  /\bcb_[A-Za-z0-9_-]{12,}\b/,
  /\b\d{7,12}:[A-Za-z0-9_-]{25,}\b/,
  /(bearer\s+)[^\s"',)\]}]+/i,
  /\b(password|secret|api_key|secret_key|auth_token)\s*[:=]\s*\S+/i,
];

export function containsSensitiveCredential(text: string): boolean {
  if (!text) return false;
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

const SENSITIVE_KEY_NAME =
  /^(password|passwd|secret|secret_?key|api_?key|auth_?token|access_?token|refresh_?token|private_?key|authorization|token)$/i;

export function redactSensitiveText(text: string): string {
  if (!text) return text;
  let out = text;

  // Full private key blocks and standalone PEM headers
  if (out.includes("-----BEGIN ")) {
    out = out.replace(
      /-----BEGIN [^-\r\n]{1,64}-----[\s\S]*?-----END [^-\r\n]{1,64}-----/g,
      "[REDACTED]"
    );
    out = out.replace(/-----BEGIN [^-\r\n]{1,64}-----/g, "[REDACTED]");
  }

  // URLs with embedded credentials (e.g. postgres://user:pass@host, redis://:pass@host)
  if (out.includes("://") && out.includes("@")) {
    out = out.replace(
      /\b([a-z][a-z0-9+.-]{0,20}:\/\/)([^/\s:@]{0,128}):([^@\s/]{1,256})@/gi,
      "$1[REDACTED]@"
    );
  }

  // Known provider API keys and webhook secrets
  out = out.replace(/\bsk-or-v1-[A-Za-z0-9_.-]{6,}\b/g, "[REDACTED]");
  out = out.replace(/\bsk-ant-[A-Za-z0-9_.-]{6,}\b/g, "[REDACTED]");
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_.-]{6,}\b/g, "[REDACTED]");
  out = out.replace(/\bghp_[A-Za-z0-9_.-]{6,}\b/g, "[REDACTED]");
  out = out.replace(/\bwhsec_[A-Za-z0-9_.-]{6,}\b/g, "[REDACTED]");
  out = out.replace(/\bsk-[A-Za-z0-9_.-]{8,}\b/g, "[REDACTED]");
  out = out.replace(/\bAIza[0-9A-Za-z\-_]{8,}\b/g, "[REDACTED]");
  out = out.replace(/\bcb_[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]");
  out = out.replace(/\b\d{7,12}:[A-Za-z0-9_-]{25,}\b/g, "[REDACTED]");

  // Bearer tokens
  out = out.replace(/(bearer\s+)[^\s"',)\]}]+/gi, "$1[REDACTED]");

  // Key=value or key: value secrets
  out = out.replace(
    /\b(password|passwd|secret|secret_key|api_key|apikey|auth_token|access_token|refresh_token|private_key|token)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;'"`)\]}]+)/gi,
    "$1$2[REDACTED]"
  );

  return out;
}

export function redactJsonDetails(value: unknown, depth = 0): unknown {
  if (depth > 10) {
    return "[TRUNCATED]";
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return redactSensitiveText(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonDetails(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_NAME.test(key) && (typeof val === "string" || typeof val === "number")) {
        out[key] = typeof val === "string" && val.length === 0 ? "" : "[REDACTED]";
      } else {
        out[key] = redactJsonDetails(val, depth + 1);
      }
    }
    return out;
  }
  return redactSensitiveText(String(value));
}
