-- Hand-written (drizzle-kit cannot express triggers). Idempotent: every statement can run twice (a test runs this file twice).
--
-- Stock guard (task I02): products.on_hand and products.reserved change only through the inventory ledger. The code path
-- (packages/db/src/inventory.ts, applyInventoryMovement) opens the guard for its own UPDATE with the transaction-local setting
-- app.stock_write = 'on'. A plain UPDATE of either column (a script, a console session, a future bug) is refused.
--
-- This is an ACCIDENT guard, not a security boundary: any session, including the app role, can run set_config('app.stock_write',
-- 'on', true). It stops mistakes, not an attacker, and the owner is trusted anyway. INSERT is unaffected (a product is created with
-- its starting columns; the usual path is initial_stock). Updates that touch other columns (status, title, ...) are unaffected.

CREATE OR REPLACE FUNCTION "products_stock_guard"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.on_hand IS DISTINCT FROM OLD.on_hand OR NEW.reserved IS DISTINCT FROM OLD.reserved)
     AND coalesce(current_setting('app.stock_write', true), '') <> 'on' THEN
    RAISE EXCEPTION 'products.on_hand and products.reserved change only through the inventory ledger (applyInventoryMovement)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

DROP TRIGGER IF EXISTS "products_stock_guard" ON "products";--> statement-breakpoint
CREATE TRIGGER "products_stock_guard"
  BEFORE UPDATE ON "products"
  FOR EACH ROW EXECUTE FUNCTION "products_stock_guard"();
