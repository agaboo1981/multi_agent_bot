import type { PrismaClient } from "@prisma/client";
import { Queue, Worker, type ConnectionOptions } from "bullmq";
import type { ObjectStorage } from "../storage/storage.interface.js";
import { processFileJob } from "./files.service.js";

export const FILE_PROCESSING_QUEUE_NAME = "file-processing";

export interface FileProcessingJobData {
  jobId: string;
}

function parseRedisConnection(redisUrl: string): ConnectionOptions {
  const parsed = new URL(redisUrl);
  return {
    host: parsed.hostname || "127.0.0.1",
    port: Number(parsed.port || 6379),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    maxRetriesPerRequest: null,
  };
}

export function createFileProcessingQueue(
  redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379",
  queueName = FILE_PROCESSING_QUEUE_NAME
): Queue<FileProcessingJobData> {
  return new Queue<FileProcessingJobData>(queueName, {
    connection: parseRedisConnection(redisUrl),
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 500 },
      removeOnComplete: 500,
      removeOnFail: 500,
    },
  });
}

export function createFileProcessingWorker(
  prisma: PrismaClient,
  storage: ObjectStorage,
  redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379",
  queueName = FILE_PROCESSING_QUEUE_NAME
): Worker<FileProcessingJobData> {
  return new Worker<FileProcessingJobData>(
    queueName,
    async (job) => {
      const outcome = await processFileJob(prisma, storage, job.data.jobId);
      if (outcome === "retry") {
        // Let BullMQ apply its backoff; the DB row has been reset to `queued`.
        throw new Error("transient file processing failure");
      }
      return { outcome };
    },
    { connection: parseRedisConnection(redisUrl), concurrency: 3 }
  );
}
