CREATE TABLE "job_retry_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"job_type" text NOT NULL,
	"queue_job_id" text,
	"queue_name" text,
	"account_id" uuid,
	"operation_intent_id" uuid,
	"attempt" integer NOT NULL,
	"max_attempts" integer NOT NULL,
	"reason_code" text NOT NULL,
	"outcome" text NOT NULL,
	"next_run_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_retry_events_outcome_valid" CHECK ("job_retry_events"."outcome" in ('retry_scheduled', 'deferred', 'exhausted', 'non_retryable')),
	CONSTRAINT "job_retry_events_reason_code_format" CHECK ("job_retry_events"."reason_code" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "job_retry_events_attempt_positive" CHECK ("job_retry_events"."attempt" >= 1),
	CONSTRAINT "job_retry_events_max_attempts_positive" CHECK ("job_retry_events"."max_attempts" >= 1)
);
--> statement-breakpoint
ALTER TABLE "job_retry_events" ADD CONSTRAINT "job_retry_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_retry_events" ADD CONSTRAINT "job_retry_events_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_retry_events" ADD CONSTRAINT "job_retry_events_operation_intent_id_operation_intents_id_fk" FOREIGN KEY ("operation_intent_id") REFERENCES "public"."operation_intents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_retry_events_workspace_time_idx" ON "job_retry_events" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "job_retry_events_job_idx" ON "job_retry_events" USING btree ("queue_job_id");--> statement-breakpoint
CREATE INDEX "job_retry_events_intent_idx" ON "job_retry_events" USING btree ("operation_intent_id");--> statement-breakpoint
CREATE INDEX "job_retry_events_account_time_idx" ON "job_retry_events" USING btree ("account_id","created_at");--> statement-breakpoint
-- Hand-added (drizzle-kit cannot express triggers). The retry ledger is append-only: a row is never changed; only the retention prune deletes (DELETE is allowed).
DROP TRIGGER IF EXISTS "job_retry_events_no_update" ON "job_retry_events";--> statement-breakpoint
CREATE TRIGGER "job_retry_events_no_update"
  BEFORE UPDATE ON "job_retry_events"
  FOR EACH ROW EXECUTE FUNCTION "reject_row_mutation"();
