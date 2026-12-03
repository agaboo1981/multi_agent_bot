-- CreateEnum
CREATE TYPE "SpecialistTaskStatus" AS ENUM ('queued', 'assigned', 'running', 'waiting_for_approval', 'completed', 'failed', 'cancelled');

-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('pending', 'approved', 'rejected', 'expired', 'cancelled');

-- CreateEnum
CREATE TYPE "ApprovalActionType" AS ENUM ('external_publication', 'send_external_message', 'destructive_file_operation', 'financial_transaction', 'resource_modification', 'sensitive_operation');

-- CreateTable
CREATE TABLE "specialist_tasks" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "conversation_id" UUID,
    "parent_task_id" UUID,
    "project_slug" VARCHAR(120),
    "team_key" VARCHAR(64) NOT NULL,
    "assigned_agent_role" VARCHAR(100) NOT NULL,
    "objective" TEXT NOT NULL,
    "acceptance_criteria_json" JSONB NOT NULL DEFAULT '[]',
    "context_refs_json" JSONB NOT NULL DEFAULT '{}',
    "status" "SpecialistTaskStatus" NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 3,
    "delegation_depth" INTEGER NOT NULL DEFAULT 0,
    "max_delegation_depth" INTEGER NOT NULL DEFAULT 2,
    "timeout_ms" INTEGER NOT NULL DEFAULT 90000,
    "idempotency_key" VARCHAR(120),
    "requires_approval" BOOLEAN NOT NULL DEFAULT false,
    "result_json" JSONB,
    "consolidated_response" TEXT,
    "error_code" VARCHAR(80),
    "error_message" TEXT,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "duration_ms" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "specialist_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "task_approvals" (
    "id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "action_type" "ApprovalActionType" NOT NULL,
    "requested_by_agent" VARCHAR(100) NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "description" TEXT NOT NULL,
    "action_payload_json" JSONB NOT NULL DEFAULT '{}',
    "status" "ApprovalStatus" NOT NULL DEFAULT 'pending',
    "decision_note" TEXT,
    "decided_by_user_id" UUID,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "decided_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "task_approvals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "task_events" (
    "id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "event_type" VARCHAR(64) NOT NULL,
    "actor" VARCHAR(100) NOT NULL,
    "from_status" "SpecialistTaskStatus",
    "to_status" "SpecialistTaskStatus",
    "attempt" INTEGER,
    "duration_ms" INTEGER,
    "details_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "task_output_artifacts" (
    "id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "project_slug" VARCHAR(120),
    "kind" VARCHAR(64) NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "storage_ref" VARCHAR(500) NOT NULL,
    "mime_type" VARCHAR(120) NOT NULL DEFAULT 'text/markdown',
    "size_bytes" INTEGER,
    "checksum" VARCHAR(128),
    "metadata_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_output_artifacts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "specialist_tasks_user_id_workspace_id_status_created_at_idx" ON "specialist_tasks"("user_id", "workspace_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "specialist_tasks_parent_task_id_idx" ON "specialist_tasks"("parent_task_id");

-- CreateIndex
CREATE INDEX "specialist_tasks_conversation_id_idx" ON "specialist_tasks"("conversation_id");

-- CreateIndex
CREATE UNIQUE INDEX "specialist_tasks_user_id_idempotency_key_key" ON "specialist_tasks"("user_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "task_approvals_user_id_workspace_id_status_idx" ON "task_approvals"("user_id", "workspace_id", "status");

-- CreateIndex
CREATE INDEX "task_approvals_task_id_status_idx" ON "task_approvals"("task_id", "status");

-- CreateIndex
CREATE INDEX "task_approvals_expires_at_idx" ON "task_approvals"("expires_at");

-- CreateIndex
CREATE INDEX "task_events_task_id_created_at_idx" ON "task_events"("task_id", "created_at");

-- CreateIndex
CREATE INDEX "task_events_user_id_workspace_id_event_type_idx" ON "task_events"("user_id", "workspace_id", "event_type");

-- CreateIndex
CREATE INDEX "task_output_artifacts_task_id_idx" ON "task_output_artifacts"("task_id");

-- CreateIndex
CREATE INDEX "task_output_artifacts_user_id_workspace_id_project_slug_idx" ON "task_output_artifacts"("user_id", "workspace_id", "project_slug");

-- CreateIndex
CREATE UNIQUE INDEX "task_output_artifacts_task_id_storage_ref_key" ON "task_output_artifacts"("task_id", "storage_ref");

-- AddForeignKey
ALTER TABLE "specialist_tasks" ADD CONSTRAINT "specialist_tasks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "specialist_tasks" ADD CONSTRAINT "specialist_tasks_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "specialist_tasks" ADD CONSTRAINT "specialist_tasks_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "specialist_tasks" ADD CONSTRAINT "specialist_tasks_parent_task_id_fkey" FOREIGN KEY ("parent_task_id") REFERENCES "specialist_tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_approvals" ADD CONSTRAINT "task_approvals_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "specialist_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_approvals" ADD CONSTRAINT "task_approvals_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_approvals" ADD CONSTRAINT "task_approvals_decided_by_user_id_fkey" FOREIGN KEY ("decided_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_approvals" ADD CONSTRAINT "task_approvals_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "specialist_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_output_artifacts" ADD CONSTRAINT "task_output_artifacts_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "specialist_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_output_artifacts" ADD CONSTRAINT "task_output_artifacts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_output_artifacts" ADD CONSTRAINT "task_output_artifacts_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
