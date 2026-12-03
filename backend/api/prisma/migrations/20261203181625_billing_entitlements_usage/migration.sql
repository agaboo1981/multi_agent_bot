-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('pending', 'active', 'past_due', 'cancelled', 'expired', 'suspended');

-- CreateEnum
CREATE TYPE "RolloverPolicy" AS ENUM ('none', 'capped', 'full');

-- CreateEnum
CREATE TYPE "UsageResourceType" AS ENUM ('ai_tokens', 'ai_request', 'specialist_execution', 'task_duration', 'tool_call', 'file_storage');

-- CreateEnum
CREATE TYPE "UsageCostSource" AS ENUM ('provider_reported', 'configured_rate', 'unpriced');

-- CreateEnum
CREATE TYPE "CreditEntryType" AS ENUM ('top_up', 'bonus_grant', 'usage_debit', 'adjustment', 'refund', 'reversal', 'expiration');

-- CreateEnum
CREATE TYPE "CreditEntryStatus" AS ENUM ('pending', 'posted', 'voided');

-- CreateEnum
CREATE TYPE "ReservationStatus" AS ENUM ('active', 'settled', 'released', 'expired');

-- CreateEnum
CREATE TYPE "PaymentPurpose" AS ENUM ('subscription', 'top_up');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('initiated', 'pending', 'succeeded', 'failed', 'cancelled', 'refunded');

-- CreateEnum
CREATE TYPE "WebhookEventStatus" AS ENUM ('received', 'processed', 'ignored', 'failed');

-- CreateTable
CREATE TABLE "billing_plans" (
    "id" UUID NOT NULL,
    "code" VARCHAR(64) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" TEXT,
    "tier" INTEGER NOT NULL DEFAULT 0,
    "currency" VARCHAR(8) NOT NULL DEFAULT 'NGN',
    "monthly_price_minor" INTEGER,
    "billing_interval_days" INTEGER NOT NULL DEFAULT 30,
    "pricing_configured" BOOLEAN NOT NULL DEFAULT false,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "metadata_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "billing_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plan_entitlements" (
    "id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "weekly_usage_allowance_units" INTEGER NOT NULL,
    "daily_usage_cap_units" INTEGER NOT NULL,
    "weekly_specialist_task_limit" INTEGER NOT NULL,
    "max_concurrent_tasks" INTEGER NOT NULL,
    "max_file_storage_bytes" BIGINT NOT NULL,
    "max_execution_time_ms" INTEGER NOT NULL,
    "max_request_cost_units" INTEGER NOT NULL,
    "max_task_cost_units" INTEGER NOT NULL,
    "allowed_teams_json" JSONB NOT NULL DEFAULT '[]',
    "allowed_model_providers_json" JSONB NOT NULL DEFAULT '[]',
    "max_model_cost_tier" INTEGER NOT NULL DEFAULT 1,
    "rollover_policy" "RolloverPolicy" NOT NULL DEFAULT 'none',
    "rollover_cap_units" INTEGER NOT NULL DEFAULT 0,
    "grace_period_days" INTEGER NOT NULL DEFAULT 3,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "plan_entitlements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscriptions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'pending',
    "rolling_anchor_at" TIMESTAMP(3) NOT NULL,
    "current_period_start" TIMESTAMP(3) NOT NULL,
    "current_period_end" TIMESTAMP(3) NOT NULL,
    "cancel_at_period_end" BOOLEAN NOT NULL DEFAULT false,
    "cancelled_at" TIMESTAMP(3),
    "grace_period_ends_at" TIMESTAMP(3),
    "suspended_at" TIMESTAMP(3),
    "expired_at" TIMESTAMP(3),
    "payment_provider" VARCHAR(40),
    "provider_subscription_ref" VARCHAR(160),
    "metadata_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_events" (
    "id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "event_type" VARCHAR(64) NOT NULL,
    "from_status" "SubscriptionStatus",
    "to_status" "SubscriptionStatus",
    "from_plan_id" UUID,
    "to_plan_id" UUID,
    "actor" VARCHAR(80) NOT NULL,
    "reason" TEXT,
    "metadata_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "allowance_periods" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "subscription_id" UUID,
    "anchor_key" VARCHAR(100) NOT NULL,
    "anchor_at" TIMESTAMP(3) NOT NULL,
    "period_index" INTEGER NOT NULL,
    "period_start" TIMESTAMP(3) NOT NULL,
    "period_end" TIMESTAMP(3) NOT NULL,
    "granted_units" INTEGER NOT NULL,
    "rollover_units" INTEGER NOT NULL DEFAULT 0,
    "used_units" INTEGER NOT NULL DEFAULT 0,
    "reserved_units" INTEGER NOT NULL DEFAULT 0,
    "tasks_limit" INTEGER NOT NULL,
    "tasks_used" INTEGER NOT NULL DEFAULT 0,
    "status" VARCHAR(24) NOT NULL DEFAULT 'active',
    "closed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "allowance_periods_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "top_up_packages" (
    "id" UUID NOT NULL,
    "code" VARCHAR(64) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" TEXT,
    "credit_units" INTEGER NOT NULL,
    "currency" VARCHAR(8) NOT NULL DEFAULT 'NGN',
    "price_minor" INTEGER,
    "pricing_configured" BOOLEAN NOT NULL DEFAULT false,
    "expiry_days" INTEGER,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "metadata_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "top_up_packages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "credit_accounts" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "cached_balance_units" INTEGER NOT NULL DEFAULT 0,
    "cached_reserved_units" INTEGER NOT NULL DEFAULT 0,
    "last_reconciled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "credit_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "credit_ledger_entries" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "entry_type" "CreditEntryType" NOT NULL,
    "status" "CreditEntryStatus" NOT NULL DEFAULT 'posted',
    "amount_units" INTEGER NOT NULL,
    "balance_after_units" INTEGER,
    "idempotency_key" VARCHAR(160) NOT NULL,
    "reference_type" VARCHAR(64),
    "reference_id" VARCHAR(160),
    "description" VARCHAR(300),
    "expires_at" TIMESTAMP(3),
    "metadata_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "credit_ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_reservations" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "allowance_period_id" UUID,
    "credit_account_id" UUID,
    "reference_type" VARCHAR(64) NOT NULL,
    "reference_id" VARCHAR(160),
    "idempotency_key" VARCHAR(160) NOT NULL,
    "status" "ReservationStatus" NOT NULL DEFAULT 'active',
    "reserved_total_units" INTEGER NOT NULL,
    "reserved_allowance_units" INTEGER NOT NULL DEFAULT 0,
    "reserved_prepaid_units" INTEGER NOT NULL DEFAULT 0,
    "settled_total_units" INTEGER,
    "settled_allowance_units" INTEGER,
    "settled_prepaid_units" INTEGER,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "settled_at" TIMESTAMP(3),
    "released_at" TIMESTAMP(3),
    "metadata_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "usage_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_records" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "allowance_period_id" UUID,
    "credit_account_id" UUID,
    "reservation_id" UUID,
    "conversation_id" UUID,
    "specialist_task_id" UUID,
    "resource_type" "UsageResourceType" NOT NULL,
    "quantity" BIGINT NOT NULL,
    "unit" VARCHAR(32) NOT NULL,
    "billed_units" INTEGER NOT NULL,
    "allowance_units_used" INTEGER NOT NULL DEFAULT 0,
    "prepaid_units_used" INTEGER NOT NULL DEFAULT 0,
    "provider" VARCHAR(64),
    "model" VARCHAR(120),
    "prompt_tokens" INTEGER,
    "completion_tokens" INTEGER,
    "total_tokens" INTEGER,
    "cost_source" "UsageCostSource" NOT NULL DEFAULT 'unpriced',
    "estimated_cost_micro_usd" INTEGER,
    "actual_cost_micro_usd" INTEGER,
    "idempotency_key" VARCHAR(180),
    "metadata_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_transactions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "purpose" "PaymentPurpose" NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'initiated',
    "provider" VARCHAR(40) NOT NULL,
    "reference" VARCHAR(160) NOT NULL,
    "provider_transaction_id" VARCHAR(160),
    "idempotency_key" VARCHAR(160),
    "plan_id" UUID,
    "top_up_package_id" UUID,
    "subscription_id" UUID,
    "credit_account_id" UUID,
    "amount_minor" INTEGER NOT NULL,
    "currency" VARCHAR(8) NOT NULL,
    "authorization_url" VARCHAR(1000),
    "failure_reason" TEXT,
    "verified_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "metadata_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_webhook_events" (
    "id" UUID NOT NULL,
    "provider" VARCHAR(40) NOT NULL,
    "provider_event_id" VARCHAR(180) NOT NULL,
    "event_type" VARCHAR(120) NOT NULL,
    "reference" VARCHAR(160),
    "payment_transaction_id" UUID,
    "status" "WebhookEventStatus" NOT NULL DEFAULT 'received',
    "payload_hash" VARCHAR(128) NOT NULL,
    "payload_json" JSONB NOT NULL,
    "error_message" TEXT,
    "processed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "billing_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "model_pricing_rates" (
    "id" UUID NOT NULL,
    "provider" VARCHAR(64) NOT NULL,
    "model" VARCHAR(120) NOT NULL,
    "cost_tier" INTEGER NOT NULL DEFAULT 1,
    "input_micro_usd_per_1k_tokens" INTEGER NOT NULL,
    "output_micro_usd_per_1k_tokens" INTEGER NOT NULL,
    "request_micro_usd" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "effective_from" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "effective_to" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "model_pricing_rates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "billing_plans_code_key" ON "billing_plans"("code");

-- CreateIndex
CREATE INDEX "billing_plans_is_active_is_default_idx" ON "billing_plans"("is_active", "is_default");

-- CreateIndex
CREATE UNIQUE INDEX "plan_entitlements_plan_id_key" ON "plan_entitlements"("plan_id");

-- CreateIndex
CREATE INDEX "subscriptions_status_current_period_end_idx" ON "subscriptions"("status", "current_period_end");

-- CreateIndex
CREATE INDEX "subscriptions_status_grace_period_ends_at_idx" ON "subscriptions"("status", "grace_period_ends_at");

-- CreateIndex
CREATE UNIQUE INDEX "subscriptions_user_id_workspace_id_key" ON "subscriptions"("user_id", "workspace_id");

-- CreateIndex
CREATE INDEX "subscription_events_subscription_id_created_at_idx" ON "subscription_events"("subscription_id", "created_at");

-- CreateIndex
CREATE INDEX "subscription_events_user_id_workspace_id_created_at_idx" ON "subscription_events"("user_id", "workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "allowance_periods_user_id_workspace_id_status_period_end_idx" ON "allowance_periods"("user_id", "workspace_id", "status", "period_end");

-- CreateIndex
CREATE INDEX "allowance_periods_status_period_end_idx" ON "allowance_periods"("status", "period_end");

-- CreateIndex
CREATE UNIQUE INDEX "allowance_periods_user_id_workspace_id_anchor_key_period_in_key" ON "allowance_periods"("user_id", "workspace_id", "anchor_key", "period_index");

-- CreateIndex
CREATE UNIQUE INDEX "top_up_packages_code_key" ON "top_up_packages"("code");

-- CreateIndex
CREATE INDEX "top_up_packages_is_active_idx" ON "top_up_packages"("is_active");

-- CreateIndex
CREATE UNIQUE INDEX "credit_accounts_user_id_workspace_id_key" ON "credit_accounts"("user_id", "workspace_id");

-- CreateIndex
CREATE INDEX "credit_ledger_entries_account_id_status_created_at_idx" ON "credit_ledger_entries"("account_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "credit_ledger_entries_user_id_workspace_id_created_at_idx" ON "credit_ledger_entries"("user_id", "workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "credit_ledger_entries_entry_type_status_expires_at_idx" ON "credit_ledger_entries"("entry_type", "status", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "credit_ledger_entries_account_id_idempotency_key_key" ON "credit_ledger_entries"("account_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "usage_reservations_user_id_workspace_id_status_idx" ON "usage_reservations"("user_id", "workspace_id", "status");

-- CreateIndex
CREATE INDEX "usage_reservations_reference_type_reference_id_status_idx" ON "usage_reservations"("reference_type", "reference_id", "status");

-- CreateIndex
CREATE INDEX "usage_reservations_status_expires_at_idx" ON "usage_reservations"("status", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "usage_reservations_user_id_idempotency_key_key" ON "usage_reservations"("user_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "usage_records_user_id_workspace_id_created_at_idx" ON "usage_records"("user_id", "workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "usage_records_user_id_workspace_id_resource_type_created_at_idx" ON "usage_records"("user_id", "workspace_id", "resource_type", "created_at");

-- CreateIndex
CREATE INDEX "usage_records_specialist_task_id_idx" ON "usage_records"("specialist_task_id");

-- CreateIndex
CREATE INDEX "usage_records_conversation_id_idx" ON "usage_records"("conversation_id");

-- CreateIndex
CREATE UNIQUE INDEX "usage_records_user_id_idempotency_key_key" ON "usage_records"("user_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "payment_transactions_reference_key" ON "payment_transactions"("reference");

-- CreateIndex
CREATE INDEX "payment_transactions_user_id_workspace_id_created_at_idx" ON "payment_transactions"("user_id", "workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "payment_transactions_provider_status_idx" ON "payment_transactions"("provider", "status");

-- CreateIndex
CREATE UNIQUE INDEX "payment_transactions_user_id_idempotency_key_key" ON "payment_transactions"("user_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "billing_webhook_events_provider_reference_idx" ON "billing_webhook_events"("provider", "reference");

-- CreateIndex
CREATE INDEX "billing_webhook_events_status_created_at_idx" ON "billing_webhook_events"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "billing_webhook_events_provider_provider_event_id_key" ON "billing_webhook_events"("provider", "provider_event_id");

-- CreateIndex
CREATE INDEX "model_pricing_rates_provider_model_is_active_idx" ON "model_pricing_rates"("provider", "model", "is_active");

-- CreateIndex
CREATE UNIQUE INDEX "model_pricing_rates_provider_model_effective_from_key" ON "model_pricing_rates"("provider", "model", "effective_from");

-- AddForeignKey
ALTER TABLE "plan_entitlements" ADD CONSTRAINT "plan_entitlements_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "billing_plans"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "billing_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_events" ADD CONSTRAINT "subscription_events_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_events" ADD CONSTRAINT "subscription_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_events" ADD CONSTRAINT "subscription_events_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "allowance_periods" ADD CONSTRAINT "allowance_periods_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "allowance_periods" ADD CONSTRAINT "allowance_periods_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "allowance_periods" ADD CONSTRAINT "allowance_periods_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "billing_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "allowance_periods" ADD CONSTRAINT "allowance_periods_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_accounts" ADD CONSTRAINT "credit_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_accounts" ADD CONSTRAINT "credit_accounts_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_ledger_entries" ADD CONSTRAINT "credit_ledger_entries_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "credit_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_ledger_entries" ADD CONSTRAINT "credit_ledger_entries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_ledger_entries" ADD CONSTRAINT "credit_ledger_entries_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_reservations" ADD CONSTRAINT "usage_reservations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_reservations" ADD CONSTRAINT "usage_reservations_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_reservations" ADD CONSTRAINT "usage_reservations_allowance_period_id_fkey" FOREIGN KEY ("allowance_period_id") REFERENCES "allowance_periods"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_reservations" ADD CONSTRAINT "usage_reservations_credit_account_id_fkey" FOREIGN KEY ("credit_account_id") REFERENCES "credit_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_allowance_period_id_fkey" FOREIGN KEY ("allowance_period_id") REFERENCES "allowance_periods"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_credit_account_id_fkey" FOREIGN KEY ("credit_account_id") REFERENCES "credit_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_reservation_id_fkey" FOREIGN KEY ("reservation_id") REFERENCES "usage_reservations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_specialist_task_id_fkey" FOREIGN KEY ("specialist_task_id") REFERENCES "specialist_tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "billing_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_top_up_package_id_fkey" FOREIGN KEY ("top_up_package_id") REFERENCES "top_up_packages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_credit_account_id_fkey" FOREIGN KEY ("credit_account_id") REFERENCES "credit_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_webhook_events" ADD CONSTRAINT "billing_webhook_events_payment_transaction_id_fkey" FOREIGN KEY ("payment_transaction_id") REFERENCES "payment_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
