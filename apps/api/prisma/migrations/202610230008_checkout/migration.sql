-- Checkout agreements and source lineage are additive. Legacy orders/items keep
-- null lineage; existing paid, financial and audit guards remain unchanged.
BEGIN;

-- Hold off payment writers between the duplicate preflight and index creation.
-- Abort before schema changes and never repair/delete existing financial rows.
LOCK TABLE "Payment" IN SHARE ROW EXCLUSIVE MODE;
DO $$
DECLARE
  duplicate_checkouts bigint;
  duplicate_open_attempts bigint;
BEGIN
  SELECT count(*), COALESCE(sum(open_count), 0)
    INTO duplicate_checkouts, duplicate_open_attempts
    FROM (
      SELECT count(*) AS open_count
      FROM "Payment"
      WHERE "status" IN ('PENDING', 'PROCESSING')
      GROUP BY "checkoutOrderId"
      HAVING count(*) > 1
    ) duplicates;
  IF duplicate_checkouts > 0 THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = format('Checkout migration blocked: %s checkout(s) have %s duplicate-group open payment attempts',
        duplicate_checkouts, duplicate_open_attempts),
      DETAIL = 'No financial rows were changed. Review existing PENDING/PROCESSING attempts before retrying the migration.';
  END IF;
END;
$$;

CREATE UNIQUE INDEX "Cart_id_userId_key" ON "Cart"("id", "userId");

CREATE TABLE "CheckoutQuote" (
  "id" UUID NOT NULL,
  "buyerId" UUID NOT NULL,
  "sourceCartId" UUID NOT NULL,
  "cartVersion" INTEGER NOT NULL,
  "tokenHash" CHAR(64) NOT NULL,
  "snapshot" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "CheckoutQuote_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CheckoutQuote_cart_version_positive" CHECK ("cartVersion" > 0),
  CONSTRAINT "CheckoutQuote_token_hash" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "CheckoutQuote_snapshot_version" CHECK (
    (jsonb_typeof("snapshot") = 'object' AND "snapshot" -> 'schemaVersion' = '1'::jsonb) IS TRUE
  ),
  CONSTRAINT "CheckoutQuote_five_minute_lifetime" CHECK (
    "expiresAt" > "createdAt" AND "expiresAt" = "createdAt" + INTERVAL '5 minutes'
  ),
  CONSTRAINT "CheckoutQuote_buyerId_fkey" FOREIGN KEY ("buyerId")
    REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "CheckoutQuote_sourceCartId_fkey" FOREIGN KEY ("sourceCartId")
    REFERENCES "Cart"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "CheckoutQuote_source_cart_owner_fk" FOREIGN KEY ("sourceCartId", "buyerId")
    REFERENCES "Cart"("id", "userId") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "CheckoutQuote_tokenHash_key" ON "CheckoutQuote"("tokenHash");
CREATE UNIQUE INDEX "CheckoutQuote_id_buyerId_sourceCartId_key"
  ON "CheckoutQuote"("id", "buyerId", "sourceCartId");
CREATE INDEX "CheckoutQuote_buyerId_expiresAt_idx" ON "CheckoutQuote"("buyerId", "expiresAt");
CREATE INDEX "CheckoutQuote_expiresAt_idx" ON "CheckoutQuote"("expiresAt");

ALTER TABLE "CheckoutOrder"
  ADD COLUMN "quoteId" UUID,
  ADD COLUMN "sourceCartId" UUID,
  ADD CONSTRAINT "CheckoutOrder_source_lineage_pair" CHECK (
    ("quoteId" IS NULL) = ("sourceCartId" IS NULL)
  ),
  ADD CONSTRAINT "CheckoutOrder_quoteId_fkey" FOREIGN KEY ("quoteId")
    REFERENCES "CheckoutQuote"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "CheckoutOrder_sourceCartId_fkey" FOREIGN KEY ("sourceCartId")
    REFERENCES "Cart"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "CheckoutOrder_source_cart_owner_fk" FOREIGN KEY ("sourceCartId", "buyerId")
    REFERENCES "Cart"("id", "userId") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "CheckoutOrder_quote_owner_cart_fk" FOREIGN KEY ("quoteId", "buyerId", "sourceCartId")
    REFERENCES "CheckoutQuote"("id", "buyerId", "sourceCartId") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE UNIQUE INDEX "CheckoutOrder_quoteId_key" ON "CheckoutOrder"("quoteId");

-- No backfill from current private store data and no source CartItem foreign key.
ALTER TABLE "StoreOrder" ADD COLUMN "storeNameSnapshot" VARCHAR(100);
ALTER TABLE "StoreOrder" ADD CONSTRAINT "StoreOrder_store_name_snapshot" CHECK (
  "storeNameSnapshot" IS NULL OR length(btrim("storeNameSnapshot")) BETWEEN 1 AND 100
);
ALTER TABLE "OrderItem" ADD COLUMN "sourceCartItemId" UUID;
-- PostgreSQL's default NULL-distinct uniqueness preserves all legacy null rows.
CREATE UNIQUE INDEX "OrderItem_storeOrderId_sourceCartItemId_key"
  ON "OrderItem"("storeOrderId", "sourceCartItemId");

-- Reuse the existing field-level guard without changing any prior trigger or
-- function. No-op updates remain allowed, but null lineage cannot be invented later.
CREATE TRIGGER "CheckoutQuote_agreement_immutable" BEFORE UPDATE ON "CheckoutQuote"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity(
    'id', 'buyerId', 'sourceCartId', 'cartVersion', 'tokenHash', 'snapshot', 'createdAt', 'expiresAt'
  );
CREATE TRIGGER "CheckoutOrder_source_lineage_immutable" BEFORE UPDATE ON "CheckoutOrder"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('quoteId', 'sourceCartId');
CREATE TRIGGER "OrderItem_source_lineage_immutable" BEFORE UPDATE ON "OrderItem"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('sourceCartItemId');
CREATE TRIGGER "StoreOrder_store_name_snapshot_immutable" BEFORE UPDATE ON "StoreOrder"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('storeNameSnapshot');

CREATE UNIQUE INDEX "Payment_one_open_attempt"
  ON "Payment"("checkoutOrderId") WHERE "status" IN ('PENDING', 'PROCESSING');

COMMIT;
