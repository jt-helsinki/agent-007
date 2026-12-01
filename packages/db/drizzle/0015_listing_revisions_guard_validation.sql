-- Hand-written (task M04). Idempotent: every statement can run twice (a test runs this file twice).
-- The validation snapshot is immutable evidence of what was checked when the revision was approved, like the payload it goes with: same
-- guard function as 0004, one more protected column.
DROP TRIGGER IF EXISTS "listing_revisions_guard" ON "listing_revisions";--> statement-breakpoint
CREATE TRIGGER "listing_revisions_guard"
  BEFORE UPDATE ON "listing_revisions"
  FOR EACH ROW EXECUTE FUNCTION "reject_immutable_column_change"('listing_id', 'revision_number', 'product_version', 'payload', 'schema_version', 'payload_hash', 'validation_snapshot');
