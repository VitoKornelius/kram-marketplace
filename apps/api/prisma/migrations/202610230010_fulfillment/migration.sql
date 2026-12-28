-- Preserve actual dispatch facts. Order authorization and dispute/return
-- predicates remain transactional domain operations, not row-local checks.
BEGIN;
ALTER TABLE "Shipment"
  ADD CONSTRAINT "Shipment_lifecycle_timestamps" CHECK (
    ("status" = 'PENDING' AND "shippedAt" IS NULL AND "receivedConfirmedAt" IS NULL)
    OR ("status" = 'SHIPPED' AND "shippedAt" IS NOT NULL AND "receivedConfirmedAt" IS NULL)
    OR ("status" = 'RECEIVED_CONFIRMED' AND "shippedAt" IS NOT NULL
      AND "receivedConfirmedAt" IS NOT NULL AND "receivedConfirmedAt" >= "shippedAt")
  );

CREATE FUNCTION marketplace_guard_shipment_facts() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" <> 'PENDING' THEN
      RAISE EXCEPTION 'Dispatched Shipment cannot be deleted'
        USING ERRCODE = '23514', CONSTRAINT = 'Shipment_dispatch_immutable';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW."id" IS DISTINCT FROM OLD."id"
    OR NEW."storeOrderId" IS DISTINCT FROM OLD."storeOrderId"
    OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'Shipment identity is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'Shipment_identity_immutable';
  END IF;

  IF OLD."status" <> 'PENDING' AND (
    NEW."carrier" IS DISTINCT FROM OLD."carrier"
    OR NEW."trackingNumber" IS DISTINCT FROM OLD."trackingNumber"
    OR NEW."shippedAt" IS DISTINCT FROM OLD."shippedAt"
    OR NEW."status" = 'PENDING'
    OR (OLD."status" = 'RECEIVED_CONFIRMED' AND (
      NEW."status" <> 'RECEIVED_CONFIRMED'
      OR NEW."receivedConfirmedAt" IS DISTINCT FROM OLD."receivedConfirmedAt"
    ))
  ) THEN
    RAISE EXCEPTION 'Shipment dispatch and acknowledged receipt facts are immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'Shipment_dispatch_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Shipment_preserve_facts"
  BEFORE UPDATE OR DELETE ON "Shipment"
  FOR EACH ROW EXECUTE FUNCTION marketplace_guard_shipment_facts();
COMMIT;
