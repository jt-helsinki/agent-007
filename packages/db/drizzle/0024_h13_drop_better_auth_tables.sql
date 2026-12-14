-- Task H13 (decision #158): Better Auth is gone, so its password, session and verification tables go. The `user` table stays (the Clerk mirror, migration 0023). Sessions live in Clerk.
DROP TABLE "account" CASCADE;--> statement-breakpoint
DROP TABLE "session" CASCADE;--> statement-breakpoint
DROP TABLE "verification" CASCADE;