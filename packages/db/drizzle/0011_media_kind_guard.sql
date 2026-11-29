-- Hand-written (task C09). Idempotent: every statement can run twice (a test runs this file twice).
-- media_kind is as immutable as the mime it goes with: same guard function as 0004, one more protected column. A video row can never
-- be turned into an image row (or back) after the fact.
DROP TRIGGER IF EXISTS "product_images_guard" ON "product_images";--> statement-breakpoint
CREATE TRIGGER "product_images_guard"
  BEFORE UPDATE ON "product_images"
  FOR EACH ROW EXECUTE FUNCTION "reject_immutable_column_change"('product_id', 'storage_key', 'sha256', 'mime', 'bytes', 'media_kind');
