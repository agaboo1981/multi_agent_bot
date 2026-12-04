-- CreateEnum
CREATE TYPE "ConnectorCategory" AS ENUM ('native', 'mcp', 'managed');

-- CreateEnum
CREATE TYPE "ConnectorAuthType" AS ENUM ('oauth2', 'api_key', 'bearer_token', 'custom_header', 'none');

-- CreateEnum
CREATE TYPE "ConnectorConnectionStatus" AS ENUM ('pending_auth', 'connected', 'degraded', 'error', 'disconnected', 'revoked');

-- CreateEnum
CREATE TYPE "ConnectorAuthStatus" AS ENUM ('unauthenticated', 'authenticated', 'expired', 'refresh_failed', 'revoked');

-- CreateEnum
CREATE TYPE "ConnectorRiskLevel" AS ENUM ('read_only', 'low_risk_write', 'consequential_write', 'destructive');

-- CreateEnum
CREATE TYPE "ConnectorExecutionStatus" AS ENUM ('pending', 'waiting_for_approval', 'running', 'completed', 'failed', 'cancelled', 'rejected');

-- AlterTable
ALTER TABLE "task_approvals" ADD COLUMN     "arguments_hash" VARCHAR(64),
ADD COLUMN     "connector_connection_id" UUID,
ADD COLUMN     "connector_execution_id" UUID,
ADD COLUMN     "connector_tool_id" UUID,
ALTER COLUMN "task_id" DROP NOT NULL;

-- CreateTable
CREATE TABLE "connector_definitions" (
    "id" UUID NOT NULL,
    "key" VARCHAR(80) NOT NULL,
    "category" "ConnectorCategory" NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" TEXT NOT NULL,
    "auth_types_json" JSONB NOT NULL DEFAULT '[]',
    "default_scopes_json" JSONB NOT NULL DEFAULT '[]',
    "is_enabled" BOOLEAN NOT NULL DEFAULT true,
    "metadata_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "connector_definitions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_connections" (
    "id" UUID NOT NULL,
    "definition_id" UUID NOT NULL,
    "provider_key" VARCHAR(80) NOT NULL,
    "category" "ConnectorCategory" NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "name" VARCHAR(160) NOT NULL,
    "description" TEXT,
    "external_account_id" VARCHAR(160),
    "external_account_label" VARCHAR(200),
    "auth_type" "ConnectorAuthType" NOT NULL,
    "auth_status" "ConnectorAuthStatus" NOT NULL DEFAULT 'unauthenticated',
    "connection_status" "ConnectorConnectionStatus" NOT NULL DEFAULT 'pending_auth',
    "mcp_server_url" VARCHAR(1000),
    "mcp_transport" VARCHAR(32),
    "mcp_protocol_version" VARCHAR(32),
    "mcp_session_id" VARCHAR(256),
    "mcp_capabilities_json" JSONB NOT NULL DEFAULT '{}',
    "config_json" JSONB NOT NULL DEFAULT '{}',
    "scopes_json" JSONB NOT NULL DEFAULT '[]',
    "managed_provider_key" VARCHAR(80),
    "rate_limit_per_minute" INTEGER NOT NULL DEFAULT 30,
    "last_health_check_at" TIMESTAMP(3),
    "last_health_status" VARCHAR(32),
    "last_tool_sync_at" TIMESTAMP(3),
    "last_error_code" VARCHAR(80),
    "last_error_message" TEXT,
    "disconnected_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "connector_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_credentials" (
    "id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "auth_type" "ConnectorAuthType" NOT NULL,
    "encrypted_payload" TEXT NOT NULL,
    "key_version" VARCHAR(16) NOT NULL DEFAULT 'v1',
    "expires_at" TIMESTAMP(3),
    "last_refreshed_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "connector_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_oauth_states" (
    "id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "provider_key" VARCHAR(80) NOT NULL,
    "state_hash" VARCHAR(64) NOT NULL,
    "code_verifier_encrypted" TEXT,
    "redirect_uri" VARCHAR(500) NOT NULL,
    "scopes_json" JSONB NOT NULL DEFAULT '[]',
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connector_oauth_states_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_tools" (
    "id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "internal_tool_id" VARCHAR(180) NOT NULL,
    "provider_tool_name" VARCHAR(140) NOT NULL,
    "name" VARCHAR(160) NOT NULL,
    "description" TEXT NOT NULL,
    "input_schema_json" JSONB NOT NULL DEFAULT '{}',
    "schema_hash" VARCHAR(64) NOT NULL,
    "schema_changed_at" TIMESTAMP(3),
    "risk_level" "ConnectorRiskLevel" NOT NULL DEFAULT 'consequential_write',
    "required_permissions_json" JSONB NOT NULL DEFAULT '[]',
    "requires_approval_override" BOOLEAN,
    "is_enabled" BOOLEAN NOT NULL DEFAULT false,
    "is_available" BOOLEAN NOT NULL DEFAULT true,
    "is_idempotent" BOOLEAN NOT NULL DEFAULT false,
    "is_untrusted_metadata" BOOLEAN NOT NULL DEFAULT true,
    "metadata_warnings_json" JSONB NOT NULL DEFAULT '[]',
    "last_discovered_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "connector_tools_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_tool_permissions" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "tool_id" UUID,
    "agent_role" VARCHAR(100),
    "specialist_task_id" UUID,
    "effect" VARCHAR(16) NOT NULL DEFAULT 'allow',
    "access_mode" VARCHAR(16) NOT NULL DEFAULT 'read_only',
    "require_approval" BOOLEAN,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "connector_tool_permissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_tool_executions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "tool_id" UUID NOT NULL,
    "specialist_task_id" UUID,
    "conversation_id" UUID,
    "requested_by_agent" VARCHAR(100) NOT NULL,
    "internal_tool_id" VARCHAR(180) NOT NULL,
    "idempotency_key" VARCHAR(160),
    "arguments_hash" VARCHAR(64) NOT NULL,
    "redacted_input_json" JSONB NOT NULL DEFAULT '{}',
    "status" "ConnectorExecutionStatus" NOT NULL DEFAULT 'pending',
    "risk_level" "ConnectorRiskLevel" NOT NULL,
    "approval_id" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "provider_calls" INTEGER NOT NULL DEFAULT 0,
    "duration_ms" INTEGER,
    "result_json" JSONB,
    "result_truncated" BOOLEAN NOT NULL DEFAULT false,
    "error_code" VARCHAR(80),
    "error_message" TEXT,
    "provider_cost_micro_usd" INTEGER,
    "billed_units" INTEGER NOT NULL DEFAULT 0,
    "usage_reservation_id" UUID,
    "cancelled_at" TIMESTAMP(3),
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "connector_tool_executions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "connector_definitions_key_key" ON "connector_definitions"("key");

-- CreateIndex
CREATE INDEX "connector_definitions_category_is_enabled_idx" ON "connector_definitions"("category", "is_enabled");

-- CreateIndex
CREATE INDEX "connector_connections_user_id_workspace_id_provider_key_idx" ON "connector_connections"("user_id", "workspace_id", "provider_key");

-- CreateIndex
CREATE INDEX "connector_connections_workspace_id_connection_status_idx" ON "connector_connections"("workspace_id", "connection_status");

-- CreateIndex
CREATE UNIQUE INDEX "connector_credentials_connection_id_key" ON "connector_credentials"("connection_id");

-- CreateIndex
CREATE INDEX "connector_credentials_user_id_workspace_id_idx" ON "connector_credentials"("user_id", "workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "connector_oauth_states_state_hash_key" ON "connector_oauth_states"("state_hash");

-- CreateIndex
CREATE INDEX "connector_oauth_states_connection_id_expires_at_idx" ON "connector_oauth_states"("connection_id", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "connector_tools_internal_tool_id_key" ON "connector_tools"("internal_tool_id");

-- CreateIndex
CREATE INDEX "connector_tools_workspace_id_is_enabled_is_available_idx" ON "connector_tools"("workspace_id", "is_enabled", "is_available");

-- CreateIndex
CREATE UNIQUE INDEX "connector_tools_connection_id_provider_tool_name_key" ON "connector_tools"("connection_id", "provider_tool_name");

-- CreateIndex
CREATE INDEX "connector_tool_permissions_user_id_workspace_id_connection__idx" ON "connector_tool_permissions"("user_id", "workspace_id", "connection_id", "revoked_at");

-- CreateIndex
CREATE INDEX "connector_tool_permissions_tool_id_agent_role_revoked_at_idx" ON "connector_tool_permissions"("tool_id", "agent_role", "revoked_at");

-- CreateIndex
CREATE INDEX "connector_tool_permissions_specialist_task_id_revoked_at_idx" ON "connector_tool_permissions"("specialist_task_id", "revoked_at");

-- CreateIndex
CREATE INDEX "connector_tool_executions_user_id_workspace_id_created_at_idx" ON "connector_tool_executions"("user_id", "workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "connector_tool_executions_connection_id_created_at_idx" ON "connector_tool_executions"("connection_id", "created_at");

-- CreateIndex
CREATE INDEX "connector_tool_executions_tool_id_arguments_hash_status_idx" ON "connector_tool_executions"("tool_id", "arguments_hash", "status");

-- CreateIndex
CREATE INDEX "connector_tool_executions_specialist_task_id_idx" ON "connector_tool_executions"("specialist_task_id");

-- CreateIndex
CREATE UNIQUE INDEX "connector_tool_executions_user_id_idempotency_key_key" ON "connector_tool_executions"("user_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "task_approvals_user_id_workspace_id_connector_tool_id_argum_idx" ON "task_approvals"("user_id", "workspace_id", "connector_tool_id", "arguments_hash", "status");

-- AddForeignKey
ALTER TABLE "task_approvals" ADD CONSTRAINT "task_approvals_connector_connection_id_fkey" FOREIGN KEY ("connector_connection_id") REFERENCES "connector_connections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_approvals" ADD CONSTRAINT "task_approvals_connector_tool_id_fkey" FOREIGN KEY ("connector_tool_id") REFERENCES "connector_tools"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_connections" ADD CONSTRAINT "connector_connections_definition_id_fkey" FOREIGN KEY ("definition_id") REFERENCES "connector_definitions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_connections" ADD CONSTRAINT "connector_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_connections" ADD CONSTRAINT "connector_connections_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_credentials" ADD CONSTRAINT "connector_credentials_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "connector_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_credentials" ADD CONSTRAINT "connector_credentials_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_credentials" ADD CONSTRAINT "connector_credentials_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_oauth_states" ADD CONSTRAINT "connector_oauth_states_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "connector_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_oauth_states" ADD CONSTRAINT "connector_oauth_states_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_oauth_states" ADD CONSTRAINT "connector_oauth_states_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tools" ADD CONSTRAINT "connector_tools_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "connector_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tools" ADD CONSTRAINT "connector_tools_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tool_permissions" ADD CONSTRAINT "connector_tool_permissions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tool_permissions" ADD CONSTRAINT "connector_tool_permissions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tool_permissions" ADD CONSTRAINT "connector_tool_permissions_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "connector_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tool_permissions" ADD CONSTRAINT "connector_tool_permissions_tool_id_fkey" FOREIGN KEY ("tool_id") REFERENCES "connector_tools"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tool_permissions" ADD CONSTRAINT "connector_tool_permissions_specialist_task_id_fkey" FOREIGN KEY ("specialist_task_id") REFERENCES "specialist_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tool_executions" ADD CONSTRAINT "connector_tool_executions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tool_executions" ADD CONSTRAINT "connector_tool_executions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tool_executions" ADD CONSTRAINT "connector_tool_executions_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "connector_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tool_executions" ADD CONSTRAINT "connector_tool_executions_tool_id_fkey" FOREIGN KEY ("tool_id") REFERENCES "connector_tools"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tool_executions" ADD CONSTRAINT "connector_tool_executions_specialist_task_id_fkey" FOREIGN KEY ("specialist_task_id") REFERENCES "specialist_tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tool_executions" ADD CONSTRAINT "connector_tool_executions_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tool_executions" ADD CONSTRAINT "connector_tool_executions_approval_id_fkey" FOREIGN KEY ("approval_id") REFERENCES "task_approvals"("id") ON DELETE SET NULL ON UPDATE CASCADE;
