-- CreateEnum
CREATE TYPE "ProjectStatus" AS ENUM ('active', 'paused', 'completed', 'archived');

-- CreateEnum
CREATE TYPE "ProjectDecisionStatus" AS ENUM ('active', 'superseded', 'revoked');

-- CreateEnum
CREATE TYPE "FileUploadStatus" AS ENUM ('pending_upload', 'uploaded', 'processing', 'processed', 'failed', 'deleting', 'deleted');

-- CreateEnum
CREATE TYPE "FileProcessingStatus" AS ENUM ('queued', 'processing', 'completed', 'failed', 'skipped');

-- AlterTable
ALTER TABLE "conversations" ADD COLUMN     "project_id" UUID;

-- AlterTable
ALTER TABLE "specialist_tasks" ADD COLUMN     "project_id" UUID;

-- AlterTable
ALTER TABLE "workspace_memberships" ADD COLUMN     "permissions_json" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "workspaces" ADD COLUMN     "archived_at" TIMESTAMP(3),
ADD COLUMN     "description" TEXT,
ADD COLUMN     "settings_json" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "type" VARCHAR(32) NOT NULL DEFAULT 'personal';

-- CreateTable
CREATE TABLE "projects" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "owner_user_id" UUID NOT NULL,
    "slug" VARCHAR(120) NOT NULL,
    "name" VARCHAR(160) NOT NULL,
    "description" TEXT,
    "status" "ProjectStatus" NOT NULL DEFAULT 'active',
    "previous_status" "ProjectStatus",
    "instructions" TEXT,
    "archived_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "project_contexts" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "objectives" TEXT,
    "background" TEXT,
    "constraints" TEXT,
    "requirements" TEXT,
    "working_instructions" TEXT,
    "milestones_json" JSONB NOT NULL DEFAULT '[]',
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_by_user_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "project_contexts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "project_decisions" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "decision" TEXT NOT NULL,
    "rationale" TEXT,
    "status" "ProjectDecisionStatus" NOT NULL DEFAULT 'active',
    "superseded_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "project_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspace_files" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "project_id" UUID,
    "specialist_task_id" UUID,
    "original_filename" VARCHAR(255) NOT NULL,
    "sanitized_filename" VARCHAR(255) NOT NULL,
    "mime_type" VARCHAR(120) NOT NULL,
    "detected_mime_type" VARCHAR(120),
    "extension" VARCHAR(20) NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "checksum_sha256" VARCHAR(64),
    "storage_provider" VARCHAR(32) NOT NULL,
    "storage_bucket" VARCHAR(120) NOT NULL,
    "storage_key" VARCHAR(500) NOT NULL,
    "status" "FileUploadStatus" NOT NULL DEFAULT 'pending_upload',
    "processing_status" "FileProcessingStatus" NOT NULL DEFAULT 'queued',
    "extracted_text" TEXT,
    "extracted_summary" TEXT,
    "extracted_metadata_json" JSONB NOT NULL DEFAULT '{}',
    "processing_error" TEXT,
    "upload_expires_at" TIMESTAMP(3),
    "uploaded_at" TIMESTAMP(3),
    "processed_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workspace_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "file_processing_jobs" (
    "id" UUID NOT NULL,
    "file_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "project_id" UUID,
    "idempotency_key" VARCHAR(160) NOT NULL,
    "status" "FileProcessingStatus" NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 3,
    "error_code" VARCHAR(80),
    "error_message" TEXT,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "duration_ms" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "file_processing_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "projects_workspace_id_status_deleted_at_idx" ON "projects"("workspace_id", "status", "deleted_at");

-- CreateIndex
CREATE INDEX "projects_owner_user_id_workspace_id_idx" ON "projects"("owner_user_id", "workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "projects_workspace_id_slug_key" ON "projects"("workspace_id", "slug");

-- CreateIndex
CREATE UNIQUE INDEX "project_contexts_project_id_key" ON "project_contexts"("project_id");

-- CreateIndex
CREATE INDEX "project_decisions_project_id_status_created_at_idx" ON "project_decisions"("project_id", "status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_files_storage_key_key" ON "workspace_files"("storage_key");

-- CreateIndex
CREATE INDEX "workspace_files_workspace_id_user_id_deleted_at_created_at_idx" ON "workspace_files"("workspace_id", "user_id", "deleted_at", "created_at");

-- CreateIndex
CREATE INDEX "workspace_files_workspace_id_project_id_deleted_at_idx" ON "workspace_files"("workspace_id", "project_id", "deleted_at");

-- CreateIndex
CREATE INDEX "workspace_files_status_upload_expires_at_idx" ON "workspace_files"("status", "upload_expires_at");

-- CreateIndex
CREATE INDEX "file_processing_jobs_file_id_created_at_idx" ON "file_processing_jobs"("file_id", "created_at");

-- CreateIndex
CREATE INDEX "file_processing_jobs_workspace_id_user_id_status_idx" ON "file_processing_jobs"("workspace_id", "user_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "file_processing_jobs_file_id_idempotency_key_key" ON "file_processing_jobs"("file_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "conversations_workspace_id_project_id_idx" ON "conversations"("workspace_id", "project_id");

-- CreateIndex
CREATE INDEX "specialist_tasks_workspace_id_project_id_idx" ON "specialist_tasks"("workspace_id", "project_id");

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "specialist_tasks" ADD CONSTRAINT "specialist_tasks_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_contexts" ADD CONSTRAINT "project_contexts_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_contexts" ADD CONSTRAINT "project_contexts_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_contexts" ADD CONSTRAINT "project_contexts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_contexts" ADD CONSTRAINT "project_contexts_updated_by_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_decisions" ADD CONSTRAINT "project_decisions_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_decisions" ADD CONSTRAINT "project_decisions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_decisions" ADD CONSTRAINT "project_decisions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_decisions" ADD CONSTRAINT "project_decisions_superseded_by_id_fkey" FOREIGN KEY ("superseded_by_id") REFERENCES "project_decisions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_files" ADD CONSTRAINT "workspace_files_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_files" ADD CONSTRAINT "workspace_files_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_files" ADD CONSTRAINT "workspace_files_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_files" ADD CONSTRAINT "workspace_files_specialist_task_id_fkey" FOREIGN KEY ("specialist_task_id") REFERENCES "specialist_tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_processing_jobs" ADD CONSTRAINT "file_processing_jobs_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "workspace_files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_processing_jobs" ADD CONSTRAINT "file_processing_jobs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_processing_jobs" ADD CONSTRAINT "file_processing_jobs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_processing_jobs" ADD CONSTRAINT "file_processing_jobs_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;
