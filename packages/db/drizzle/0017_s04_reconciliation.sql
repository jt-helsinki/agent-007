CREATE TABLE "reconciliation_differences" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"listing_id" uuid,
	"external_listing_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"remote" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"baseline" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"remote_revision" text,
	"detail_code" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolution" text,
	"ignore_reason" text,
	"ignored_revision" text,
	"reopen_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "reconciliation_differences_account_external_unique" UNIQUE("account_id","external_listing_id"),
	CONSTRAINT "reconciliation_differences_version_positive" CHECK ("reconciliation_differences"."version" >= 1),
	CONSTRAINT "reconciliation_differences_kind_valid" CHECK ("reconciliation_differences"."kind" in ('external_edit', 'remote_missing', 'orphan_remote', 'state_mismatch', 'unknown')),
	CONSTRAINT "reconciliation_differences_status_valid" CHECK ("reconciliation_differences"."status" in ('open', 'resolved', 'ignored')),
	CONSTRAINT "reconciliation_differences_resolution_valid" CHECK ("reconciliation_differences"."resolution" in ('adopt', 'push_local', 'withdraw', 'ignore', 'mark_missing', 'no_longer_differs')),
	CONSTRAINT "reconciliation_differences_ignore_reason_valid" CHECK ("reconciliation_differences"."ignore_reason" in ('not_mine', 'handled_elsewhere', 'decide_later', 'other')),
	CONSTRAINT "reconciliation_differences_fields_is_array" CHECK (jsonb_typeof("reconciliation_differences"."fields") = 'array'),
	CONSTRAINT "reconciliation_differences_remote_is_object" CHECK (jsonb_typeof("reconciliation_differences"."remote") = 'object'),
	CONSTRAINT "reconciliation_differences_baseline_is_object" CHECK (jsonb_typeof("reconciliation_differences"."baseline") = 'object'),
	CONSTRAINT "reconciliation_differences_detail_code_format" CHECK ("reconciliation_differences"."detail_code" is null or "reconciliation_differences"."detail_code" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "reconciliation_differences_resolved_pair" CHECK (("reconciliation_differences"."status" = 'open') = ("reconciliation_differences"."resolved_at" is null)),
	CONSTRAINT "reconciliation_differences_reopen_nonnegative" CHECK ("reconciliation_differences"."reopen_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "reconciliation_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"status" text DEFAULT 'idle' NOT NULL,
	"claim" uuid,
	"claimed_at" timestamp with time zone,
	"requested_at" timestamp with time zone,
	"last_started_at" timestamp with time zone,
	"last_finished_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_code" text,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"run_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "reconciliation_runs_account_unique" UNIQUE("account_id"),
	CONSTRAINT "reconciliation_runs_version_positive" CHECK ("reconciliation_runs"."version" >= 1),
	CONSTRAINT "reconciliation_runs_status_valid" CHECK ("reconciliation_runs"."status" in ('idle', 'running', 'succeeded', 'partial', 'failed', 'skipped')),
	CONSTRAINT "reconciliation_runs_last_code_valid" CHECK ("reconciliation_runs"."last_code" in ('ok', 'partial', 'list_unsupported', 'adapter_unavailable', 'account_not_ready', 'account_not_found', 'busy', 'rate_limited', 'cursor_expired', 'too_many_listings', 'provider_error', 'auth_failed', 'aborted')),
	CONSTRAINT "reconciliation_runs_claim_pair" CHECK (("reconciliation_runs"."claim" is null) = ("reconciliation_runs"."claimed_at" is null)),
	CONSTRAINT "reconciliation_runs_counts_is_object" CHECK (jsonb_typeof("reconciliation_runs"."counts") = 'object'),
	CONSTRAINT "reconciliation_runs_run_count_nonnegative" CHECK ("reconciliation_runs"."run_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "reconciled_baseline" jsonb;--> statement-breakpoint
ALTER TABLE "reconciliation_differences" ADD CONSTRAINT "reconciliation_differences_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation_differences" ADD CONSTRAINT "reconciliation_differences_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation_differences" ADD CONSTRAINT "reconciliation_differences_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation_runs" ADD CONSTRAINT "reconciliation_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation_runs" ADD CONSTRAINT "reconciliation_runs_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reconciliation_differences_workspace_status_idx" ON "reconciliation_differences" USING btree ("workspace_id","status","kind");--> statement-breakpoint
CREATE INDEX "reconciliation_differences_listing_idx" ON "reconciliation_differences" USING btree ("listing_id");--> statement-breakpoint
CREATE INDEX "reconciliation_runs_workspace_idx" ON "reconciliation_runs" USING btree ("workspace_id");--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_reconciled_baseline_is_object" CHECK ("listings"."reconciled_baseline" is null or jsonb_typeof("listings"."reconciled_baseline") = 'object');
--> statement-breakpoint
CREATE TRIGGER "reconciliation_differences_set_updated_at" BEFORE UPDATE ON public."reconciliation_differences" FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER "reconciliation_runs_set_updated_at" BEFORE UPDATE ON public."reconciliation_runs" FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
