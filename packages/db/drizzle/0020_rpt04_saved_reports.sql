CREATE TABLE "saved_report_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"saved_report_id" uuid NOT NULL,
	"trigger" text NOT NULL,
	"scheduled_for" timestamp with time zone,
	"outcome" text NOT NULL,
	"export_id" uuid,
	"error_code" text,
	"missed_runs" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_report_runs_instant_unique" UNIQUE("saved_report_id","scheduled_for"),
	CONSTRAINT "saved_report_runs_trigger_valid" CHECK ("saved_report_runs"."trigger" in ('schedule', 'manual')),
	CONSTRAINT "saved_report_runs_outcome_valid" CHECK ("saved_report_runs"."outcome" in ('queued', 'refused')),
	CONSTRAINT "saved_report_runs_error_code_valid" CHECK ("saved_report_runs"."error_code" in ('invalid_timezone', 'invalid_date', 'range_reversed', 'range_too_long', 'invalid_date_basis', 'invalid_currency', 'invalid_account', 'invalid_group', 'invalid_category', 'invalid_period', 'scope_unreadable', 'account_missing')),
	CONSTRAINT "saved_report_runs_schedule_has_instant" CHECK ("saved_report_runs"."trigger" <> 'schedule' or "saved_report_runs"."scheduled_for" is not null),
	CONSTRAINT "saved_report_runs_export_iff_queued" CHECK (("saved_report_runs"."outcome" = 'queued') = ("saved_report_runs"."export_id" is not null)),
	CONSTRAINT "saved_report_runs_error_iff_refused" CHECK (("saved_report_runs"."outcome" = 'refused') = ("saved_report_runs"."error_code" is not null)),
	CONSTRAINT "saved_report_runs_missed_nonnegative" CHECK ("saved_report_runs"."missed_runs" >= 0)
);
--> statement-breakpoint
CREATE TABLE "saved_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"scope" jsonb NOT NULL,
	"scope_version" integer NOT NULL,
	"metric_ids" jsonb NOT NULL,
	"format" text DEFAULT 'xlsx' NOT NULL,
	"schedule_cadence" text,
	"schedule_time" text,
	"schedule_weekday" smallint,
	"schedule_day_of_month" smallint,
	"schedule_timezone" text,
	"schedule_enabled" boolean DEFAULT false NOT NULL,
	"disabled_reason" text,
	"next_run_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "saved_reports_version_positive" CHECK ("saved_reports"."version" >= 1),
	CONSTRAINT "saved_reports_name_not_blank" CHECK ("saved_reports"."name" !~ ('^[[:space:]' || chr(160) || ']*$')),
	CONSTRAINT "saved_reports_name_length" CHECK (char_length("saved_reports"."name") <= 80),
	CONSTRAINT "saved_reports_format_valid" CHECK ("saved_reports"."format" in ('csv', 'xlsx', 'pdf')),
	CONSTRAINT "saved_reports_scope_is_object" CHECK (jsonb_typeof("saved_reports"."scope") = 'object'),
	CONSTRAINT "saved_reports_scope_version_positive" CHECK ("saved_reports"."scope_version" >= 1),
	CONSTRAINT "saved_reports_metric_ids_is_array" CHECK (jsonb_typeof("saved_reports"."metric_ids") = 'array'),
	CONSTRAINT "saved_reports_cadence_valid" CHECK ("saved_reports"."schedule_cadence" in ('daily', 'weekly', 'monthly')),
	CONSTRAINT "saved_reports_disabled_reason_valid" CHECK ("saved_reports"."disabled_reason" in ('invalid_timezone', 'invalid_date', 'range_reversed', 'range_too_long', 'invalid_date_basis', 'invalid_currency', 'invalid_account', 'invalid_group', 'invalid_category', 'invalid_period', 'scope_unreadable', 'account_missing')),
	CONSTRAINT "saved_reports_schedule_all_or_none" CHECK (("saved_reports"."schedule_cadence" is null) = ("saved_reports"."schedule_time" is null) and ("saved_reports"."schedule_cadence" is null) = ("saved_reports"."schedule_timezone" is null)),
	CONSTRAINT "saved_reports_schedule_time_shape" CHECK ("saved_reports"."schedule_time" is null or "saved_reports"."schedule_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
	CONSTRAINT "saved_reports_weekday_iff_weekly" CHECK (coalesce("saved_reports"."schedule_cadence" = 'weekly', false) = ("saved_reports"."schedule_weekday" is not null) and ("saved_reports"."schedule_weekday" is null or "saved_reports"."schedule_weekday" between 1 and 7)),
	CONSTRAINT "saved_reports_day_iff_monthly" CHECK (coalesce("saved_reports"."schedule_cadence" = 'monthly', false) = ("saved_reports"."schedule_day_of_month" is not null) and ("saved_reports"."schedule_day_of_month" is null or "saved_reports"."schedule_day_of_month" between 1 and 31)),
	CONSTRAINT "saved_reports_enabled_needs_schedule" CHECK (not "saved_reports"."schedule_enabled" or "saved_reports"."schedule_cadence" is not null),
	CONSTRAINT "saved_reports_next_run_iff_enabled" CHECK ("saved_reports"."schedule_enabled" = ("saved_reports"."next_run_at" is not null)),
	CONSTRAINT "saved_reports_reason_only_when_off" CHECK ("saved_reports"."disabled_reason" is null or not "saved_reports"."schedule_enabled")
);
--> statement-breakpoint
ALTER TABLE "saved_report_runs" ADD CONSTRAINT "saved_report_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_report_runs" ADD CONSTRAINT "saved_report_runs_saved_report_id_saved_reports_id_fk" FOREIGN KEY ("saved_report_id") REFERENCES "public"."saved_reports"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_report_runs" ADD CONSTRAINT "saved_report_runs_export_id_report_exports_id_fk" FOREIGN KEY ("export_id") REFERENCES "public"."report_exports"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_reports" ADD CONSTRAINT "saved_reports_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_reports" ADD CONSTRAINT "saved_reports_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "saved_report_runs_export_idx" ON "saved_report_runs" USING btree ("export_id");--> statement-breakpoint
CREATE INDEX "saved_report_runs_report_created_idx" ON "saved_report_runs" USING btree ("saved_report_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "saved_reports_workspace_name_idx" ON "saved_reports" USING btree ("workspace_id",lower("name"));--> statement-breakpoint
CREATE INDEX "saved_reports_due_idx" ON "saved_reports" USING btree ("next_run_at") WHERE "saved_reports"."schedule_enabled";
--> statement-breakpoint
-- Hand-added (drizzle-kit cannot express triggers): the same updated_at guard every table with that column has.
CREATE TRIGGER "saved_reports_set_updated_at" BEFORE UPDATE ON public."saved_reports" FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER "saved_report_runs_set_updated_at" BEFORE UPDATE ON public."saved_report_runs" FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
