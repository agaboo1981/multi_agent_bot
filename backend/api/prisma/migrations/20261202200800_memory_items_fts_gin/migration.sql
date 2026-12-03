-- PostgreSQL Full-Text Search GIN index for memory_items retrieval
CREATE INDEX IF NOT EXISTS "idx_memory_items_fts"
ON "memory_items"
USING GIN (to_tsvector('english', coalesce("title", '') || ' ' || "content"));
