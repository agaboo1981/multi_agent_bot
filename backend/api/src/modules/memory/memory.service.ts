import {
  FactStatus,
  MemoryCategory,
  Prisma,
  type MemoryItem,
  type PrismaClient,
  type SensitivityLevel,
} from "@prisma/client";
import type { AuthContext } from "../auth/auth.guard.js";
import { AppError } from "../../shared/errors.js";
import { containsSensitiveCredential } from "../../shared/secret-guard.js";

export interface ExtractedMemoryCandidate {
  category: MemoryCategory;
  title: string;
  content: string;
  projectSlug?: string | null;
  sensitivity?: SensitivityLevel;
  requiresConfirmation?: boolean;
  confidence?: number;
}

export interface PersistMemoriesInput {
  userId: string;
  workspaceId: string;
  idempotencyKey: string;
  candidates: ExtractedMemoryCandidate[];
  actor?: string;
}

export interface ListMemoriesOptions {
  q?: string;
  category?: MemoryCategory;
  projectSlug?: string;
  includeSuperseded?: boolean;
  limit?: number;
}

export interface PatchMemoryInput {
  content?: string;
  title?: string;
  status?: "confirmed" | "disputed";
}

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function serializeMemoryItem(item: MemoryItem) {
  return {
    id: item.id,
    category: item.category,
    projectSlug: item.projectSlug,
    title: item.title,
    content: item.content,
    source: item.source,
    status: item.status,
    sensitivity: item.sensitivity,
    confidence: item.confidence,
    supersededById: item.supersededById,
    metadata: item.metadataJson,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
    lastObservedAt: item.lastObservedAt.toISOString(),
  };
}

export async function persistExtractedMemories(
  prisma: PrismaClient,
  input: PersistMemoriesInput
): Promise<{ saved: number; skipped: number }> {
  const settings = await prisma.userMemorySettings.findUnique({
    where: { userId: input.userId },
  });
  if (settings && !settings.automaticMemoryEnabled) {
    return { saved: 0, skipped: input.candidates.length };
  }

  const askBeforeSensitive = settings?.askBeforeSensitive ?? true;
  let saved = 0;
  let skipped = 0;

  await prisma.$transaction(async (tx) => {
    const activeExisting = await tx.memoryItem.findMany({
      where: {
        userId: input.userId,
        workspaceId: input.workspaceId,
        deletedAt: null,
        status: { not: "superseded" },
      },
      orderBy: { createdAt: "desc" },
    });

    const existingNorm = new Set(activeExisting.map((m) => normalizeText(m.content)));

    for (let idx = 0; idx < input.candidates.length; idx += 1) {
      const cand = input.candidates[idx];
      const cleanContent = cand.content.trim();
      const cleanTitle = cand.title.trim();

      if (!cleanContent || containsSensitiveCredential(cleanContent) || containsSensitiveCredential(cleanTitle)) {
        skipped += 1;
        continue;
      }

      const itemIdemKey = `${input.idempotencyKey}:${idx}`;
      const alreadyProcessed = await tx.memoryItem.findUnique({
        where: {
          userId_idempotencyKey: {
            userId: input.userId,
            idempotencyKey: itemIdemKey,
          },
        },
      });
      if (alreadyProcessed) {
        skipped += 1;
        continue;
      }

      const norm = normalizeText(cleanContent);
      if (!norm || existingNorm.has(norm)) {
        skipped += 1;
        continue;
      }

      const projSlug =
        cand.category === "working_context" ? cand.projectSlug?.trim() || null : null;
      const sensitivity: SensitivityLevel = cand.sensitivity ?? "low";
      const requiresConfirmation =
        Boolean(cand.requiresConfirmation) || (sensitivity === "high" && askBeforeSensitive);

      const conflicting = activeExisting.find(
        (m) =>
          m.category === cand.category &&
          (m.title ?? "").trim().toLowerCase() === cleanTitle.toLowerCase() &&
          (m.projectSlug ?? null) === projSlug &&
          m.status !== "superseded"
      );

      const created = await tx.memoryItem.create({
        data: {
          userId: input.userId,
          workspaceId: input.workspaceId,
          projectSlug: projSlug,
          category: cand.category,
          title: cleanTitle,
          content: cleanContent,
          source: "conversation",
          status: "inferred",
          sensitivity,
          confidence: cand.confidence ?? 0.8,
          idempotencyKey: itemIdemKey,
          metadataJson: {
            requiresConfirmation,
            extractedFrom: input.idempotencyKey,
          },
        },
      });

      if (conflicting) {
        await tx.memoryItem.update({
          where: { id: conflicting.id },
          data: {
            status: "superseded",
            supersededById: created.id,
          },
        });
        conflicting.status = "superseded";
      }

      await tx.memoryEvent.create({
        data: {
          userId: input.userId,
          workspaceId: input.workspaceId,
          memoryItemId: created.id,
          eventType: conflicting ? "memory_superseded" : "memory_extracted",
          actor: input.actor ?? "memory_worker",
          detailsJson: {
            category: cand.category,
            title: cleanTitle,
            sensitivity,
            requiresConfirmation,
            previousMemoryId: conflicting?.id ?? null,
          },
        },
      });

      existingNorm.add(norm);
      activeExisting.unshift(created);
      saved += 1;
    }
  });

  return { saved, skipped };
}

export async function listMemories(
  prisma: PrismaClient,
  auth: AuthContext,
  options: ListMemoriesOptions = {}
) {
  const limit = Math.max(1, Math.min(100, options.limit ?? 50));
  const queryText = options.q?.trim();

  if (queryText) {
    const conditions: Prisma.Sql[] = [
      Prisma.sql`"user_id" = ${auth.userId}::uuid`,
      Prisma.sql`"workspace_id" = ${auth.workspaceId}::uuid`,
      Prisma.sql`"deleted_at" IS NULL`,
      Prisma.sql`to_tsvector('english', coalesce("title", '') || ' ' || "content") @@ plainto_tsquery('english', ${queryText})`,
    ];

    if (!options.includeSuperseded) {
      conditions.push(Prisma.sql`"status" <> 'superseded'`);
    }
    if (options.category) {
      conditions.push(Prisma.sql`"category"::text = ${options.category}`);
    }
    if (options.projectSlug) {
      conditions.push(Prisma.sql`"project_slug" = ${options.projectSlug}`);
    }

    const whereClause = Prisma.join(conditions, " AND ");
    const rows = await prisma.$queryRaw<MemoryItem[]>`
      SELECT
        id,
        user_id AS "userId",
        workspace_id AS "workspaceId",
        project_slug AS "projectSlug",
        category,
        title,
        content,
        source,
        status,
        sensitivity,
        confidence,
        idempotency_key AS "idempotencyKey",
        superseded_by_id AS "supersededById",
        metadata_json AS "metadataJson",
        deleted_at AS "deletedAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        last_observed_at AS "lastObservedAt"
      FROM "memory_items"
      WHERE ${whereClause}
      ORDER BY ts_rank(
        to_tsvector('english', coalesce("title", '') || ' ' || "content"),
        plainto_tsquery('english', ${queryText})
      ) DESC, "updated_at" DESC
      LIMIT ${limit}
    `;

    return rows.map(serializeMemoryItem);
  }

  const rows = await prisma.memoryItem.findMany({
    where: {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      deletedAt: null,
      ...(options.includeSuperseded ? {} : { status: { not: "superseded" as FactStatus } }),
      ...(options.category ? { category: options.category } : {}),
      ...(options.projectSlug ? { projectSlug: options.projectSlug } : {}),
    },
    orderBy: [{ updatedAt: "desc" }],
    take: limit,
  });

  return rows.map(serializeMemoryItem);
}

export async function updateMemory(
  prisma: PrismaClient,
  auth: AuthContext,
  memoryId: string,
  input: PatchMemoryInput
) {
  const existing = await prisma.memoryItem.findFirst({
    where: {
      id: memoryId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      deletedAt: null,
    },
  });

  if (!existing) {
    throw new AppError(404, "memory_not_found", "Memory item not found.");
  }

  if (input.content && containsSensitiveCredential(input.content)) {
    throw new AppError(
      400,
      "sensitive_credential_rejected",
      "Memories must not contain raw passwords, API keys, or authentication tokens."
    );
  }
  if (input.title && containsSensitiveCredential(input.title)) {
    throw new AppError(
      400,
      "sensitive_credential_rejected",
      "Memory title must not contain raw credentials."
    );
  }

  const updated = await prisma.$transaction(async (tx) => {
    const contentChanged =
      input.content !== undefined && input.content.trim() !== existing.content;

    if (contentChanged) {
      const replacement = await tx.memoryItem.create({
        data: {
          userId: auth.userId,
          workspaceId: auth.workspaceId,
          projectSlug: existing.projectSlug,
          category: existing.category,
          title: input.title?.trim() ?? existing.title,
          content: input.content!.trim(),
          source: "explicit_user_update",
          status: input.status ?? "confirmed",
          sensitivity: existing.sensitivity,
          confidence: 1.0,
          metadataJson: {
            requiresConfirmation: false,
            editedFromId: existing.id,
          },
        },
      });

      await tx.memoryItem.update({
        where: { id: existing.id },
        data: {
          status: "superseded",
          supersededById: replacement.id,
        },
      });

      await tx.memoryEvent.create({
        data: {
          userId: auth.userId,
          workspaceId: auth.workspaceId,
          memoryItemId: replacement.id,
          eventType: "memory_updated_by_user",
          actor: "user",
          detailsJson: { previousMemoryId: existing.id },
        },
      });

      return replacement;
    }

    const prevMeta =
      existing.metadataJson && typeof existing.metadataJson === "object"
        ? (existing.metadataJson as Record<string, unknown>)
        : {};
    const nextMeta = {
      ...prevMeta,
      ...(input.status === "confirmed" ? { requiresConfirmation: false } : {}),
    };

    const item = await tx.memoryItem.update({
      where: { id: existing.id },
      data: {
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        metadataJson: nextMeta as object,
        lastObservedAt: new Date(),
      },
    });

    await tx.memoryEvent.create({
      data: {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        memoryItemId: item.id,
        eventType: "memory_status_updated",
        actor: "user",
        detailsJson: { status: item.status },
      },
    });

    return item;
  });

  return serializeMemoryItem(updated);
}

export async function deleteMemory(
  prisma: PrismaClient,
  auth: AuthContext,
  memoryId: string
): Promise<void> {
  const existing = await prisma.memoryItem.findFirst({
    where: {
      id: memoryId,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      deletedAt: null,
    },
  });

  if (!existing) {
    throw new AppError(404, "memory_not_found", "Memory item not found.");
  }

  await prisma.$transaction(async (tx) => {
    await tx.memoryItem.update({
      where: { id: existing.id },
      data: { deletedAt: new Date() },
    });

    await tx.memoryEvent.create({
      data: {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        memoryItemId: existing.id,
        eventType: "memory_deleted",
        actor: "user",
        detailsJson: { category: existing.category, title: existing.title },
      },
    });
  });
}

export async function getMemorySettings(prisma: PrismaClient, auth: AuthContext) {
  const settings = await prisma.userMemorySettings.upsert({
    where: { userId: auth.userId },
    update: {},
    create: {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      automaticMemoryEnabled: true,
      askBeforeSensitive: true,
      checkInsEnabled: true,
      checkInFrequencyDays: 7,
    },
  });

  return {
    automaticMemoryEnabled: settings.automaticMemoryEnabled,
    askBeforeSensitive: settings.askBeforeSensitive,
    checkInsEnabled: settings.checkInsEnabled,
    checkInFrequencyDays: settings.checkInFrequencyDays,
  };
}

export async function updateMemorySettings(
  prisma: PrismaClient,
  auth: AuthContext,
  input: {
    automaticMemoryEnabled?: boolean;
    askBeforeSensitive?: boolean;
    checkInsEnabled?: boolean;
    checkInFrequencyDays?: number;
  }
) {
  const updated = await prisma.userMemorySettings.upsert({
    where: { userId: auth.userId },
    update: {
      ...(input.automaticMemoryEnabled !== undefined
        ? { automaticMemoryEnabled: input.automaticMemoryEnabled }
        : {}),
      ...(input.askBeforeSensitive !== undefined
        ? { askBeforeSensitive: input.askBeforeSensitive }
        : {}),
      ...(input.checkInsEnabled !== undefined
        ? { checkInsEnabled: input.checkInsEnabled }
        : {}),
      ...(input.checkInFrequencyDays !== undefined
        ? { checkInFrequencyDays: input.checkInFrequencyDays }
        : {}),
    },
    create: {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      automaticMemoryEnabled: input.automaticMemoryEnabled ?? true,
      askBeforeSensitive: input.askBeforeSensitive ?? true,
      checkInsEnabled: input.checkInsEnabled ?? true,
      checkInFrequencyDays: input.checkInFrequencyDays ?? 7,
    },
  });

  return {
    automaticMemoryEnabled: updated.automaticMemoryEnabled,
    askBeforeSensitive: updated.askBeforeSensitive,
    checkInsEnabled: updated.checkInsEnabled,
    checkInFrequencyDays: updated.checkInFrequencyDays,
  };
}
