CREATE TABLE "report_exports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"requested_by_user_id" uuid NOT NULL,
	"format" text NOT NULL,
	"scope" jsonb NOT NULL,
	"metric_ids" jsonb NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"error_code" text,
	"retention_days" integer NOT NULL,
	"as_of" timestamp with time zone,
	"row_count" integer,
	"storage_key" text,
	"bytes" bigint,
	"sha256" text,
	"started_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "report_exports_version_positive" CHECK ("report_exports"."version" >= 1),
	CONSTRAINT "report_exports_format_valid" CHECK ("report_exports"."format" in ('csv', 'xlsx', 'pdf')),
	CONSTRAINT "report_exports_status_valid" CHECK ("report_exports"."status" in ('requested', 'generating', 'ready', 'failed', 'expired')),
	CONSTRAINT "report_exports_error_code_valid" CHECK ("report_exports"."error_code" in ('report_refused', 'too_large', 'storage_not_configured', 'storage_write_failed', 'generation_failed', 'timed_out')),
	CONSTRAINT "report_exports_scope_is_object" CHECK (jsonb_typeof("report_exports"."scope") = 'object'),
	CONSTRAINT "report_exports_metric_ids_is_array" CHECK (jsonb_typeof("report_exports"."metric_ids") = 'array'),
	CONSTRAINT "report_exports_retention_valid" CHECK ("report_exports"."retention_days" between 1 and 90),
	CONSTRAINT "report_exports_error_iff_failed" CHECK (("report_exports"."status" = 'failed') = ("report_exports"."error_code" is not null)),
	CONSTRAINT "report_exports_ready_has_file" CHECK ("report_exports"."status" <> 'ready' or ("report_exports"."storage_key" is not null and "report_exports"."bytes" is not null and "report_exports"."sha256" ~ '^[0-9a-f]{64}$' and "report_exports"."expires_at" is not null and "report_exports"."ready_at" is not null)),
	CONSTRAINT "report_exports_file_only_when_ready" CHECK ("report_exports"."status" = 'ready' or "report_exports"."status" = 'expired' or "report_exports"."storage_key" is null),
	CONSTRAINT "report_exports_bytes_nonnegative" CHECK ("report_exports"."bytes" is null or "report_exports"."bytes" >= 0)
);
--> statement-breakpoint
ALTER TABLE "report_exports" ADD CONSTRAINT "report_exports_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_exports" ADD CONSTRAINT "report_exports_requested_by_user_id_user_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "report_exports_workspace_created_idx" ON "report_exports" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "report_exports_status_expiry_idx" ON "report_exports" USING btree ("status","expires_at");
--> statement-breakpoint
-- Hand-added (drizzle-kit cannot express triggers): the same updated_at guard every table with that column has.
CREATE TRIGGER "report_exports_set_updated_at" BEFORE UPDATE ON public."report_exports" FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
