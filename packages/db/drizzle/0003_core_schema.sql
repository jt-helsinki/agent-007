CREATE TYPE "public"."listing_desired_state" AS ENUM('active', 'inactive');--> statement-breakpoint
CREATE TYPE "public"."listing_observed_state" AS ENUM('unknown', 'draft', 'active', 'inactive', 'sold');--> statement-breakpoint
CREATE TYPE "public"."listing_operation_state" AS ENUM('idle', 'publishing', 'updating', 'delisting', 'failed');--> statement-breakpoint
CREATE TYPE "public"."product_status" AS ENUM('UNLISTED', 'LISTED', 'SOLD');--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "workspaces_version_positive" CHECK ("workspaces"."version" >= 1),
	CONSTRAINT "workspaces_name_not_blank" CHECK (length(btrim("workspaces"."name")) > 0)
);
--> statement-breakpoint
CREATE TABLE "ai_generations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"input_hash" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"schema_version" integer NOT NULL,
	"raw_response" jsonb,
	"validated_suggestions" jsonb,
	"usage" jsonb,
	"cost_minor" bigint,
	"cost_currency" char(3),
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_generations_status_valid" CHECK ("ai_generations"."status" in ('pending', 'succeeded', 'failed')),
	CONSTRAINT "ai_generations_success_has_suggestions" CHECK ("ai_generations"."status" <> 'succeeded' or "ai_generations"."validated_suggestions" is not null),
	CONSTRAINT "ai_generations_cost_pair" CHECK (("ai_generations"."cost_minor" is null) = ("ai_generations"."cost_currency" is null)),
	CONSTRAINT "ai_generations_cost_currency_format" CHECK ("ai_generations"."cost_currency" is null or "ai_generations"."cost_currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "ai_generations_cost_nonnegative" CHECK ("ai_generations"."cost_minor" is null or "ai_generations"."cost_minor" >= 0)
);
--> statement-breakpoint
CREATE TABLE "memberships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text DEFAULT 'owner' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memberships_workspace_user_unique" UNIQUE("workspace_id","user_id"),
	CONSTRAINT "memberships_role_valid" CHECK ("memberships"."role" in ('owner', 'operator', 'viewer'))
);
--> statement-breakpoint
CREATE TABLE "product_images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"storage_key" text NOT NULL,
	"sha256" char(64) NOT NULL,
	"mime" text NOT NULL,
	"bytes" bigint NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"upload_state" text DEFAULT 'pending' NOT NULL,
	"variants" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_images_workspace_storage_key_unique" UNIQUE("workspace_id","storage_key"),
	CONSTRAINT "product_images_sha256_format" CHECK ("product_images"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "product_images_bytes_positive" CHECK ("product_images"."bytes" > 0),
	CONSTRAINT "product_images_position_nonnegative" CHECK ("product_images"."position" >= 0),
	CONSTRAINT "product_images_variants_is_array" CHECK (jsonb_typeof("product_images"."variants") = 'array'),
	CONSTRAINT "product_images_upload_state_valid" CHECK ("product_images"."upload_state" in ('pending', 'uploaded', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "products" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"sku" text NOT NULL,
	"original_title" text NOT NULL,
	"title" text,
	"description" text,
	"keywords" text[] DEFAULT '{}'::text[] NOT NULL,
	"category" text,
	"condition" text,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"cost_minor" bigint,
	"default_price_minor" bigint,
	"currency" char(3) NOT NULL,
	"location" text,
	"on_hand" integer DEFAULT 0 NOT NULL,
	"reserved" integer DEFAULT 0 NOT NULL,
	"status" "product_status" DEFAULT 'UNLISTED' NOT NULL,
	"review_status" text DEFAULT 'draft' NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "products_workspace_sku_unique" UNIQUE("workspace_id","sku"),
	CONSTRAINT "products_version_positive" CHECK ("products"."version" >= 1),
	CONSTRAINT "products_currency_format" CHECK ("products"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "products_sku_not_blank" CHECK (length(btrim("products"."sku")) > 0),
	CONSTRAINT "products_on_hand_nonnegative" CHECK ("products"."on_hand" >= 0),
	CONSTRAINT "products_reserved_nonnegative" CHECK ("products"."reserved" >= 0),
	CONSTRAINT "products_reserved_within_on_hand" CHECK ("products"."reserved" <= "products"."on_hand"),
	CONSTRAINT "products_cost_nonnegative" CHECK ("products"."cost_minor" >= 0),
	CONSTRAINT "products_default_price_nonnegative" CHECK ("products"."default_price_minor" >= 0),
	CONSTRAINT "products_attributes_is_object" CHECK (jsonb_typeof("products"."attributes") = 'object'),
	CONSTRAINT "products_review_status_valid" CHECK ("products"."review_status" in ('draft', 'needs_review', 'approved'))
);
--> statement-breakpoint
CREATE TABLE "category_mappings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"internal_category" text NOT NULL,
	"external_category_id" text NOT NULL,
	"rules" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"required_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"refreshed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "category_mappings_account_internal_unique" UNIQUE("account_id","internal_category"),
	CONSTRAINT "category_mappings_version_positive" CHECK ("category_mappings"."version" >= 1),
	CONSTRAINT "category_mappings_required_fields_is_array" CHECK (jsonb_typeof("category_mappings"."required_fields") = 'array')
);
--> statement-breakpoint
CREATE TABLE "listing_external_refs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"listing_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"ref_type" text NOT NULL,
	"reference" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "listing_external_refs_account_type_reference_unique" UNIQUE("account_id","ref_type","reference"),
	CONSTRAINT "listing_external_refs_type_valid" CHECK ("listing_external_refs"."ref_type" in ('listing_id', 'offer_id', 'sku')),
	CONSTRAINT "listing_external_refs_reference_not_blank" CHECK (length(btrim("listing_external_refs"."reference")) > 0)
);
--> statement-breakpoint
CREATE TABLE "listing_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"listing_id" uuid NOT NULL,
	"revision_number" integer NOT NULL,
	"product_version" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"schema_version" integer NOT NULL,
	"payload_hash" char(64) NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "listing_revisions_listing_number_unique" UNIQUE("listing_id","revision_number"),
	CONSTRAINT "listing_revisions_number_positive" CHECK ("listing_revisions"."revision_number" >= 1),
	CONSTRAINT "listing_revisions_product_version_positive" CHECK ("listing_revisions"."product_version" >= 1),
	CONSTRAINT "listing_revisions_payload_hash_format" CHECK ("listing_revisions"."payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "listing_revisions_payload_is_object" CHECK (jsonb_typeof("listing_revisions"."payload") = 'object'),
	CONSTRAINT "listing_revisions_approval_pair" CHECK (("listing_revisions"."approved_by" is null) = ("listing_revisions"."approved_at" is null))
);
--> statement-breakpoint
CREATE TABLE "listings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"external_listing_id" text,
	"external_offer_id" text,
	"category_id" text,
	"desired_state" "listing_desired_state" DEFAULT 'inactive' NOT NULL,
	"observed_state" "listing_observed_state" DEFAULT 'unknown' NOT NULL,
	"operation_state" "listing_operation_state" DEFAULT 'idle' NOT NULL,
	"desired_quantity" integer,
	"observed_quantity" integer,
	"price_minor" bigint,
	"currency" char(3),
	"overrides" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_error" text,
	"last_observed_at" timestamp with time zone,
	"drift" boolean DEFAULT false NOT NULL,
	"published_revision_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "listings_product_account_unique" UNIQUE("product_id","account_id"),
	CONSTRAINT "listings_version_positive" CHECK ("listings"."version" >= 1),
	CONSTRAINT "listings_desired_quantity_nonnegative" CHECK ("listings"."desired_quantity" >= 0),
	CONSTRAINT "listings_observed_quantity_nonnegative" CHECK ("listings"."observed_quantity" >= 0),
	CONSTRAINT "listings_price_nonnegative" CHECK ("listings"."price_minor" >= 0),
	CONSTRAINT "listings_price_currency_pair" CHECK (("listings"."price_minor" is null) = ("listings"."currency" is null)),
	CONSTRAINT "listings_currency_format" CHECK ("listings"."currency" is null or "listings"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "listings_overrides_is_object" CHECK (jsonb_typeof("listings"."overrides") = 'object')
);
--> statement-breakpoint
CREATE TABLE "marketplace_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"provider_key" text NOT NULL,
	"display_name" text NOT NULL,
	"external_account_id" text NOT NULL,
	"region" text,
	"environment" text DEFAULT 'mock' NOT NULL,
	"credential_ref" text,
	"capabilities" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"last_sync_at" timestamp with time zone,
	"health" text DEFAULT 'unknown' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "marketplace_accounts_provider_account_env_unique" UNIQUE("workspace_id","provider_key","external_account_id","environment"),
	CONSTRAINT "marketplace_accounts_version_positive" CHECK ("marketplace_accounts"."version" >= 1),
	CONSTRAINT "marketplace_accounts_provider_key_format" CHECK ("marketplace_accounts"."provider_key" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "marketplace_accounts_environment_valid" CHECK ("marketplace_accounts"."environment" in ('mock', 'sandbox', 'production')),
	CONSTRAINT "marketplace_accounts_health_valid" CHECK ("marketplace_accounts"."health" in ('unknown', 'healthy', 'degraded', 'failing', 'reauth_required')),
	CONSTRAINT "marketplace_accounts_capabilities_is_object" CHECK (jsonb_typeof("marketplace_accounts"."capabilities") = 'object')
);
--> statement-breakpoint
CREATE TABLE "shipping_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"external_profile_id" text NOT NULL,
	"name" text NOT NULL,
	"rules" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"required_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"refreshed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "shipping_profiles_account_external_unique" UNIQUE("account_id","external_profile_id"),
	CONSTRAINT "shipping_profiles_version_positive" CHECK ("shipping_profiles"."version" >= 1),
	CONSTRAINT "shipping_profiles_required_fields_is_array" CHECK (jsonb_typeof("shipping_profiles"."required_fields") = 'array')
);
--> statement-breakpoint
CREATE TABLE "customer_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"external_order_id" text NOT NULL,
	"ordered_at" timestamp with time zone NOT NULL,
	"payment_state" text DEFAULT 'pending' NOT NULL,
	"cancellation_state" text DEFAULT 'none' NOT NULL,
	"fulfilment_state" text DEFAULT 'unfulfilled' NOT NULL,
	"buyer_ref" text,
	"total_minor" bigint,
	"currency" char(3) NOT NULL,
	"source_event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "customer_orders_account_external_unique" UNIQUE("account_id","external_order_id"),
	CONSTRAINT "customer_orders_version_positive" CHECK ("customer_orders"."version" >= 1),
	CONSTRAINT "customer_orders_currency_format" CHECK ("customer_orders"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "customer_orders_total_nonnegative" CHECK ("customer_orders"."total_minor" >= 0),
	CONSTRAINT "customer_orders_payment_state_valid" CHECK ("customer_orders"."payment_state" in ('pending', 'paid', 'partially_refunded', 'refunded', 'failed')),
	CONSTRAINT "customer_orders_cancellation_state_valid" CHECK ("customer_orders"."cancellation_state" in ('none', 'requested', 'cancelled')),
	CONSTRAINT "customer_orders_fulfilment_state_valid" CHECK ("customer_orders"."fulfilment_state" in ('unfulfilled', 'shipped', 'delivered', 'returned'))
);
--> statement-breakpoint
CREATE TABLE "financial_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"order_id" uuid,
	"order_line_id" uuid,
	"entry_type" text NOT NULL,
	"currency" char(3) NOT NULL,
	"amount_minor" bigint NOT NULL,
	"effective_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"source_ref" text,
	"completeness" text DEFAULT 'complete' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "financial_entries_currency_format" CHECK ("financial_entries"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "financial_entries_type_valid" CHECK ("financial_entries"."entry_type" in ('revenue', 'fee', 'refund', 'shipping', 'tax', 'adjustment')),
	CONSTRAINT "financial_entries_completeness_valid" CHECK ("financial_entries"."completeness" in ('complete', 'estimated', 'incomplete'))
);
--> statement-breakpoint
CREATE TABLE "incoming_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"account_id" uuid,
	"source" text NOT NULL,
	"event_key" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'received' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incoming_events_dedup_unique" UNIQUE NULLS NOT DISTINCT("workspace_id","source","account_id","event_key"),
	CONSTRAINT "incoming_events_status_valid" CHECK ("incoming_events"."status" in ('received', 'processing', 'processed', 'failed', 'ignored')),
	CONSTRAINT "incoming_events_attempts_nonnegative" CHECK ("incoming_events"."attempts" >= 0),
	CONSTRAINT "incoming_events_payload_is_object" CHECK (jsonb_typeof("incoming_events"."payload") = 'object')
);
--> statement-breakpoint
CREATE TABLE "inventory_movements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"on_hand_delta" integer DEFAULT 0 NOT NULL,
	"reserved_delta" integer DEFAULT 0 NOT NULL,
	"reason" text NOT NULL,
	"order_line_id" uuid,
	"incoming_event_id" uuid,
	"idempotency_key" text NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_movements_idempotency_unique" UNIQUE("workspace_id","idempotency_key"),
	CONSTRAINT "inventory_movements_reason_valid" CHECK ("inventory_movements"."reason" in ('initial_stock', 'manual_adjustment', 'reservation', 'reservation_release', 'sale', 'cancellation', 'return_restock', 'correction')),
	CONSTRAINT "inventory_movements_changes_something" CHECK ("inventory_movements"."on_hand_delta" <> 0 or "inventory_movements"."reserved_delta" <> 0),
	CONSTRAINT "inventory_movements_key_not_blank" CHECK (length(btrim("inventory_movements"."idempotency_key")) > 0),
	CONSTRAINT "inventory_movements_sale_has_line" CHECK ("inventory_movements"."reason" <> 'sale' or "inventory_movements"."order_line_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "order_conflicts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"order_line_id" uuid NOT NULL,
	"product_id" uuid,
	"requested_quantity" integer NOT NULL,
	"allocated_quantity" integer DEFAULT 0 NOT NULL,
	"unfulfilled_quantity" integer NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"resolution_note" text,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "order_conflicts_line_unique" UNIQUE("order_line_id"),
	CONSTRAINT "order_conflicts_version_positive" CHECK ("order_conflicts"."version" >= 1),
	CONSTRAINT "order_conflicts_requested_positive" CHECK ("order_conflicts"."requested_quantity" > 0),
	CONSTRAINT "order_conflicts_allocated_nonnegative" CHECK ("order_conflicts"."allocated_quantity" >= 0),
	CONSTRAINT "order_conflicts_unfulfilled_positive" CHECK ("order_conflicts"."unfulfilled_quantity" > 0),
	CONSTRAINT "order_conflicts_quantities_add_up" CHECK ("order_conflicts"."allocated_quantity" + "order_conflicts"."unfulfilled_quantity" = "order_conflicts"."requested_quantity"),
	CONSTRAINT "order_conflicts_status_valid" CHECK ("order_conflicts"."status" in ('open', 'resolved', 'dismissed')),
	CONSTRAINT "order_conflicts_resolved_has_time" CHECK ("order_conflicts"."status" = 'open' or "order_conflicts"."resolved_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "order_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"product_id" uuid,
	"listing_id" uuid,
	"external_line_id" text NOT NULL,
	"title_snapshot" text,
	"quantity" integer NOT NULL,
	"unit_price_minor" bigint NOT NULL,
	"currency" char(3) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_lines_order_external_unique" UNIQUE("order_id","external_line_id"),
	CONSTRAINT "order_lines_quantity_positive" CHECK ("order_lines"."quantity" > 0),
	CONSTRAINT "order_lines_unit_price_nonnegative" CHECK ("order_lines"."unit_price_minor" >= 0),
	CONSTRAINT "order_lines_currency_format" CHECK ("order_lines"."currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
CREATE TABLE "sync_cursors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"cursor_type" text NOT NULL,
	"cursor_value" text,
	"overlap_seconds" integer DEFAULT 0 NOT NULL,
	"last_synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "sync_cursors_account_type_unique" UNIQUE("account_id","cursor_type"),
	CONSTRAINT "sync_cursors_version_positive" CHECK ("sync_cursors"."version" >= 1),
	CONSTRAINT "sync_cursors_overlap_nonnegative" CHECK ("sync_cursors"."overlap_seconds" >= 0)
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"actor_type" text NOT NULL,
	"actor_user_id" uuid,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text,
	"change" jsonb,
	"correlation_id" text,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_logs_actor_type_valid" CHECK ("audit_logs"."actor_type" in ('user', 'system', 'worker')),
	CONSTRAINT "audit_logs_user_actor_has_user" CHECK ("audit_logs"."actor_type" <> 'user' or "audit_logs"."actor_user_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "job_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"job_type" text NOT NULL,
	"queue_job_id" text,
	"operation_intent_id" uuid,
	"status" text DEFAULT 'queued' NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"last_error" text,
	"correlation_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "job_records_version_positive" CHECK ("job_records"."version" >= 1),
	CONSTRAINT "job_records_status_valid" CHECK ("job_records"."status" in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
	CONSTRAINT "job_records_attempts_nonnegative" CHECK ("job_records"."attempts" >= 0),
	CONSTRAINT "job_records_max_attempts_positive" CHECK ("job_records"."max_attempts" >= 1)
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"severity" text DEFAULT 'info' NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"dedup_key" text,
	"delivery_state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"delivered_at" timestamp with time zone,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_severity_valid" CHECK ("notifications"."severity" in ('info', 'warning', 'critical')),
	CONSTRAINT "notifications_delivery_state_valid" CHECK ("notifications"."delivery_state" in ('pending', 'sent', 'failed', 'suppressed')),
	CONSTRAINT "notifications_attempts_nonnegative" CHECK ("notifications"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "operation_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"operation_key" text NOT NULL,
	"operation_type" text NOT NULL,
	"listing_id" uuid,
	"revision_id" uuid,
	"target_type" text NOT NULL,
	"target_id" uuid,
	"expected_product_version" integer,
	"status" text DEFAULT 'pending' NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"queue_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "operation_intents_key_unique" UNIQUE("workspace_id","operation_key"),
	CONSTRAINT "operation_intents_version_positive" CHECK ("operation_intents"."version" >= 1),
	CONSTRAINT "operation_intents_status_valid" CHECK ("operation_intents"."status" in ('pending', 'in_progress', 'succeeded', 'failed', 'uncertain', 'cancelled')),
	CONSTRAINT "operation_intents_attempts_nonnegative" CHECK ("operation_intents"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"topic" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dedup_key" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispatched_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_status_valid" CHECK ("outbox"."status" in ('pending', 'dispatched', 'failed')),
	CONSTRAINT "outbox_attempts_nonnegative" CHECK ("outbox"."attempts" >= 0),
	CONSTRAINT "outbox_payload_is_object" CHECK (jsonb_typeof("outbox"."payload") = 'object')
);
--> statement-breakpoint
CREATE TABLE "report_definitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"filters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"metric_version" integer NOT NULL,
	"schedule" text,
	"owner_user_id" uuid NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "report_definitions_name_unique" UNIQUE("workspace_id","name"),
	CONSTRAINT "report_definitions_version_positive" CHECK ("report_definitions"."version" >= 1),
	CONSTRAINT "report_definitions_metric_version_positive" CHECK ("report_definitions"."metric_version" >= 1),
	CONSTRAINT "report_definitions_filters_is_object" CHECK (jsonb_typeof("report_definitions"."filters") = 'object')
);
--> statement-breakpoint
CREATE TABLE "report_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"definition_id" uuid,
	"requested_by" uuid NOT NULL,
	"filters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"metric_version" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"result_key" text,
	"checksum" text,
	"data_as_of" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "report_runs_status_valid" CHECK ("report_runs"."status" in ('queued', 'running', 'succeeded', 'failed')),
	CONSTRAINT "report_runs_metric_version_positive" CHECK ("report_runs"."metric_version" >= 1),
	CONSTRAINT "report_runs_success_has_result" CHECK ("report_runs"."status" <> 'succeeded' or ("report_runs"."result_key" is not null and "report_runs"."checksum" is not null and "report_runs"."data_as_of" is not null))
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "settings_workspace_key_unique" UNIQUE("workspace_id","key"),
	CONSTRAINT "settings_version_positive" CHECK ("settings"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "telegram_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"submission_id" uuid NOT NULL,
	"update_id" bigint NOT NULL,
	"chat_id" bigint NOT NULL,
	"message_id" bigint NOT NULL,
	"caption" text,
	"file_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telegram_messages_update_unique" UNIQUE("workspace_id","update_id"),
	CONSTRAINT "telegram_messages_chat_message_unique" UNIQUE("workspace_id","chat_id","message_id")
);
--> statement-breakpoint
CREATE TABLE "telegram_submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"chat_id" bigint NOT NULL,
	"sender_id" bigint NOT NULL,
	"media_group_id" text,
	"state" text DEFAULT 'collecting' NOT NULL,
	"caption" text,
	"finalisation_key" text,
	"product_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "telegram_submissions_version_positive" CHECK ("telegram_submissions"."version" >= 1),
	CONSTRAINT "telegram_submissions_state_valid" CHECK ("telegram_submissions"."state" in ('collecting', 'finalised', 'product_created', 'failed', 'discarded'))
);
--> statement-breakpoint
ALTER TABLE "ai_generations" ADD CONSTRAINT "ai_generations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_generations" ADD CONSTRAINT "ai_generations_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_images" ADD CONSTRAINT "product_images_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_images" ADD CONSTRAINT "product_images_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "category_mappings" ADD CONSTRAINT "category_mappings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "category_mappings" ADD CONSTRAINT "category_mappings_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_external_refs" ADD CONSTRAINT "listing_external_refs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_external_refs" ADD CONSTRAINT "listing_external_refs_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_external_refs" ADD CONSTRAINT "listing_external_refs_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_revisions" ADD CONSTRAINT "listing_revisions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_revisions" ADD CONSTRAINT "listing_revisions_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_revisions" ADD CONSTRAINT "listing_revisions_approved_by_user_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_published_revision_id_listing_revisions_id_fk" FOREIGN KEY ("published_revision_id") REFERENCES "public"."listing_revisions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD CONSTRAINT "marketplace_accounts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shipping_profiles" ADD CONSTRAINT "shipping_profiles_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shipping_profiles" ADD CONSTRAINT "shipping_profiles_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_orders" ADD CONSTRAINT "customer_orders_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_orders" ADD CONSTRAINT "customer_orders_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_orders" ADD CONSTRAINT "customer_orders_source_event_id_incoming_events_id_fk" FOREIGN KEY ("source_event_id") REFERENCES "public"."incoming_events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financial_entries" ADD CONSTRAINT "financial_entries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financial_entries" ADD CONSTRAINT "financial_entries_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financial_entries" ADD CONSTRAINT "financial_entries_order_id_customer_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."customer_orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financial_entries" ADD CONSTRAINT "financial_entries_order_line_id_order_lines_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."order_lines"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incoming_events" ADD CONSTRAINT "incoming_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incoming_events" ADD CONSTRAINT "incoming_events_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_order_line_id_order_lines_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."order_lines"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_incoming_event_id_incoming_events_id_fk" FOREIGN KEY ("incoming_event_id") REFERENCES "public"."incoming_events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_conflicts" ADD CONSTRAINT "order_conflicts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_conflicts" ADD CONSTRAINT "order_conflicts_order_id_customer_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."customer_orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_conflicts" ADD CONSTRAINT "order_conflicts_order_line_id_order_lines_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."order_lines"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_conflicts" ADD CONSTRAINT "order_conflicts_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_order_id_customer_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."customer_orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_cursors" ADD CONSTRAINT "sync_cursors_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_cursors" ADD CONSTRAINT "sync_cursors_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_records" ADD CONSTRAINT "job_records_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_records" ADD CONSTRAINT "job_records_operation_intent_id_operation_intents_id_fk" FOREIGN KEY ("operation_intent_id") REFERENCES "public"."operation_intents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_intents" ADD CONSTRAINT "operation_intents_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_intents" ADD CONSTRAINT "operation_intents_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_intents" ADD CONSTRAINT "operation_intents_revision_id_listing_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."listing_revisions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_definitions" ADD CONSTRAINT "report_definitions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_definitions" ADD CONSTRAINT "report_definitions_owner_user_id_user_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_runs" ADD CONSTRAINT "report_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_runs" ADD CONSTRAINT "report_runs_definition_id_report_definitions_id_fk" FOREIGN KEY ("definition_id") REFERENCES "public"."report_definitions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_runs" ADD CONSTRAINT "report_runs_requested_by_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_messages" ADD CONSTRAINT "telegram_messages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_messages" ADD CONSTRAINT "telegram_messages_submission_id_telegram_submissions_id_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."telegram_submissions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_submissions" ADD CONSTRAINT "telegram_submissions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_submissions" ADD CONSTRAINT "telegram_submissions_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_generations_one_success_per_input" ON "ai_generations" USING btree ("workspace_id","product_id","input_hash","provider","model","prompt_version","schema_version") WHERE "ai_generations"."status" = 'succeeded';--> statement-breakpoint
CREATE INDEX "ai_generations_product_idx" ON "ai_generations" USING btree ("product_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "memberships_one_owner_per_workspace" ON "memberships" USING btree ("workspace_id") WHERE "memberships"."role" = 'owner';--> statement-breakpoint
CREATE INDEX "memberships_user_idx" ON "memberships" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_images_one_primary_per_product" ON "product_images" USING btree ("product_id") WHERE "product_images"."is_primary";--> statement-breakpoint
CREATE INDEX "product_images_product_position_idx" ON "product_images" USING btree ("product_id","position");--> statement-breakpoint
CREATE INDEX "products_workspace_status_idx" ON "products" USING btree ("workspace_id","status");--> statement-breakpoint
CREATE INDEX "products_workspace_review_idx" ON "products" USING btree ("workspace_id","review_status");--> statement-breakpoint
CREATE INDEX "category_mappings_workspace_idx" ON "category_mappings" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "listing_external_refs_listing_idx" ON "listing_external_refs" USING btree ("listing_id");--> statement-breakpoint
CREATE INDEX "listing_revisions_workspace_idx" ON "listing_revisions" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "listings_workspace_state_idx" ON "listings" USING btree ("workspace_id","desired_state","observed_state");--> statement-breakpoint
CREATE INDEX "listings_account_state_idx" ON "listings" USING btree ("account_id","observed_state","operation_state");--> statement-breakpoint
CREATE INDEX "listings_account_external_listing_idx" ON "listings" USING btree ("account_id","external_listing_id");--> statement-breakpoint
CREATE INDEX "marketplace_accounts_workspace_enabled_idx" ON "marketplace_accounts" USING btree ("workspace_id","enabled");--> statement-breakpoint
CREATE INDEX "shipping_profiles_workspace_idx" ON "shipping_profiles" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "customer_orders_workspace_date_idx" ON "customer_orders" USING btree ("workspace_id","ordered_at");--> statement-breakpoint
CREATE INDEX "customer_orders_account_date_idx" ON "customer_orders" USING btree ("account_id","ordered_at");--> statement-breakpoint
CREATE UNIQUE INDEX "financial_entries_source_ref_unique" ON "financial_entries" USING btree ("workspace_id","source","source_ref") WHERE "financial_entries"."source_ref" is not null;--> statement-breakpoint
CREATE INDEX "financial_entries_workspace_date_idx" ON "financial_entries" USING btree ("workspace_id","effective_at");--> statement-breakpoint
CREATE INDEX "financial_entries_order_idx" ON "financial_entries" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "financial_entries_account_idx" ON "financial_entries" USING btree ("account_id","effective_at");--> statement-breakpoint
CREATE INDEX "incoming_events_workspace_status_idx" ON "incoming_events" USING btree ("workspace_id","status","received_at");--> statement-breakpoint
CREATE INDEX "incoming_events_account_idx" ON "incoming_events" USING btree ("account_id","received_at");--> statement-breakpoint
CREATE INDEX "inventory_movements_product_idx" ON "inventory_movements" USING btree ("product_id","created_at");--> statement-breakpoint
CREATE INDEX "inventory_movements_order_line_idx" ON "inventory_movements" USING btree ("order_line_id");--> statement-breakpoint
CREATE INDEX "order_conflicts_workspace_status_idx" ON "order_conflicts" USING btree ("workspace_id","status");--> statement-breakpoint
CREATE INDEX "order_lines_product_idx" ON "order_lines" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "order_lines_workspace_idx" ON "order_lines" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_workspace_time_idx" ON "audit_logs" USING btree ("workspace_id","occurred_at");--> statement-breakpoint
CREATE INDEX "audit_logs_target_idx" ON "audit_logs" USING btree ("target_type","target_id");--> statement-breakpoint
CREATE INDEX "audit_logs_correlation_idx" ON "audit_logs" USING btree ("correlation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "job_records_queue_job_unique" ON "job_records" USING btree ("workspace_id","queue_job_id") WHERE "job_records"."queue_job_id" is not null;--> statement-breakpoint
CREATE INDEX "job_records_status_priority_idx" ON "job_records" USING btree ("workspace_id","status","priority","run_at");--> statement-breakpoint
CREATE INDEX "job_records_correlation_idx" ON "job_records" USING btree ("correlation_id");--> statement-breakpoint
CREATE INDEX "notifications_workspace_state_idx" ON "notifications" USING btree ("workspace_id","delivery_state","created_at");--> statement-breakpoint
CREATE INDEX "notifications_dedup_idx" ON "notifications" USING btree ("workspace_id","dedup_key");--> statement-breakpoint
CREATE INDEX "operation_intents_workspace_status_idx" ON "operation_intents" USING btree ("workspace_id","status","priority");--> statement-breakpoint
CREATE INDEX "operation_intents_listing_idx" ON "operation_intents" USING btree ("listing_id");--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_dedup_unique" ON "outbox" USING btree ("workspace_id","dedup_key") WHERE "outbox"."dedup_key" is not null;--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "outbox" USING btree ("status","available_at");--> statement-breakpoint
CREATE INDEX "report_runs_workspace_status_idx" ON "report_runs" USING btree ("workspace_id","status","created_at");--> statement-breakpoint
CREATE INDEX "report_runs_definition_idx" ON "report_runs" USING btree ("definition_id");--> statement-breakpoint
CREATE INDEX "telegram_messages_submission_idx" ON "telegram_messages" USING btree ("submission_id");--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_submissions_media_group_unique" ON "telegram_submissions" USING btree ("workspace_id","chat_id","media_group_id") WHERE "telegram_submissions"."media_group_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_submissions_finalisation_key_unique" ON "telegram_submissions" USING btree ("workspace_id","finalisation_key") WHERE "telegram_submissions"."finalisation_key" is not null;--> statement-breakpoint
CREATE INDEX "telegram_submissions_workspace_state_idx" ON "telegram_submissions" USING btree ("workspace_id","state");