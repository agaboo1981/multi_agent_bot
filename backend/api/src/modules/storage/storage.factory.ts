import { randomBytes } from "node:crypto";
import path from "node:path";
import type { AppEnv } from "../../config/env.js";
import { createLocalDevStorage } from "./local-dev.storage.js";
import { createS3Storage } from "./s3.storage.js";
import type { ObjectStorage } from "./storage.interface.js";

type StorageEnv = Pick<
  AppEnv,
  | "STORAGE_PROVIDER"
  | "S3_ENDPOINT"
  | "S3_REGION"
  | "S3_BUCKET"
  | "S3_ACCESS_KEY_ID"
  | "S3_SECRET_ACCESS_KEY"
  | "S3_FORCE_PATH_STYLE"
  | "LOCAL_STORAGE_DIR"
  | "STORAGE_SIGNING_SECRET"
>;

export function createObjectStorage(env: StorageEnv): ObjectStorage {
  const provider =
    env.STORAGE_PROVIDER ??
    (env.S3_BUCKET && env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY ? "s3" : "local_dev");

  if (provider === "s3") {
    if (!env.S3_BUCKET || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) {
      throw new Error(
        "STORAGE_PROVIDER=s3 requires S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY."
      );
    }
    return createS3Storage({
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION ?? "auto",
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
    });
  }

  if (process.env.NODE_ENV === "production" && !env.STORAGE_SIGNING_SECRET) {
    throw new Error("STORAGE_SIGNING_SECRET is required for local_dev storage in production.");
  }

  return createLocalDevStorage({
    rootDir: env.LOCAL_STORAGE_DIR ?? path.resolve(process.cwd(), ".local-object-storage"),
    // Ephemeral secret when unset: signed URLs then only live as long as the process.
    signingSecret: env.STORAGE_SIGNING_SECRET ?? randomBytes(32).toString("hex"),
  });
}
