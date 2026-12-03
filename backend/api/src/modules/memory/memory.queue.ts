import type { PrismaClient } from "@prisma/client";
import { Queue, Worker, type ConnectionOptions } from "bullmq";
import { containsSensitiveCredential } from "../../shared/secret-guard.js";
import {
  persistExtractedMemories,
  type ExtractedMemoryCandidate,
} from "./memory.service.js";

export const DEFAULT_MEMORY_QUEUE_NAME = "user-twin-memory-events";

export interface ConversationMemoryJobData {
  userId: string;
  workspaceId: string;
  idempotencyKey: string;
  projectSlug?: string | null;
  userMessage: string;
  assistantMessage?: string;
}

export type MemoryExtractorFn = (
  data: ConversationMemoryJobData
) => Promise<ExtractedMemoryCandidate[]>;

const OPT_OUT_PATTERNS = [
  /\b(don'?t|do\s+not|never)\s+(remember|save|store|record)\b/i,
  /\boff\s+the\s+record\b/i,
  /\bforget\s+(that|this|what\s+i\s+just\s+said)\b/i,
];

const HIGH_SENSITIVITY_PATTERNS = [
  /\b(medical|diagnosis|chronic|medication|therapy|health\s+condition|doctor|hospital|pregnant)\b/i,
  /\b(bank\s+account|routing\s+number|credit\s+card|ssn|social\s+security|passport|tax\s+id|salary|net\s+worth)\b/i,
  /\b(lawsuit|legal\s+dispute|arrest|divorce)\b/i,
];

const WORKING_CONTEXT_PATTERNS = [
  /\b(deadline|sprint|right\s+now|this\s+week|currently\s+working|todo|task|blocker|on\s+project)\b/i,
];

const EPISODIC_PATTERNS = [
  /\b(we\s+decided|decided\s+to|agreed\s+on|milestone|completed|shipped|launched|incident|committed\s+to)\b/i,
];

const PROFILE_PATTERNS = [
  /\b(i\s+prefer|i\s+like|i\s+dislike|my\s+style|i\s+usually|i\s+work\s+as|i\s+am\s+a|my\s+role)\b/i,
];

function deriveTitle(category: ExtractedMemoryCandidate["category"], sentence: string): string {
  const low = sentence.toLowerCase();
  if (category === "profile") {
    if (/(prefer|bullet|summary|concise|tone|style|step-by-step)/.test(low)) {
      return "communication_preference";
    }
    if (/(work as|role|i am a)/.test(low)) {
      return "user_role";
    }
    return "user_preference";
  }
  if (category === "episodic") {
    if (/(decided|agreed|architecture|chose)/.test(low)) {
      return "architecture_decision";
    }
    if (/(milestone|shipped|launched|completed)/.test(low)) {
      return "milestone_event";
    }
    return "conversation_decision";
  }
  if (/(deadline|due|friday|tomorrow)/.test(low)) {
    return "active_deadline";
  }
  return "active_task_context";
}

export const defaultMemoryExtractor: MemoryExtractorFn = async (
  data: ConversationMemoryJobData
): Promise<ExtractedMemoryCandidate[]> => {
  const raw = (data.userMessage || "").trim();
  if (!raw || OPT_OUT_PATTERNS.some((pat) => pat.test(raw))) {
    return [];
  }

  const sentences = raw
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12);

  const candidates: ExtractedMemoryCandidate[] = [];
  for (const sentence of sentences) {
    if (containsSensitiveCredential(sentence)) {
      continue;
    }

    let category: ExtractedMemoryCandidate["category"] | null = null;
    if (WORKING_CONTEXT_PATTERNS.some((p) => p.test(sentence))) {
      category = "working_context";
    } else if (EPISODIC_PATTERNS.some((p) => p.test(sentence))) {
      category = "episodic";
    } else if (PROFILE_PATTERNS.some((p) => p.test(sentence))) {
      category = "profile";
    }

    const isHighSensitivity = HIGH_SENSITIVITY_PATTERNS.some((p) => p.test(sentence));
    if (!category && isHighSensitivity) {
      category = "profile";
    }
    if (!category) {
      continue;
    }

    candidates.push({
      category,
      title: deriveTitle(category, sentence),
      content: sentence.slice(0, 1200),
      projectSlug: category === "working_context" ? data.projectSlug ?? null : null,
      sensitivity: isHighSensitivity ? "high" : "low",
      requiresConfirmation: isHighSensitivity,
      confidence: category === "working_context" ? 0.78 : 0.85,
    });
  }

  return candidates;
};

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

export function createMemoryQueue(
  redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379",
  queueName = DEFAULT_MEMORY_QUEUE_NAME
): Queue<ConversationMemoryJobData> {
  return new Queue<ConversationMemoryJobData>(queueName, {
    connection: parseRedisConnection(redisUrl),
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 100 },
      removeOnComplete: 500,
      removeOnFail: 500,
    },
  });
}

export function createMemoryWorker(
  prisma: PrismaClient,
  extractor: MemoryExtractorFn = defaultMemoryExtractor,
  redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379",
  queueName = DEFAULT_MEMORY_QUEUE_NAME
): Worker<ConversationMemoryJobData> {
  return new Worker<ConversationMemoryJobData>(
    queueName,
    async (job) => {
      const candidates = await extractor(job.data);
      if (candidates.length === 0) {
        return { saved: 0, skipped: 0 };
      }
      return persistExtractedMemories(prisma, {
        userId: job.data.userId,
        workspaceId: job.data.workspaceId,
        idempotencyKey: job.data.idempotencyKey,
        candidates,
      });
    },
    {
      connection: parseRedisConnection(redisUrl),
      concurrency: 5,
    }
  );
}
