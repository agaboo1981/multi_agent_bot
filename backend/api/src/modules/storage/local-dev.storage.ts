import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import {
  assertSafeStorageKey,
  StorageObjectTooLargeError,
  type ObjectHead,
  type ObjectStorage,
  type SignedDownloadOptions,
  type SignedUploadOptions,
  type SignedUrl,
} from "./storage.interface.js";

export const LOCAL_STORAGE_ROUTE = "/api/v1/storage/local/object";

export interface LocalDevStorageConfig {
  rootDir: string;
  signingSecret: string;
  bucket?: string;
  /** Optional absolute origin prepended to signed URLs (otherwise relative path). */
  publicBaseUrl?: string;
  now?: () => Date;
}

export interface LocalDevStorage extends ObjectStorage {
  readonly provider: "local_dev";
  verifySignature(params: {
    method: string;
    key: string;
    exp: number;
    len?: number;
    sig: string;
    filename?: string;
  }): boolean;
}

function sign(
  secret: string,
  method: string,
  key: string,
  exp: number,
  len: number | undefined,
  filename: string | undefined
): string {
  return createHmac("sha256", secret)
    .update(`${method}\n${key}\n${exp}\n${len ?? ""}\n${filename ?? ""}`)
    .digest("hex");
}

export function createLocalDevStorage(config: LocalDevStorageConfig): LocalDevStorage {
  const root = path.resolve(config.rootDir);
  const bucket = config.bucket ?? "local-dev";
  const now = config.now ?? (() => new Date());

  function resolveKey(key: string): string {
    assertSafeStorageKey(key);
    const full = path.resolve(root, bucket, key);
    if (!full.startsWith(path.resolve(root, bucket) + path.sep)) {
      throw new Error("Unsafe storage key.");
    }
    return full;
  }

  function buildUrl(
    method: "PUT" | "GET",
    key: string,
    expiresInSeconds: number,
    len?: number,
    filename?: string
  ): SignedUrl {
    assertSafeStorageKey(key);
    const expDate = new Date(now().getTime() + expiresInSeconds * 1000);
    const exp = Math.floor(expDate.getTime() / 1000);
    const sig = sign(config.signingSecret, method, key, exp, len, filename);
    const q = new URLSearchParams({ key, exp: String(exp), m: method, sig });
    if (len !== undefined) q.set("len", String(len));
    if (filename) q.set("fn", filename);
    return {
      url: `${config.publicBaseUrl ?? ""}${LOCAL_STORAGE_ROUTE}?${q.toString()}`,
      method,
      headers: {},
      expiresAt: expDate.toISOString(),
    };
  }

  return {
    provider: "local_dev",
    bucket,

    async putObject(key, body) {
      const full = resolveKey(key);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, body);
    },

    async getObject(key, maxBytes) {
      const full = resolveKey(key);
      if (maxBytes !== undefined) {
        const s = await stat(full);
        if (s.size > maxBytes) throw new StorageObjectTooLargeError();
      }
      return readFile(full);
    },

    async headObject(key): Promise<ObjectHead | null> {
      try {
        const s = await stat(resolveKey(key));
        return { sizeBytes: s.size, contentType: null };
      } catch {
        return null;
      }
    },

    async deleteObject(key) {
      await rm(resolveKey(key), { force: true });
    },

    async createSignedUploadUrl(key, options: SignedUploadOptions) {
      return buildUrl("PUT", key, options.expiresInSeconds, options.contentLength);
    },

    async createSignedDownloadUrl(key, options: SignedDownloadOptions) {
      return buildUrl("GET", key, options.expiresInSeconds, undefined, options.downloadFilename);
    },

    verifySignature({ method, key, exp, len, sig, filename }) {
      if (!Number.isFinite(exp) || exp * 1000 < now().getTime()) return false;
      const expected = sign(config.signingSecret, method, key, exp, len, filename);
      const a = Buffer.from(expected, "hex");
      let b: Buffer;
      try {
        b = Buffer.from(sig, "hex");
      } catch {
        return false;
      }
      return a.length === b.length && timingSafeEqual(a, b);
    },
  };
}

/**
 * Registers the dev-only signed-URL endpoint that stands in for S3 presigned URLs.
 * Authorization is exclusively the HMAC signature (like a presigned URL).
 */
export function registerLocalStorageRoutes(
  app: FastifyInstance,
  storage: LocalDevStorage,
  maxUploadBytes: number
): void {
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      "*",
      { parseAs: "buffer", bodyLimit: maxUploadBytes },
      (_req, body, done) => done(null, body)
    );

    scope.put(LOCAL_STORAGE_ROUTE, { bodyLimit: maxUploadBytes }, async (request, reply) => {
      const q = request.query as Record<string, string | undefined>;
      const key = q.key ?? "";
      const len = q.len !== undefined ? Number(q.len) : undefined;
      const ok =
        q.m === "PUT" &&
        storage.verifySignature({
          method: "PUT",
          key,
          exp: Number(q.exp),
          len,
          sig: q.sig ?? "",
        });
      if (!ok) {
        return reply.code(403).send({ error: "forbidden", message: "Invalid or expired signature." });
      }
      const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      if (len !== undefined && body.length !== len) {
        return reply
          .code(400)
          .send({ error: "size_mismatch", message: "Upload size does not match signed length." });
      }
      await storage.putObject(key, body);
      return reply.code(200).send({ ok: true });
    });

    scope.get(LOCAL_STORAGE_ROUTE, async (request, reply) => {
      const q = request.query as Record<string, string | undefined>;
      const key = q.key ?? "";
      const ok =
        q.m === "GET" &&
        storage.verifySignature({
          method: "GET",
          key,
          exp: Number(q.exp),
          sig: q.sig ?? "",
          filename: q.fn,
        });
      if (!ok) {
        return reply.code(403).send({ error: "forbidden", message: "Invalid or expired signature." });
      }
      let data: Buffer;
      try {
        data = await storage.getObject(key);
      } catch {
        return reply.code(404).send({ error: "not_found", message: "Object not found." });
      }
      const fn = (q.fn ?? "download").replace(/["\\\r\n]/g, "_");
      return reply
        .header("content-type", "application/octet-stream")
        .header("content-disposition", `attachment; filename="${fn}"`)
        .header("x-content-type-options", "nosniff")
        .send(data);
    });
  });
}
