ALTER TABLE "ai_generations" ADD COLUMN "base_version" integer;--> statement-breakpoint
ALTER TABLE "ai_generations" ADD COLUMN "base_fields" jsonb;--> statement-breakpoint
ALTER TABLE "ai_generations" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ai_generations" ADD COLUMN "claim_token" uuid;--> statement-breakpoint
ALTER TABLE "ai_generations" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_generations" ADD CONSTRAINT "ai_generations_error_is_code" CHECK ("ai_generations"."error" is null or "ai_generations"."error" ~ '^[a-z][a-z_]{0,40}$');--> statement-breakpoint
ALTER TABLE "ai_generations" ADD CONSTRAINT "ai_generations_attempts_nonnegative" CHECK ("ai_generations"."attempts" >= 0);--> statement-breakpoint
ALTER TABLE "ai_generations" ADD CONSTRAINT "ai_generations_claim_pair" CHECK (("ai_generations"."claimed_at" is null) = ("ai_generations"."claim_token" is null));