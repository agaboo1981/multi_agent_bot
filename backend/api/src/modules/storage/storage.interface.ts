export type StorageProviderName = "s3" | "local_dev";

export interface SignedUploadOptions {
  contentType?: string;
  /** Exact byte length the upload must have (enforced by local-dev; verified post-upload for S3). */
  contentLength?: number;
  expiresInSeconds: number;
}

export interface SignedDownloadOptions {
  expiresInSeconds: number;
  downloadFilename?: string;
}

export interface SignedUrl {
  url: string;
  method: "PUT" | "GET";
  headers: Record<string, string>;
  expiresAt: string;
}

export interface ObjectHead {
  sizeBytes: number;
  contentType: string | null;
}

/**
 * Object storage abstraction. File bytes live ONLY here — never in Postgres.
 */
export interface ObjectStorage {
  readonly provider: StorageProviderName;
  readonly bucket: string;
  putObject(key: string, body: Buffer, contentType?: string): Promise<void>;
  getObject(key: string, maxBytes?: number): Promise<Buffer>;
  headObject(key: string): Promise<ObjectHead | null>;
  deleteObject(key: string): Promise<void>;
  createSignedUploadUrl(key: string, options: SignedUploadOptions): Promise<SignedUrl>;
  createSignedDownloadUrl(key: string, options: SignedDownloadOptions): Promise<SignedUrl>;
}

export class StorageObjectTooLargeError extends Error {
  constructor(message = "Stored object exceeds the allowed size.") {
    super(message);
  }
}

const SAFE_KEY = /^[A-Za-z0-9._\-/]+$/;

export function assertSafeStorageKey(key: string): void {
  if (
    !key ||
    key.length > 500 ||
    !SAFE_KEY.test(key) ||
    key.startsWith("/") ||
    key.split("/").some((seg) => seg === ".." || seg === "." || seg === "")
  ) {
    throw new Error("Unsafe storage key.");
  }
}
