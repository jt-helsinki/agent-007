CREATE TABLE "provider_outcomes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_outcomes_key_unique" UNIQUE("account_id","kind","key"),
	CONSTRAINT "provider_outcomes_kind_valid" CHECK ("provider_outcomes"."kind" in ('outcome', 'pending_create')),
	CONSTRAINT "provider_outcomes_key_bounded" CHECK (char_length("provider_outcomes"."key") between 1 and 600),
	CONSTRAINT "provider_outcomes_value_is_object" CHECK (jsonb_typeof("provider_outcomes"."value") = 'object')
);
--> statement-breakpoint
ALTER TABLE "provider_outcomes" ADD CONSTRAINT "provider_outcomes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_outcomes" ADD CONSTRAINT "provider_outcomes_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "provider_outcomes_age_idx" ON "provider_outcomes" USING btree ("account_id","updated_at");--> statement-breakpoint
-- Hand-added (drizzle-kit cannot express triggers): the same updated_at guard every table with that column has.
CREATE TRIGGER "provider_outcomes_set_updated_at" BEFORE UPDATE ON public."provider_outcomes" FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
