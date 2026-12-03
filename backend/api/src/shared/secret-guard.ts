const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [^-]+-----/,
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
