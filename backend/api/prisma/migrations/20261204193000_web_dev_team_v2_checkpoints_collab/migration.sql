-- CreateEnum
CREATE TYPE "CollaborationRecordKind" AS ENUM ('meeting', 'peer_critique', 'decision', 'escalation', 'handover');

-- CreateTable
CREATE TABLE "task_checkpoints" (
    "id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "phase" VARCHAR(64) NOT NULL,
    "step_index" INTEGER NOT NULL DEFAULT 0,
    "state_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "task_checkpoints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "task_collaboration_records" (
    "id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "project_id" UUID,
    "kind" "CollaborationRecordKind" NOT NULL,
    "round" INTEGER NOT NULL DEFAULT 1,
    "participants_json" JSONB NOT NULL DEFAULT '[]',
    "payload_json" JSONB NOT NULL DEFAULT '{}',
    "project_decision_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_collaboration_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "task_checkpoints_task_id_attempt_step_index_key" ON "task_checkpoints"("task_id", "attempt", "step_index");

-- CreateIndex
CREATE INDEX "task_checkpoints_task_id_created_at_idx" ON "task_checkpoints"("task_id", "created_at");

-- CreateIndex
CREATE INDEX "task_collaboration_records_task_id_created_at_idx" ON "task_collaboration_records"("task_id", "created_at");

-- CreateIndex
CREATE INDEX "task_collaboration_records_workspace_id_project_id_kind_idx" ON "task_collaboration_records"("workspace_id", "project_id", "kind");

-- AddForeignKey
ALTER TABLE "task_checkpoints" ADD CONSTRAINT "task_checkpoints_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "specialist_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_checkpoints" ADD CONSTRAINT "task_checkpoints_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_checkpoints" ADD CONSTRAINT "task_checkpoints_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_collaboration_records" ADD CONSTRAINT "task_collaboration_records_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "specialist_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_collaboration_records" ADD CONSTRAINT "task_collaboration_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_collaboration_records" ADD CONSTRAINT "task_collaboration_records_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_collaboration_records" ADD CONSTRAINT "task_collaboration_records_project_decision_id_fkey" FOREIGN KEY ("project_decision_id") REFERENCES "project_decisions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
