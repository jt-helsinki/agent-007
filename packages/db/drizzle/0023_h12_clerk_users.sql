ALTER TABLE "user" ADD COLUMN "clerk_user_id" text;--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_clerk_user_id_unique" UNIQUE("clerk_user_id");--> statement-breakpoint
-- Task H12 (decision #158): several people can sign in through Clerk, so the "at most one user" index of migration 0002 goes. A workspace still has one
-- owner (memberships_one_owner_per_workspace) and one workspace exists (workspaces_single); every other user is an `operator` member.
DROP INDEX IF EXISTS "user_single_owner";
