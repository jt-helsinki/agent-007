-- Hand-written (drizzle-kit cannot express triggers, functions or an index on a constant). Idempotent: every statement can run
-- twice (a test runs this file twice).
--
-- Scope of what the database enforces here: the append-only / immutable / set-once triggers and the no-TRUNCATE rule hold
-- against the APP ROLE (marketplace_app). The owner and any superuser are trusted: they can TRUNCATE, ALTER ... DISABLE TRIGGER,
-- or set session_replication_role = replica. Migrations run as the owner; the sanctioned way to backfill an immutable table is
-- DISABLE TRIGGER inside a migration, treated as a destructive change that needs approval (AGENTS.md, Data model).

-- 1. Trigger functions, re-created with a pinned search_path (pg_temp last, so a temporary object cannot shadow a catalog one).
--    These replace the versions from 0004, whose bodies are unchanged except for SET search_path.
CREATE OR REPLACE FUNCTION "reject_row_mutation"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END
$$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION "reject_immutable_column_change"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  col text;
BEGIN
  FOREACH col IN ARRAY TG_ARGV LOOP
    IF to_jsonb(NEW) -> col IS DISTINCT FROM to_jsonb(OLD) -> col THEN
      RAISE EXCEPTION '%.% is immutable', TG_TABLE_NAME, col
        USING ERRCODE = 'restrict_violation';
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;--> statement-breakpoint

-- Set-once columns: may change from NULL to a value, never afterwards (listing_revisions.approved_by / approved_at).
CREATE OR REPLACE FUNCTION "reject_set_once_column_change"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  col text;
BEGIN
  FOREACH col IN ARRAY TG_ARGV LOOP
    IF to_jsonb(OLD) -> col <> 'null'::jsonb AND to_jsonb(NEW) -> col IS DISTINCT FROM to_jsonb(OLD) -> col THEN
      RAISE EXCEPTION '%.% can be set only once', TG_TABLE_NAME, col
        USING ERRCODE = 'restrict_violation';
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION "set_updated_at"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;--> statement-breakpoint

-- 2. Financial entries are append-only like the ledger: a correction is a new 'adjustment' entry.
DROP TRIGGER IF EXISTS "financial_entries_immutable" ON "financial_entries";--> statement-breakpoint
CREATE TRIGGER "financial_entries_immutable"
  BEFORE UPDATE OR DELETE ON "financial_entries"
  FOR EACH ROW EXECUTE FUNCTION "reject_row_mutation"();--> statement-breakpoint

-- 3. Listing revisions: never deleted, approval is set once (the payload guard from 0004 stays).
DROP TRIGGER IF EXISTS "listing_revisions_no_delete" ON "listing_revisions";--> statement-breakpoint
CREATE TRIGGER "listing_revisions_no_delete"
  BEFORE DELETE ON "listing_revisions"
  FOR EACH ROW EXECUTE FUNCTION "reject_row_mutation"();--> statement-breakpoint

DROP TRIGGER IF EXISTS "listing_revisions_set_once" ON "listing_revisions";--> statement-breakpoint
CREATE TRIGGER "listing_revisions_set_once"
  BEFORE UPDATE ON "listing_revisions"
  FOR EACH ROW EXECUTE FUNCTION "reject_set_once_column_change"('approved_by', 'approved_at');--> statement-breakpoint

-- 4. One workspace (decision #11): a unique index on a constant allows at most one row, mirroring user_single_owner (0002).
CREATE UNIQUE INDEX IF NOT EXISTS "workspaces_single" ON "workspaces" ((true));--> statement-breakpoint

-- 5. updated_at is maintained by the database: one trigger per public table that has an updated_at column. A table created
--    later needs its own trigger (a test lists every such table). There is deliberately NO version-increment trigger: the
--    version is bumped by the version-checked UPDATE of the application (task I02 decides the semantics).
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'updated_at' AND NOT a.attisdropped
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
    ORDER BY c.relname
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_set_updated_at', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.set_updated_at()',
      t || '_set_updated_at', t
    );
  END LOOP;
END
$$;
