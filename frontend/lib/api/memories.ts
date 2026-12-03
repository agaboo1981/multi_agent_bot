import { apiFetch, type TokenGetter } from "@/lib/api/client";
import type { FactSource, FactStatus, SensitivityLevel } from "@/lib/api/milestone";

export type MemoryCategory = "profile" | "episodic" | "working_context";

export interface MemoryItemDTO {
  id: string;
  category: MemoryCategory;
  projectSlug: string | null;
  title: string | null;
  content: string;
  source: FactSource;
  status: FactStatus;
  sensitivity: SensitivityLevel;
  confidence: number | null;
  supersededById: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  lastObservedAt: string;
}

export interface MemorySettingsDTO {
  automaticMemoryEnabled: boolean;
  askBeforeSensitive: boolean;
  checkInsEnabled: boolean;
  checkInFrequencyDays: number;
}

export async function listMemories(
  getToken: TokenGetter,
  options: { q?: string; category?: MemoryCategory; limit?: number } = {},
  workspaceId?: string
): Promise<MemoryItemDTO[]> {
  const params = new URLSearchParams();
  if (options.q) params.set("q", options.q);
  if (options.category) params.set("category", options.category);
  if (options.limit) params.set("limit", String(options.limit));
  const qs = params.toString();
  const res = await apiFetch<{ items: MemoryItemDTO[] }>(
    getToken,
    `/api/v1/memories${qs ? `?${qs}` : ""}`,
    { workspaceId }
  );
  return res.items;
}

export async function updateMemory(
  getToken: TokenGetter,
  id: string,
  patch: { content?: string; title?: string; status?: "confirmed" | "disputed" },
  workspaceId?: string
): Promise<MemoryItemDTO> {
  const res = await apiFetch<{ item: MemoryItemDTO }>(
    getToken,
    `/api/v1/memories/${id}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
      workspaceId,
    }
  );
  return res.item;
}

export async function deleteMemory(
  getToken: TokenGetter,
  id: string,
  workspaceId?: string
): Promise<void> {
  await apiFetch<{ deleted: boolean; id: string }>(
    getToken,
    `/api/v1/memories/${id}`,
    { method: "DELETE", workspaceId }
  );
}

export async function getMemorySettings(
  getToken: TokenGetter,
  workspaceId?: string
): Promise<MemorySettingsDTO> {
  const res = await apiFetch<{ settings: MemorySettingsDTO }>(
    getToken,
    "/api/v1/memories/settings",
    { workspaceId }
  );
  return res.settings;
}

export async function updateMemorySettings(
  getToken: TokenGetter,
  patch: Partial<MemorySettingsDTO>,
  workspaceId?: string
): Promise<MemorySettingsDTO> {
  const res = await apiFetch<{ settings: MemorySettingsDTO }>(
    getToken,
    "/api/v1/memories/settings",
    {
      method: "PATCH",
      body: JSON.stringify(patch),
      workspaceId,
    }
  );
  return res.settings;
}
