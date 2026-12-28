-- Persistent cart concurrency and the publicly visible identity/price at first addition.
-- Legacy rows remain unknown: current private data must not become historical snapshots.
BEGIN;
ALTER TABLE "Cart" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Cart" ADD CONSTRAINT "Cart_version_positive" CHECK ("version" > 0);
ALTER TABLE "CartItem" ADD COLUMN "addedUnitPriceMinor" BIGINT;
ALTER TABLE "CartItem" ADD COLUMN "displaySnapshot" JSONB;
ALTER TABLE "CartItem" ADD CONSTRAINT "CartItem_added_price_nonnegative"
  CHECK ("addedUnitPriceMinor" IS NULL OR "addedUnitPriceMinor" >= 0);
ALTER TABLE "CartItem" ADD CONSTRAINT "CartItem_display_snapshot_object"
  CHECK ("displaySnapshot" IS NULL OR jsonb_typeof("displaySnapshot") = 'object');

CREATE FUNCTION cart_preserve_item_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."cartId" IS DISTINCT FROM OLD."cartId"
    OR NEW."productId" IS DISTINCT FROM OLD."productId" OR NEW."variantId" IS DISTINCT FROM OLD."variantId"
    OR NEW."itemKey" IS DISTINCT FROM OLD."itemKey" OR NEW."addedAt" IS DISTINCT FROM OLD."addedAt"
    OR NEW."addedUnitPriceMinor" IS DISTINCT FROM OLD."addedUnitPriceMinor"
    OR NEW."displaySnapshot" IS DISTINCT FROM OLD."displaySnapshot" THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Cart item target and first-add observation are immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER cart_item_identity_guard BEFORE UPDATE ON "CartItem"
  FOR EACH ROW EXECUTE FUNCTION cart_preserve_item_identity();
COMMIT;
