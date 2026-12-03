"use client";

import { useEffect, useState } from "react";
import { Check, Pencil, Search, Trash2, X } from "lucide-react";
import { useSession } from "@/components/app/SessionProvider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ApiError } from "@/lib/api/client";
import {
  deleteMemory,
  getMemorySettings,
  listMemories,
  updateMemory,
  updateMemorySettings,
  type MemoryCategory,
  type MemoryItemDTO,
  type MemorySettingsDTO,
} from "@/lib/api/memories";

const CATEGORY_OPTIONS: Array<{ value: "all" | MemoryCategory; label: string }> = [
  { value: "all", label: "All" },
  { value: "profile", label: "Profile" },
  { value: "episodic", label: "Episodic" },
  { value: "working_context", label: "Working context" },
];

export default function TwinMemoryPage() {
  const { session, getToken } = useSession();

  const [category, setCategory] = useState<"all" | MemoryCategory>("all");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<MemoryItemDTO[]>([]);
  const [settings, setSettings] = useState<MemorySettingsDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    const workspaceId = session.workspace.id;

    Promise.all([
      listMemories(
        getToken,
        {
          ...(category !== "all" ? { category } : {}),
          ...(query.trim() ? { q: query.trim() } : {}),
        },
        workspaceId
      ),
      getMemorySettings(getToken, workspaceId),
    ])
      .then(([mems, cfg]) => {
        if (cancelled) return;
        setItems(mems);
        setSettings(cfg);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof ApiError ? err.message : "Failed loading memories.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [session, getToken, category, query]);

  async function handleSaveEdit(id: string) {
    if (!session || !editDraft.trim()) return;
    setBusyId(id);
    try {
      const updated = await updateMemory(
        getToken,
        id,
        { content: editDraft.trim(), status: "confirmed" },
        session.workspace.id
      );
      setItems((prev) => prev.map((m) => (m.id === id ? updated : m)));
      setEditingId(null);
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleDisputed(item: MemoryItemDTO) {
    if (!session) return;
    setBusyId(item.id);
    try {
      const nextStatus = item.status === "disputed" ? "confirmed" : "disputed";
      const updated = await updateMemory(
        getToken,
        item.id,
        { status: nextStatus },
        session.workspace.id
      );
      setItems((prev) => prev.map((m) => (m.id === item.id ? updated : m)));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(id: string) {
    if (!session) return;
    setBusyId(id);
    try {
      await deleteMemory(getToken, id, session.workspace.id);
      setItems((prev) => prev.filter((m) => m.id !== id));
    } finally {
      setBusyId(null);
    }
  }

  async function handlePatchSettings(patch: Partial<MemorySettingsDTO>) {
    if (!session || !settings) return;
    setSavingSettings(true);
    try {
      const updated = await updateMemorySettings(
        getToken,
        patch,
        session.workspace.id
      );
      setSettings(updated);
    } finally {
      setSavingSettings(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-[var(--max-width)] px-[var(--gutter)] pb-16 pt-8 md:pt-12">
      <div className="flex flex-col justify-between gap-4 border-b border-border pb-6 sm:flex-row sm:items-end">
        <div>
          <span className="font-mono text-[0.75rem] uppercase tracking-[0.14em] text-aurora-sage">
            MEMORY CONTROL
          </span>
          <h1 className="mt-2 font-display text-[1.75rem] font-semibold tracking-tight text-foreground">
            Twin Memory & Privacy
          </h1>
          <p className="mt-1.5 max-w-[54ch] text-[0.95rem] text-muted-foreground">
            Inspect, edit, dispute, or delete what your Twin remembers from conversations, and control how new memories are captured.
          </p>
        </div>
      </div>

      {/* Privacy & Check-in Settings */}
      {settings && (
        <section
          aria-label="Memory settings"
          className="mt-8 rounded-2xl border border-border-strong bg-surface-2 p-6"
        >
          <div className="flex items-center justify-between gap-3">
            <h2 className="font-display text-lg font-semibold text-foreground">
              Capture & Check-in Controls
            </h2>
            {savingSettings && (
              <span className="font-mono text-xs text-aurora-sage">SAVING…</span>
            )}
          </div>

          <div className="mt-5 grid gap-4 md:grid-cols-2">
            <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-border bg-surface-1 p-4">
              <div>
                <p className="text-sm font-medium text-foreground">Automatic conversation memory</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Extract preferences, decisions, and active context from Twin replies.
                </p>
              </div>
              <input
                type="checkbox"
                checked={settings.automaticMemoryEnabled}
                onChange={(e) =>
                  void handlePatchSettings({ automaticMemoryEnabled: e.target.checked })
                }
                className="mt-1 size-5 accent-aurora-forest"
              />
            </label>

            <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-border bg-surface-1 p-4">
              <div>
                <p className="text-sm font-medium text-foreground">Ask before sensitive items</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Hold high-sensitivity health or financial notes until confirmed.
                </p>
              </div>
              <input
                type="checkbox"
                checked={settings.askBeforeSensitive}
                onChange={(e) =>
                  void handlePatchSettings({ askBeforeSensitive: e.target.checked })
                }
                className="mt-1 size-5 accent-aurora-forest"
              />
            </label>

            <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-border bg-surface-1 p-4">
              <div>
                <p className="text-sm font-medium text-foreground">Periodic Twin check-ins</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Allow Noa to surface inferred or stale facts for quick review.
                </p>
              </div>
              <input
                type="checkbox"
                checked={settings.checkInsEnabled}
                onChange={(e) =>
                  void handlePatchSettings({ checkInsEnabled: e.target.checked })
                }
                className="mt-1 size-5 accent-aurora-forest"
              />
            </label>

            <div className="flex items-center justify-between gap-4 rounded-xl border border-border bg-surface-1 p-4">
              <div>
                <Label htmlFor="checkin-days" className="text-sm font-medium text-foreground">
                  Check-in cadence (days)
                </Label>
                <p className="mt-1 text-xs text-muted-foreground">Allowed range: 1–90 days.</p>
              </div>
              <Input
                id="checkin-days"
                type="number"
                min={1}
                max={90}
                value={settings.checkInFrequencyDays}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  if (Number.isInteger(val) && val >= 1 && val <= 90) {
                    void handlePatchSettings({ checkInFrequencyDays: val });
                  }
                }}
                className="h-10 w-24 text-center font-mono"
              />
            </div>
          </div>
        </section>
      )}

      {/* Search & Category Filter */}
      <div className="mt-10 flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Memory category filter">
          {CATEGORY_OPTIONS.map((opt) => {
            const active = category === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() => setCategory(opt.value)}
                className={`min-h-10 cursor-pointer rounded-full border px-4 text-sm font-medium transition-colors ${
                  active
                    ? "border-border-strong bg-surface-2 text-foreground"
                    : "border-border bg-surface-1 text-muted-foreground hover:text-foreground"
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <div className="relative w-full sm:w-72">
          <Search
            className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-subtle-foreground"
            aria-hidden="true"
          />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search memories…"
            aria-label="Search memories"
            className="h-10 pl-10 text-sm"
          />
        </div>
      </div>

      {error && (
        <p role="alert" className="mt-6 text-sm text-destructive">
          {error}
        </p>
      )}

      {/* Memory Items List */}
      <div className="mt-6 space-y-3">
        {loading ? (
          <p className="py-12 text-sm text-muted-foreground">Loading memories…</p>
        ) : items.length === 0 ? (
          <div className="rounded-2xl border border-border bg-surface-1 p-8 text-center">
            <p className="text-base font-medium text-foreground">No memories stored yet</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Memories extracted from your Twin conversations will appear here.
            </p>
          </div>
        ) : (
          items.map((item) => {
            const isEditing = editingId === item.id;
            const busy = busyId === item.id;
            return (
              <article
                key={item.id}
                className="rounded-2xl border border-border bg-surface-2 p-5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-full border border-border bg-surface-1 px-2.5 py-0.5 font-mono text-[0.6875rem] uppercase tracking-wider text-aurora-sage">
                      {item.category.replace(/_/g, " ")}
                    </span>
                    {item.title && (
                      <span className="font-mono text-xs text-foreground">{item.title}</span>
                    )}
                    <span className="font-mono text-[0.6875rem] text-subtle-foreground">
                      {item.status} · {item.sensitivity}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {!isEditing && (
                      <>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={busy}
                          onClick={() => {
                            setEditingId(item.id);
                            setEditDraft(item.content);
                          }}
                        >
                          <Pencil className="size-3.5" aria-hidden="true" />
                          Edit
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={busy}
                          onClick={() => void handleToggleDisputed(item)}
                        >
                          {item.status === "disputed" ? "Confirm" : "Dispute"}
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          size="xs"
                          disabled={busy}
                          onClick={() => void handleDelete(item.id)}
                          aria-label={`Delete memory ${item.title || item.id}`}
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                          Delete
                        </Button>
                      </>
                    )}
                  </div>
                </div>

                {isEditing ? (
                  <div className="mt-4 space-y-3">
                    <Textarea
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      className="min-h-[5rem] text-sm"
                    />
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy || !editDraft.trim()}
                        onClick={() => void handleSaveEdit(item.id)}
                      >
                        <Check className="size-3.5" aria-hidden="true" />
                        Save
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setEditingId(null)}
                      >
                        <X className="size-3.5" aria-hidden="true" />
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p className="mt-3 text-[0.95rem] leading-relaxed text-foreground">
                    {item.content}
                  </p>
                )}
              </article>
            );
          })
        )}
      </div>
    </div>
  );
}
