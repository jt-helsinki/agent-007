CREATE TABLE "marketplace_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"ref" text NOT NULL,
	"key_id" text NOT NULL,
	"sealed" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "marketplace_credentials_account_ref_unique" UNIQUE("account_id","ref"),
	CONSTRAINT "marketplace_credentials_ref_format" CHECK ("marketplace_credentials"."ref" ~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$'),
	CONSTRAINT "marketplace_credentials_key_id_format" CHECK ("marketplace_credentials"."key_id" ~ '^[a-z][a-z0-9_-]{0,23}$'),
	CONSTRAINT "marketplace_credentials_sealed_size" CHECK (length("marketplace_credentials"."sealed") between 29 and 16384)
);
--> statement-breakpoint
CREATE TABLE "marketplace_oauth_states" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"provider_key" text NOT NULL,
	"environment" text NOT NULL,
	"region" text,
	"label" text,
	"account_id" uuid NOT NULL,
	"reconnect" boolean DEFAULT false NOT NULL,
	"redirect_uri" text NOT NULL,
	"state_hash" char(64) NOT NULL,
	"key_id" text NOT NULL,
	"sealed_verifier" "bytea" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "marketplace_oauth_states_provider_key_format" CHECK ("marketplace_oauth_states"."provider_key" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "marketplace_oauth_states_environment_valid" CHECK ("marketplace_oauth_states"."environment" in ('mock', 'sandbox', 'production')),
	CONSTRAINT "marketplace_oauth_states_hash_format" CHECK ("marketplace_oauth_states"."state_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "marketplace_oauth_states_expiry_after_creation" CHECK ("marketplace_oauth_states"."expires_at" > "marketplace_oauth_states"."created_at")
);
--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD COLUMN "granted_scopes" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD COLUMN "access_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD COLUMN "health_reason" text;--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD COLUMN "health_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD COLUMN "connected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD COLUMN "disconnected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD COLUMN "refresh_claim" uuid;--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD COLUMN "refresh_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "marketplace_credentials" ADD CONSTRAINT "marketplace_credentials_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "marketplace_oauth_states" ADD CONSTRAINT "marketplace_oauth_states_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "marketplace_oauth_states" ADD CONSTRAINT "marketplace_oauth_states_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "marketplace_credentials_workspace_idx" ON "marketplace_credentials" USING btree ("workspace_id","key_id");--> statement-breakpoint
CREATE UNIQUE INDEX "marketplace_oauth_states_hash_unique" ON "marketplace_oauth_states" USING btree ("state_hash");--> statement-breakpoint
CREATE INDEX "marketplace_oauth_states_expiry_idx" ON "marketplace_oauth_states" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD CONSTRAINT "marketplace_accounts_granted_scopes_is_array" CHECK (jsonb_typeof("marketplace_accounts"."granted_scopes") = 'array');--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD CONSTRAINT "marketplace_accounts_health_reason_format" CHECK ("marketplace_accounts"."health_reason" is null or "marketplace_accounts"."health_reason" ~ '^[a-z][a-z0-9_]{0,63}$');--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD CONSTRAINT "marketplace_accounts_refresh_claim_pair" CHECK (("marketplace_accounts"."refresh_claim" is null) = ("marketplace_accounts"."refresh_claimed_at" is null));
--> statement-breakpoint
CREATE TRIGGER "marketplace_credentials_set_updated_at" BEFORE UPDATE ON public."marketplace_credentials" FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER "marketplace_oauth_states_set_updated_at" BEFORE UPDATE ON public."marketplace_oauth_states" FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
