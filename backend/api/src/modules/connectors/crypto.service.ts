import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

const VERSION = "v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;

let ephemeralDevFallbackKey: Buffer | null = null;

export interface EncryptionAadContext {
  connectionId: string;
  userId: string;
  workspaceId: string;
  purpose?: string;
}

export function buildAadBuffer(ctx: EncryptionAadContext): Buffer {
  const purpose = ctx.purpose ?? "credential";
  return Buffer.from(
    `${purpose}:conn:${ctx.connectionId}:user:${ctx.userId}:ws:${ctx.workspaceId}`,
    "utf8"
  );
}

export function decodeEncryptionKey(rawKey: string | Buffer): Buffer {
  if (Buffer.isBuffer(rawKey)) {
    if (rawKey.length !== KEY_BYTES) {
      throw new Error(`Connector encryption key Buffer must be ${KEY_BYTES} bytes.`);
    }
    return rawKey;
  }

  const trimmed = rawKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }

  const b64 = Buffer.from(trimmed, "base64");
  if (b64.length === KEY_BYTES && /^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
    return b64;
  }

  const utf8 = Buffer.from(trimmed, "utf8");
  if (utf8.length === KEY_BYTES) {
    return utf8;
  }

  throw new Error(
    "CONNECTOR_ENCRYPTION_KEY must decode to 32 bytes (64 hex characters or 32-byte base64)."
  );
}

export function resolveConnectorEncryptionKey(
  explicitKey?: string | Buffer,
  nodeEnv = process.env.NODE_ENV
): Buffer {
  if (explicitKey !== undefined) {
    return decodeEncryptionKey(explicitKey);
  }

  const envKey = process.env.CONNECTOR_ENCRYPTION_KEY;
  if (envKey && envKey.trim().length > 0) {
    return decodeEncryptionKey(envKey);
  }

  if (nodeEnv === "production") {
    throw new Error(
      "CONNECTOR_ENCRYPTION_KEY is required when NODE_ENV=production."
    );
  }

  // Non-production convenience: derive deterministically from INTERNAL_SERVICE_SECRET when present
  // so local dev sessions survive restarts without ever embedding a hardcoded key in source.
  const s2s = process.env.INTERNAL_SERVICE_SECRET;
  if (s2s && s2s.trim().length >= 32) {
    return createHash("sha256")
      .update(`connector-dev-encryption:${s2s.trim()}`, "utf8")
      .digest();
  }

  if (!ephemeralDevFallbackKey) {
    ephemeralDevFallbackKey = randomBytes(KEY_BYTES);
  }
  return ephemeralDevFallbackKey;
}

export function encryptSecretPayload(
  payload: Record<string, unknown>,
  ctx: EncryptionAadContext,
  explicitKey?: string | Buffer
): string {
  const key = resolveConnectorEncryptionKey(explicitKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(buildAadBuffer(ctx));

  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${VERSION}:${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

export function decryptSecretPayload<T extends Record<string, unknown>>(
  encoded: string,
  ctx: EncryptionAadContext,
  explicitKey?: string | Buffer
): T {
  const parts = encoded.split(":");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("Unsupported or malformed encrypted credential format.");
  }
  const iv = Buffer.from(parts[1]!, "base64url");
  const tag = Buffer.from(parts[2]!, "base64url");
  const ciphertext = Buffer.from(parts[3]!, "base64url");
  if (iv.length !== IV_BYTES || tag.length !== 16) {
    throw new Error("Malformed encrypted credential envelope.");
  }

  const key = resolveConnectorEncryptionKey(explicitKey);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(buildAadBuffer(ctx));
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString("utf8");

  const parsed = JSON.parse(decrypted) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Decrypted credential payload must be a JSON object.");
  }
  return parsed as T;
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeForCanonical(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      item === undefined ? null : normalizeForCanonical(item)
    );
  }
  if (typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) {
        sorted[key] = normalizeForCanonical(val);
      }
    }
    return sorted;
  }
  return String(value);
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeForCanonical(value)) ?? "null";
}

export function hashCanonicalJson(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function generateOAuthState(): { state: string; stateHash: string } {
  const state = randomBytes(32).toString("base64url");
  return { state, stateHash: sha256Hex(state) };
}

export function generatePkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
  method: "S256";
} {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256")
    .update(codeVerifier, "ascii")
    .digest("base64url");
  return { codeVerifier, codeChallenge, method: "S256" };
}
