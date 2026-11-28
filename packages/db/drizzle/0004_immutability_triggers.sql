-- Hand-written (drizzle-kit cannot express triggers). Append-only ledgers and immutable approved data are enforced by the
-- database, not by application discipline (N05, R32).
-- CREATE OR REPLACE FUNCTION and DROP TRIGGER IF EXISTS make a re-run harmless.

-- Rejects any UPDATE or DELETE of a row: inventory_movements (the stock ledger) and audit_logs.
CREATE OR REPLACE FUNCTION "reject_row_mutation"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END
$$;--> statement-breakpoint

-- Rejects an UPDATE that changes one of the columns named as trigger arguments (CREATE TRIGGER ... EXECUTE FUNCTION f('col', ...)).
CREATE OR REPLACE FUNCTION "reject_immutable_column_change"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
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

DROP TRIGGER IF EXISTS "inventory_movements_immutable" ON "inventory_movements";--> statement-breakpoint
CREATE TRIGGER "inventory_movements_immutable"
  BEFORE UPDATE OR DELETE ON "inventory_movements"
  FOR EACH ROW EXECUTE FUNCTION "reject_row_mutation"();--> statement-breakpoint

DROP TRIGGER IF EXISTS "audit_logs_immutable" ON "audit_logs";--> statement-breakpoint
CREATE TRIGGER "audit_logs_immutable"
  BEFORE UPDATE OR DELETE ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION "reject_row_mutation"();--> statement-breakpoint

DROP TRIGGER IF EXISTS "listing_revisions_guard" ON "listing_revisions";--> statement-breakpoint
CREATE TRIGGER "listing_revisions_guard"
  BEFORE UPDATE ON "listing_revisions"
  FOR EACH ROW EXECUTE FUNCTION "reject_immutable_column_change"('listing_id', 'revision_number', 'product_version', 'payload', 'schema_version', 'payload_hash');--> statement-breakpoint

DROP TRIGGER IF EXISTS "product_images_guard" ON "product_images";--> statement-breakpoint
CREATE TRIGGER "product_images_guard"
  BEFORE UPDATE ON "product_images"
  FOR EACH ROW EXECUTE FUNCTION "reject_immutable_column_change"('product_id', 'storage_key', 'sha256', 'mime', 'bytes');
