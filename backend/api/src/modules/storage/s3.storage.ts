import { createHash, createHmac } from "node:crypto";
import {
  assertSafeStorageKey,
  StorageObjectTooLargeError,
  type ObjectHead,
  type ObjectStorage,
  type SignedDownloadOptions,
  type SignedUploadOptions,
  type SignedUrl,
} from "./storage.interface.js";

export interface S3StorageConfig {
  endpoint?: string; // e.g. https://<acct>.r2.cloudflarestorage.com ; omitted => AWS
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  /** Injectable for tests. */
  now?: () => Date;
  fetchImpl?: typeof fetch;
}

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/** RFC 3986 encoding as required by SigV4. */
export function awsUriEncode(value: string, encodeSlash = true): string {
  let out = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-._~]/.test(ch)) out += ch;
    else if (ch === "/" && !encodeSlash) out += "/";
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function amzDates(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function signingKey(secret: string, dateStamp: string, region: string): Buffer {
  const kDate = hmac(`AWS4${secret}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  return hmac(kService, "aws4_request");
}

export function createS3Storage(config: S3StorageConfig): ObjectStorage {
  const now = config.now ?? (() => new Date());
  const doFetch = config.fetchImpl ?? fetch;
  const base = config.endpoint
    ? new URL(config.endpoint)
    : new URL(`https://s3.${config.region}.amazonaws.com`);

  const pathStyle = config.endpoint ? config.forcePathStyle : config.forcePathStyle;
  // With AWS default endpoint and virtual-host style, host = bucket.s3.region.amazonaws.com
  const host = pathStyle ? base.host : `${config.bucket}.${base.host}`;

  function objectPath(key: string): string {
    assertSafeStorageKey(key);
    const encodedKey = awsUriEncode(key, false);
    const prefix = base.pathname.replace(/\/+$/, "");
    return pathStyle
      ? `${prefix}/${awsUriEncode(config.bucket)}/${encodedKey}`
      : `${prefix}/${encodedKey}`;
  }

  function presign(
    method: "GET" | "PUT",
    key: string,
    expiresInSeconds: number,
    extraQuery: Record<string, string> = {}
  ): { url: string; expiresAt: Date } {
    const date = now();
    const { amzDate, dateStamp } = amzDates(date);
    const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
    const query: Record<string, string> = {
      ...extraQuery,
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${config.accessKeyId}/${scope}`,
      "X-Amz-Date": amzDate,
      "X-Amz-Expires": String(expiresInSeconds),
      "X-Amz-SignedHeaders": "host",
    };
    const canonicalQuery = Object.keys(query)
      .sort()
      .map((k) => `${awsUriEncode(k)}=${awsUriEncode(query[k]!)}`)
      .join("&");
    const path = objectPath(key);
    const canonicalRequest = [
      method,
      path,
      canonicalQuery,
      `host:${host}\n`,
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const signature = createHmac(
      "sha256",
      signingKey(config.secretAccessKey, dateStamp, config.region)
    )
      .update(stringToSign, "utf8")
      .digest("hex");
    return {
      url: `${base.protocol}//${host}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`,
      expiresAt: new Date(date.getTime() + expiresInSeconds * 1000),
    };
  }

  async function signedRequest(
    method: "GET" | "PUT" | "HEAD" | "DELETE",
    key: string,
    body?: Buffer,
    contentType?: string
  ): Promise<Response> {
    const date = now();
    const { amzDate, dateStamp } = amzDates(date);
    const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
    const path = objectPath(key);
    const payloadHash = sha256Hex(body ?? "");
    const headers: Record<string, string> = {
      host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    if (contentType) headers["content-type"] = contentType;
    const signedNames = Object.keys(headers).sort();
    const canonicalHeaders = signedNames.map((h) => `${h}:${headers[h]!.trim()}\n`).join("");
    const signedHeaders = signedNames.join(";");
    const canonicalRequest = [
      method,
      path,
      "",
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const signature = createHmac(
      "sha256",
      signingKey(config.secretAccessKey, dateStamp, config.region)
    )
      .update(stringToSign, "utf8")
      .digest("hex");
    const { host: _h, ...sendHeaders } = headers;
    void _h;
    return doFetch(`${base.protocol}//${host}${path}`, {
      method,
      headers: {
        ...sendHeaders,
        authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
      ...(body ? { body: new Uint8Array(body) } : {}),
    });
  }

  return {
    provider: "s3",
    bucket: config.bucket,

    async putObject(key, body, contentType) {
      const res = await signedRequest("PUT", key, body, contentType);
      if (!res.ok) throw new Error(`S3 put failed with HTTP ${res.status}.`);
    },

    async getObject(key, maxBytes) {
      const res = await signedRequest("GET", key);
      if (!res.ok) throw new Error(`S3 get failed with HTTP ${res.status}.`);
      const len = Number(res.headers.get("content-length") ?? "0");
      if (maxBytes !== undefined && len > maxBytes) throw new StorageObjectTooLargeError();
      const buf = Buffer.from(await res.arrayBuffer());
      if (maxBytes !== undefined && buf.length > maxBytes) throw new StorageObjectTooLargeError();
      return buf;
    },

    async headObject(key): Promise<ObjectHead | null> {
      const res = await signedRequest("HEAD", key);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`S3 head failed with HTTP ${res.status}.`);
      return {
        sizeBytes: Number(res.headers.get("content-length") ?? "0"),
        contentType: res.headers.get("content-type"),
      };
    },

    async deleteObject(key) {
      const res = await signedRequest("DELETE", key);
      if (!res.ok && res.status !== 404) {
        throw new Error(`S3 delete failed with HTTP ${res.status}.`);
      }
    },

    async createSignedUploadUrl(key, options: SignedUploadOptions): Promise<SignedUrl> {
      const { url, expiresAt } = presign("PUT", key, options.expiresInSeconds);
      return {
        url,
        method: "PUT",
        headers: options.contentType ? { "content-type": options.contentType } : {},
        expiresAt: expiresAt.toISOString(),
      };
    },

    async createSignedDownloadUrl(key, options: SignedDownloadOptions): Promise<SignedUrl> {
      const extra: Record<string, string> = {};
      if (options.downloadFilename) {
        const safe = options.downloadFilename.replace(/["\\\r\n]/g, "_");
        extra["response-content-disposition"] = `attachment; filename="${safe}"`;
      }
      const { url, expiresAt } = presign("GET", key, options.expiresInSeconds, extra);
      return { url, method: "GET", headers: {}, expiresAt: expiresAt.toISOString() };
    },
  };
}
