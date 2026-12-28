-- Commerce integrity additions to the generated initial migration.
-- Stable status transitions and authorization remain domain-service operations.
-- Multirow financial checks are deferred so checkout/refund can be one transaction.

ALTER TABLE "CartItem"
  ADD CONSTRAINT "CartItem_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "CartItem_canonical_item_key" CHECK (
    "itemKey" = CASE WHEN "variantId" IS NULL
      THEN 'product:' || "productId"::text ELSE 'variant:' || "variantId"::text END
  );

ALTER TABLE "CheckoutOrder"
  ADD CONSTRAINT "CheckoutOrder_amount_currency_version" CHECK (
    "totalAmountMinor" >= 0 AND "currency" = 'UAH' AND "version" >= 0
  ),
  ADD CONSTRAINT "CheckoutOrder_expiry" CHECK ("expiresAt" > "createdAt"),
  ADD CONSTRAINT "CheckoutOrder_paid_fields" CHECK (
    ("status" = 'PAID' AND "paidAt" IS NOT NULL AND "successfulPaymentId" IS NOT NULL)
    OR ("status" <> 'PAID' AND "paidAt" IS NULL AND "successfulPaymentId" IS NULL)
  ),
  ADD CONSTRAINT "CheckoutOrder_successful_payment_checkout_fk"
    FOREIGN KEY ("successfulPaymentId", "id")
    REFERENCES "Payment" ("id", "checkoutOrderId")
    ON DELETE RESTRICT ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE "CheckoutDeliverySnapshot"
  ADD CONSTRAINT "CheckoutDeliverySnapshot_destination_required" CHECK (
    ("deliveryMethod" = 'BRANCH' AND COALESCE(length(btrim("branchNumber")), 0) > 0)
    OR ("deliveryMethod" = 'COURIER' AND COALESCE(length(btrim("addressLine")), 0) > 0)
  ),
  ADD CONSTRAINT "CheckoutDeliverySnapshot_recipient_required" CHECK (
    length(btrim("recipientFirstName")) > 0 AND length(btrim("recipientLastName")) > 0
    AND length(btrim("recipientPhone")) > 0 AND length(btrim("recipientEmail")) > 0
    AND length(btrim("city")) > 0 AND length(btrim("requestedCarrier")) > 0
  );

ALTER TABLE "StoreOrder"
  ADD CONSTRAINT "StoreOrder_financial_snapshot" CHECK (
    "itemsSubtotalMinor" >= 0 AND "platformFeeMinor" >= 0 AND "sellerAmountMinor" >= 0
    AND "commissionRateBps" BETWEEN 0 AND 10000 AND "currency" = 'UAH'
    AND "platformFeeMinor"::numeric + "sellerAmountMinor"::numeric = "itemsSubtotalMinor"::numeric
    AND "platformFeeMinor"::numeric = div("itemsSubtotalMinor"::numeric * "commissionRateBps" + 5000, 10000)
  ),
  ADD CONSTRAINT "StoreOrder_sequence_version" CHECK ("sequenceNumber" > 0 AND "version" >= 0);

ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_financial_snapshot" CHECK (
    "quantity" > 0 AND "unitPriceMinor" >= 0 AND "regularUnitPriceMinor" >= "unitPriceMinor"
    AND "discountMinor" >= 0 AND "lineTotalMinor" >= 0 AND "currency" = 'UAH'
    AND "discountMinor"::numeric = "regularUnitPriceMinor"::numeric - "unitPriceMinor"::numeric
    AND "lineTotalMinor"::numeric = "unitPriceMinor"::numeric * "quantity"::numeric
  ),
  ADD CONSTRAINT "OrderItem_selected_options_object" CHECK (jsonb_typeof("selectedOptions") = 'object');

ALTER TABLE "Payment"
  ADD CONSTRAINT "Payment_amount_currency_version" CHECK (
    "totalAmountMinor" >= 0 AND "currency" = 'UAH' AND "version" >= 0
    AND length(btrim("provider")) > 0 AND length(btrim("idempotencyKey")) > 0
  ),
  ADD CONSTRAINT "Payment_paid_at_status" CHECK (
    ("status" IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')) = ("paidAt" IS NOT NULL)
  );

-- paidAt remains non-null through refunds, so refunding cannot permit a second capture.
CREATE UNIQUE INDEX "Payment_one_successful_attempt"
  ON "Payment" ("checkoutOrderId") WHERE "paidAt" IS NOT NULL;
CREATE UNIQUE INDEX "Payment_provider_external_id_unique"
  ON "Payment" ("provider", "providerPaymentId") WHERE "providerPaymentId" IS NOT NULL;

ALTER TABLE "PaymentAllocation"
  ADD CONSTRAINT "PaymentAllocation_store_order_store_fk"
    FOREIGN KEY ("storeOrderId", "storeId") REFERENCES "StoreOrder" ("id", "storeId")
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "PaymentAllocation_financial_snapshot" CHECK (
    "grossAmountMinor" >= 0 AND "platformFeeMinor" >= 0 AND "sellerAmountMinor" >= 0
    AND "commissionRateBps" BETWEEN 0 AND 10000 AND "currency" = 'UAH' AND "version" >= 0
    AND "platformFeeMinor"::numeric + "sellerAmountMinor"::numeric = "grossAmountMinor"::numeric
    AND "platformFeeMinor"::numeric = div("grossAmountMinor"::numeric * "commissionRateBps" + 5000, 10000)
  );
-- Same-checkout FKs for payment and order are generated from the Prisma composites.

ALTER TABLE "Shipment"
  ADD CONSTRAINT "Shipment_tracking_requires_carrier" CHECK (
    "trackingNumber" IS NULL OR
    (length(btrim("trackingNumber")) > 0 AND COALESCE(length(btrim("carrier")), 0) > 0)
  ),
  ADD CONSTRAINT "Shipment_shipped_fields" CHECK (
    "status" = 'PENDING' OR
    (COALESCE(length(btrim("carrier")), 0) > 0 AND COALESCE(length(btrim("trackingNumber")), 0) > 0 AND "shippedAt" IS NOT NULL)
  ),
  ADD CONSTRAINT "Shipment_received_fields" CHECK (
    "status" <> 'RECEIVED_CONFIRMED' OR "receivedConfirmedAt" IS NOT NULL
  );
CREATE UNIQUE INDEX "Shipment_carrier_tracking_unique"
  ON "Shipment" ("carrier", "trackingNumber") WHERE "trackingNumber" IS NOT NULL;

ALTER TABLE "OrderCancellation"
  ADD CONSTRAINT "OrderCancellation_previous_status" CHECK ("previousStatus" IN ('PAID', 'CONFIRMED', 'PROCESSING')),
  ADD CONSTRAINT "OrderCancellation_actor" CHECK (("initiatedByType" = 'SYSTEM') = ("initiatedByUserId" IS NULL));

ALTER TABLE "ReturnRequest"
  ADD CONSTRAINT "ReturnRequest_other_comment" CHECK ("reason" <> 'OTHER' OR COALESCE(length(btrim("comment")), 0) > 0),
  ADD CONSTRAINT "ReturnRequest_version" CHECK ("version" >= 0),
  ADD CONSTRAINT "ReturnRequest_return_tracking_pair" CHECK (
    "returnTrackingNumber" IS NULL OR
    (length(btrim("returnTrackingNumber")) > 0 AND COALESCE(length(btrim("returnCarrier")), 0) > 0)
  ),
  ADD CONSTRAINT "ReturnRequest_refund_requires_receipt" CHECK (
    "status" <> 'REFUNDED' OR ("returnReceivedAt" IS NOT NULL AND "refundedAt" IS NOT NULL)
  ),
  ADD CONSTRAINT "ReturnRequest_restock_requires_receipt" CHECK (
    ("restockDecision" = 'PENDING' OR "returnReceivedAt" IS NOT NULL)
    AND ("restockedAt" IS NULL OR ("restockDecision" = 'RESTOCK' AND "returnReceivedAt" IS NOT NULL))
  );

ALTER TABLE "Dispute"
  ADD CONSTRAINT "Dispute_resolution_state" CHECK (
    ("status" = 'RESOLVED' AND "decision" IS NOT NULL AND "resolvedAt" IS NOT NULL
      AND COALESCE(length(btrim("decisionReason")), 0) > 0)
    OR ("status" <> 'RESOLVED' AND "decision" IS NULL AND "resolvedAt" IS NULL)
  ),
  ADD CONSTRAINT "Dispute_return_decision" CHECK (
    NOT "returnRequired" OR ("decision" IS NOT NULL AND "decision" = 'BUYER')
  ),
  ADD CONSTRAINT "Dispute_description_version" CHECK (length(btrim("description")) > 0 AND "version" >= 0);

ALTER TABLE "DisputeEvidence"
  ADD CONSTRAINT "DisputeEvidence_content_required" CHECK (
    "messageId" IS NOT NULL OR COALESCE(length(btrim("imageUrl")), 0) > 0
    OR COALESCE(length(btrim("storageKey")), 0) > 0 OR COALESCE(length(btrim("description")), 0) > 0
  );

ALTER TABLE "OrderStatusHistory"
  ADD CONSTRAINT "OrderStatusHistory_actor" CHECK (("actorType" = 'SYSTEM') = ("actorUserId" IS NULL)),
  ADD CONSTRAINT "OrderStatusHistory_changed" CHECK ("fromStatus" IS NULL OR "fromStatus" <> "toStatus");
ALTER TABLE "PaymentAllocationStatusHistory"
  ADD CONSTRAINT "PaymentAllocationStatusHistory_actor" CHECK (("actorType" = 'SYSTEM') = ("actorUserId" IS NULL)),
  ADD CONSTRAINT "PaymentAllocationStatusHistory_changed" CHECK ("fromStatus" IS NULL OR "fromStatus" <> "toStatus");

ALTER TABLE "InventoryMovement"
  ADD CONSTRAINT "InventoryMovement_exactly_one_target" CHECK (("productId" IS NOT NULL)::integer + ("variantId" IS NOT NULL)::integer = 1),
  ADD CONSTRAINT "InventoryMovement_balance" CHECK (
    "quantityBefore" >= 0 AND "quantityAfter" >= 0
    AND "quantityAfter"::numeric = "quantityBefore"::numeric + "quantityDelta"::numeric
  ),
  ADD CONSTRAINT "InventoryMovement_reason_direction" CHECK (
    ("reason" = 'INITIAL_STOCK' AND "quantityBefore" = 0 AND "quantityDelta" >= 0)
    OR ("reason" = 'SELLER_ADJUSTMENT' AND "quantityDelta" <> 0)
    OR ("reason" = 'PAYMENT_CAPTURE' AND "quantityDelta" < 0 AND "orderItemId" IS NOT NULL)
    OR ("reason" IN ('ORDER_CANCELLATION', 'RETURN_RESTOCK') AND "quantityDelta" > 0 AND "orderItemId" IS NOT NULL)
  ),
  ADD CONSTRAINT "InventoryMovement_operation_key" CHECK (length(btrim("operationKey")) > 0);

CREATE UNIQUE INDEX "InventoryMovement_one_capture_per_item"
  ON "InventoryMovement" ("orderItemId") WHERE "reason" = 'PAYMENT_CAPTURE';
CREATE UNIQUE INDEX "InventoryMovement_one_restore_per_item"
  ON "InventoryMovement" ("orderItemId") WHERE "reason" IN ('ORDER_CANCELLATION', 'RETURN_RESTOCK');

ALTER TABLE "IdempotencyRecord"
  ADD CONSTRAINT "IdempotencyRecord_identity_hash" CHECK (
    length(btrim("scope")) > 0 AND length(btrim("key")) > 0 AND "requestHash" ~ '^[0-9a-f]{64}$'
  ),
  ADD CONSTRAINT "IdempotencyRecord_lease_expiry" CHECK (
    "lockedUntil" > "processingStartedAt" AND "expiresAt" > "createdAt"
  ),
  ADD CONSTRAINT "IdempotencyRecord_result_state" CHECK (
    ("status" = 'PROCESSING' AND "completedAt" IS NULL AND "responseStatus" IS NULL AND "responseBody" IS NULL)
    OR ("status" IN ('SUCCEEDED', 'FAILED') AND "completedAt" IS NOT NULL
      AND "responseStatus" IS NOT NULL AND "responseStatus" BETWEEN 100 AND 599)
  );

CREATE FUNCTION commerce_reject_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = TG_TABLE_NAME || ' is append-only';
END;
$$;
CREATE TRIGGER "OrderStatusHistory_append_only" BEFORE UPDATE OR DELETE ON "OrderStatusHistory"
  FOR EACH ROW EXECUTE FUNCTION commerce_reject_audit_mutation();
CREATE TRIGGER "PaymentAllocationStatusHistory_append_only" BEFORE UPDATE OR DELETE ON "PaymentAllocationStatusHistory"
  FOR EACH ROW EXECUTE FUNCTION commerce_reject_audit_mutation();
CREATE TRIGGER "InventoryMovement_append_only" BEFORE UPDATE OR DELETE ON "InventoryMovement"
  FOR EACH ROW EXECUTE FUNCTION commerce_reject_audit_mutation();

CREATE FUNCTION commerce_check_inventory_target() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  purchased "OrderItem"%ROWTYPE;
BEGIN
  IF NEW."productId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "Product" p
    WHERE p."id" = NEW."productId" AND p."storeId" = NEW."storeId" AND NOT p."hasVariants"
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'InventoryMovement product target must be a simple product in its store';
  END IF;
  IF NEW."orderItemId" IS NOT NULL THEN
    SELECT * INTO purchased FROM "OrderItem" WHERE "id" = NEW."orderItemId";
    IF NOT FOUND OR purchased."storeId" <> NEW."storeId"
      OR (NEW."productId" IS NOT NULL AND
        (purchased."productId" <> NEW."productId" OR purchased."variantId" IS NOT NULL))
      OR (NEW."variantId" IS NOT NULL AND purchased."variantId" IS DISTINCT FROM NEW."variantId") THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'InventoryMovement target must match its OrderItem and store';
    END IF;
    IF NEW."reason" IN ('PAYMENT_CAPTURE', 'ORDER_CANCELLATION', 'RETURN_RESTOCK')
      AND abs(NEW."quantityDelta"::bigint) <> purchased."quantity"::bigint THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'InventoryMovement must cover the entire purchased quantity';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "InventoryMovement_target_consistency" BEFORE INSERT ON "InventoryMovement"
  FOR EACH ROW EXECUTE FUNCTION commerce_check_inventory_target();

CREATE FUNCTION commerce_preserve_movement_order_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW."storeId", NEW."productId", NEW."variantId", NEW."quantity")
    IS DISTINCT FROM ROW(OLD."storeId", OLD."productId", OLD."variantId", OLD."quantity")
    AND EXISTS (SELECT 1 FROM "InventoryMovement" WHERE "orderItemId" = OLD."id") THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'An OrderItem with inventory history cannot change its target or quantity';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "OrderItem_preserve_inventory_history" BEFORE UPDATE ON "OrderItem"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_movement_order_item();

-- Preserve the paid attempt even if it subsequently becomes fully refunded.
CREATE FUNCTION commerce_preserve_paid_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'Payment' AND OLD."paidAt" IS NOT NULL THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A successful payment cannot be deleted';
    END IF;
    IF ROW(NEW."id", NEW."checkoutOrderId", NEW."totalAmountMinor", NEW."currency", NEW."paidAt")
      IS DISTINCT FROM ROW(OLD."id", OLD."checkoutOrderId", OLD."totalAmountMinor", OLD."currency", OLD."paidAt") THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Successful payment identity and amount are immutable';
    END IF;
  ELSIF TG_TABLE_NAME = 'CheckoutOrder' AND OLD."paidAt" IS NOT NULL THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A paid checkout cannot be deleted';
    END IF;
    IF ROW(NEW."id", NEW."buyerId", NEW."totalAmountMinor", NEW."currency", NEW."paidAt", NEW."successfulPaymentId")
      IS DISTINCT FROM ROW(OLD."id", OLD."buyerId", OLD."totalAmountMinor", OLD."currency", OLD."paidAt", OLD."successfulPaymentId") THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Paid checkout identity and successful payment are immutable';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Payment_preserve_paid_identity" BEFORE UPDATE OR DELETE ON "Payment"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_paid_identity();
CREATE TRIGGER "CheckoutOrder_preserve_paid_identity" BEFORE UPDATE OR DELETE ON "CheckoutOrder"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_paid_identity();

-- Validate final current rows, not NEW images queued before later updates in the transaction.
CREATE FUNCTION commerce_validate_checkout(target_id uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  checkout "CheckoutOrder"%ROWTYPE;
  successful "Payment"%ROWTYPE;
  allocation_count bigint;
  refunded_count bigint;
BEGIN
  SELECT * INTO checkout FROM "CheckoutOrder" WHERE "id" = target_id;
  IF NOT FOUND THEN RETURN; END IF;

  IF checkout."totalAmountMinor"::numeric <> (
    SELECT COALESCE(sum(o."itemsSubtotalMinor"::numeric), 0) FROM "StoreOrder" o WHERE o."checkoutOrderId" = target_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Checkout total must equal the sum of StoreOrder subtotals';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "StoreOrder" o WHERE o."checkoutOrderId" = target_id
    AND o."itemsSubtotalMinor"::numeric <> (
      SELECT COALESCE(sum(i."lineTotalMinor"::numeric), 0) FROM "OrderItem" i WHERE i."storeOrderId" = o."id"
    )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'StoreOrder subtotal must equal its OrderItem totals';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Payment" p WHERE p."checkoutOrderId" = target_id
    AND (p."totalAmountMinor" <> checkout."totalAmountMinor" OR p."currency" <> checkout."currency")
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Payment amount and currency must match checkout';
  END IF;

  IF checkout."successfulPaymentId" IS NOT NULL THEN
    SELECT * INTO successful FROM "Payment" WHERE "id" = checkout."successfulPaymentId";
    IF NOT FOUND OR successful."checkoutOrderId" <> target_id OR successful."paidAt" IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Checkout successfulPaymentId must reference its own paid attempt';
    END IF;
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Payment" p WHERE p."checkoutOrderId" = target_id AND p."paidAt" IS NOT NULL
    AND (checkout."status" <> 'PAID' OR checkout."successfulPaymentId" IS DISTINCT FROM p."id")
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Every paid attempt must be the successful payment of its checkout';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "PaymentAllocation" a
    JOIN "StoreOrder" o ON o."id" = a."storeOrderId"
    WHERE a."checkoutOrderId" = target_id AND (
      a."paymentId" IS DISTINCT FROM checkout."successfulPaymentId"
      OR a."storeId" <> o."storeId" OR a."grossAmountMinor" <> o."itemsSubtotalMinor"
      OR a."commissionRateBps" <> o."commissionRateBps" OR a."platformFeeMinor" <> o."platformFeeMinor"
      OR a."sellerAmountMinor" <> o."sellerAmountMinor" OR a."currency" <> o."currency"
    )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PaymentAllocation must match its order snapshot and successful payment';
  END IF;

  IF checkout."successfulPaymentId" IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM "StoreOrder" o WHERE o."checkoutOrderId" = target_id)
      OR EXISTS (
        SELECT 1 FROM "StoreOrder" o LEFT JOIN "PaymentAllocation" a ON a."storeOrderId" = o."id"
        WHERE o."checkoutOrderId" = target_id AND a."id" IS NULL
      ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A paid checkout requires an allocation for every StoreOrder';
    END IF;
    SELECT count(*), count(*) FILTER (WHERE "status" = 'REFUNDED') INTO allocation_count, refunded_count
      FROM "PaymentAllocation" WHERE "paymentId" = successful."id";
    IF (refunded_count = 0 AND successful."status" <> 'PAID')
      OR (refunded_count = allocation_count AND successful."status" <> 'REFUNDED')
      OR (refunded_count > 0 AND refunded_count < allocation_count AND successful."status" <> 'PARTIALLY_REFUNDED') THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Parent payment status must reflect the refunded allocations';
    END IF;
  END IF;
END;
$$;

CREATE FUNCTION commerce_deferred_financial_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  old_checkout uuid;
  new_checkout uuid;
BEGIN
  IF TG_TABLE_NAME = 'CheckoutOrder' THEN
    IF TG_OP <> 'INSERT' THEN old_checkout := OLD."id"; END IF;
    IF TG_OP <> 'DELETE' THEN new_checkout := NEW."id"; END IF;
  ELSIF TG_TABLE_NAME = 'OrderItem' THEN
    IF TG_OP <> 'INSERT' THEN
      SELECT "checkoutOrderId" INTO old_checkout FROM "StoreOrder" WHERE "id" = OLD."storeOrderId";
    END IF;
    IF TG_OP <> 'DELETE' THEN
      SELECT "checkoutOrderId" INTO new_checkout FROM "StoreOrder" WHERE "id" = NEW."storeOrderId";
    END IF;
  ELSE
    IF TG_OP <> 'INSERT' THEN old_checkout := OLD."checkoutOrderId"; END IF;
    IF TG_OP <> 'DELETE' THEN new_checkout := NEW."checkoutOrderId"; END IF;
  END IF;
  IF old_checkout IS NOT NULL THEN PERFORM commerce_validate_checkout(old_checkout); END IF;
  IF new_checkout IS NOT NULL AND new_checkout IS DISTINCT FROM old_checkout THEN
    PERFORM commerce_validate_checkout(new_checkout);
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "CheckoutOrder_financial_consistency" AFTER INSERT OR UPDATE OR DELETE ON "CheckoutOrder"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_deferred_financial_guard();
CREATE CONSTRAINT TRIGGER "StoreOrder_financial_consistency" AFTER INSERT OR UPDATE OR DELETE ON "StoreOrder"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_deferred_financial_guard();
CREATE CONSTRAINT TRIGGER "OrderItem_financial_consistency" AFTER INSERT OR UPDATE OR DELETE ON "OrderItem"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_deferred_financial_guard();
CREATE CONSTRAINT TRIGGER "Payment_financial_consistency" AFTER INSERT OR UPDATE OR DELETE ON "Payment"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_deferred_financial_guard();
CREATE CONSTRAINT TRIGGER "PaymentAllocation_financial_consistency" AFTER INSERT OR UPDATE OR DELETE ON "PaymentAllocation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_deferred_financial_guard();

CREATE FUNCTION commerce_preserve_paid_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target_checkout uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF TG_TABLE_NAME = 'OrderItem' THEN
      SELECT "checkoutOrderId" INTO target_checkout FROM "StoreOrder" WHERE "id" = NEW."storeOrderId";
    ELSE
      target_checkout := NEW."checkoutOrderId";
    END IF;
    IF EXISTS (SELECT 1 FROM "CheckoutOrder" WHERE "id" = target_checkout AND "paidAt" IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A paid checkout cannot receive new order snapshots';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'OrderItem' THEN
    SELECT "checkoutOrderId" INTO target_checkout FROM "StoreOrder" WHERE "id" = OLD."storeOrderId";
  ELSE
    target_checkout := OLD."checkoutOrderId";
  END IF;
  IF EXISTS (SELECT 1 FROM "CheckoutOrder" WHERE "id" = target_checkout AND "paidAt" IS NOT NULL) THEN
    IF TG_TABLE_NAME <> 'StoreOrder' OR TG_OP = 'DELETE' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A paid order snapshot cannot be changed or deleted';
    END IF;
    IF ROW(NEW."id", NEW."checkoutOrderId", NEW."storeId", NEW."buyerId", NEW."currency", NEW."itemsSubtotalMinor",
           NEW."commissionRateBps", NEW."platformFeeMinor", NEW."sellerAmountMinor", NEW."publicNumber", NEW."sequenceNumber")
      IS DISTINCT FROM ROW(OLD."id", OLD."checkoutOrderId", OLD."storeId", OLD."buyerId", OLD."currency", OLD."itemsSubtotalMinor",
           OLD."commissionRateBps", OLD."platformFeeMinor", OLD."sellerAmountMinor", OLD."publicNumber", OLD."sequenceNumber") THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'StoreOrder paid financial snapshot is immutable';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "OrderItem_paid_snapshot_immutable" BEFORE INSERT OR UPDATE OR DELETE ON "OrderItem"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_paid_snapshot();
CREATE TRIGGER "CheckoutDeliverySnapshot_paid_snapshot_immutable" BEFORE INSERT OR UPDATE OR DELETE ON "CheckoutDeliverySnapshot"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_paid_snapshot();
CREATE TRIGGER "StoreOrder_paid_snapshot_immutable" BEFORE INSERT OR UPDATE OR DELETE ON "StoreOrder"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_paid_snapshot();

-- Additive Block 11 shipment guards (migration 202610230010_fulfillment).
-- Preserve actual dispatch facts. Order authorization and dispute/return
-- predicates remain transactional domain operations, not row-local checks.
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


/*
Block 12 reference snapshot: migration 202610240011_resolution_evidence.
The additive migration is the sole execution path. This comment preserves its
exact scope guards without applying them twice when reading base SQL sources.
Columns, foreign keys and indexes are defined by that migration and Prisma.

-- BEGIN commerce resolution evidence guards (mirrored in commerce-constraints.sql).
-- Private evidence scope depends on stable complaint identity and participants.
-- Assignment and resolution fields remain writable by their named services;
-- this guard deliberately introduces no dispute state-transition graph.
CREATE FUNCTION commerce_preserve_dispute() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Dispute history cannot be deleted';
  END IF;
  IF ROW(NEW."id", NEW."publicNumber", NEW."storeOrderId", NEW."storeId", NEW."buyerId",
         NEW."openedByUserId", NEW."openedAt", NEW."createdAt", NEW."reason", NEW."description")
    IS DISTINCT FROM
     ROW(OLD."id", OLD."publicNumber", OLD."storeOrderId", OLD."storeId", OLD."buyerId",
         OLD."openedByUserId", OLD."openedAt", OLD."createdAt", OLD."reason", OLD."description") THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Dispute identity and original complaint are immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Dispute_preserve_complaint" BEFORE UPDATE OR DELETE ON "Dispute"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_dispute();

-- INSERT-only validation deliberately leaves existing unverified legacy evidence
-- readable. No URL/key backfill or all-row verification invents registry provenance.
CREATE FUNCTION commerce_check_dispute_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE upload "UploadedFile"%ROWTYPE; dispute_buyer uuid; store_owner uuid;
BEGIN
  SELECT d."buyerId", s."ownerId" INTO dispute_buyer, store_owner
  FROM "Dispute" d JOIN "Store" s ON s."id" = d."storeId" WHERE d."id" = NEW."disputeId";
  IF NOT FOUND OR (NEW."uploadedByUserId" IS DISTINCT FROM dispute_buyer
    AND NEW."uploadedByUserId" IS DISTINCT FROM store_owner) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Dispute evidence uploader must be its buyer or store owner';
  END IF;
  IF NEW."messageId" IS NOT NULL OR NEW."imageUrl" IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'New dispute evidence accepts text or verified uploads only';
  END IF;
  IF NEW."uploadedFileId" IS NULL THEN
    IF NEW."storageKey" IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'New dispute image evidence requires a verified upload';
    END IF;
  ELSE
    -- Serialize attachment against tombstoning; the service takes the parent
    -- order/dispute locks before this upload lock and supplies current state guards.
    SELECT * INTO upload FROM "UploadedFile" WHERE "id" = NEW."uploadedFileId" FOR SHARE;
    IF NOT FOUND OR upload."deletedAt" IS NOT NULL
      OR upload."purpose" IS DISTINCT FROM 'DISPUTE_EVIDENCE' OR upload."productId" IS NOT NULL
      OR upload."disputeId" IS DISTINCT FROM NEW."disputeId"
      OR upload."ownerUserId" IS DISTINCT FROM NEW."uploadedByUserId"
      OR upload."storageKey" IS DISTINCT FROM NEW."storageKey" THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Dispute image must match its live verified upload, dispute and uploader';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "DisputeEvidence_verified_upload" BEFORE INSERT ON "DisputeEvidence"
  FOR EACH ROW EXECUTE FUNCTION commerce_check_dispute_evidence();
CREATE TRIGGER "DisputeEvidence_append_only" BEFORE UPDATE OR DELETE ON "DisputeEvidence"
  FOR EACH ROW EXECUTE FUNCTION commerce_reject_audit_mutation();
-- END commerce resolution evidence guards.
*/

/*
Block 13 reference snapshot: migration 202610240012_returns.
The additive migration is the sole execution path. Columns, table, foreign keys
and indexes are defined by that migration and Prisma; no legacy history is invented.

-- BEGIN commerce return guards (mirrored in commerce-constraints.sql).
ALTER TABLE "DisputeEvidence" ADD CONSTRAINT "DisputeEvidence_phase"
  CHECK ("phase" IN ('DISPUTE', 'RETURN_RECEIPT'));
-- Existing verified-upload and append-only triggers also protect the new phase.
-- UploadedFile deliberately has no phase: phase belongs to the attachment.

ALTER TABLE "ReturnRequestEvent"
  ADD CONSTRAINT "ReturnRequestEvent_version" CHECK ("returnVersion" >= 0),
  ADD CONSTRAINT "ReturnRequestEvent_actor" CHECK (("actorType" = 'SYSTEM') = ("actorUserId" IS NULL)),
  ADD CONSTRAINT "ReturnRequestEvent_action" CHECK ("action" IN (
    'REQUEST', 'APPROVE', 'REJECT', 'CANCEL', 'SHIP', 'RECEIVE', 'REFUND',
    'DISPUTE_LINKED', 'ADMIN_RETURN_REQUIRED', 'ADMIN_RETURN_DENIED'
  )),
  ADD CONSTRAINT "ReturnRequestEvent_metadata" CHECK (
    jsonb_typeof("metadata") = 'object'
    AND COALESCE("metadata" -> 'schemaVersion' = '1'::jsonb, false)
    AND octet_length("metadata"::text) <= 32768
  ),
  ADD CONSTRAINT "ReturnRequestEvent_changed" CHECK (
    "fromStatus" IS NULL OR "fromStatus" <> "toStatus"
    OR "action" IN ('DISPUTE_LINKED', 'ADMIN_RETURN_REQUIRED')
  ),
  ADD CONSTRAINT "ReturnRequestEvent_initial" CHECK (
    (("fromStatus" IS NULL) = ("returnVersion" = 0))
    AND ("fromStatus" IS NOT NULL OR ("action" = 'REQUEST' AND "toStatus" = 'REQUESTED')
      OR ("action" = 'ADMIN_RETURN_REQUIRED' AND "toStatus" = 'APPROVED'))
    AND ("action" <> 'REQUEST' OR ("fromStatus" IS NULL AND "toStatus" = 'REQUESTED' AND "returnVersion" = 0))
  ),
  ADD CONSTRAINT "ReturnRequestEvent_denial" CHECK (
    "action" <> 'ADMIN_RETURN_DENIED' OR (
      "actorType" = 'ADMIN' AND "fromStatus" IS NOT NULL AND "fromStatus" = 'RETURN_SHIPPED'
      AND "toStatus" = 'REJECTED' AND COALESCE(length(btrim("reason")), 0) > 0
      AND COALESCE("metadata" ->> 'finding' IN ('NOT_RECEIVED', 'RECEIPT_NOT_PROVEN', 'INVALID_TRACKING'), false)
    )
  );
CREATE TRIGGER "ReturnRequestEvent_append_only" BEFORE UPDATE OR DELETE ON "ReturnRequestEvent"
  FOR EACH ROW EXECUTE FUNCTION commerce_reject_audit_mutation();

-- Structural fact checks intentionally do not implement the actor authorization
-- or full order/allocation/dispute transition graph owned by the services.
ALTER TABLE "ReturnRequest"
  ADD CONSTRAINT "ReturnRequest_dispatch_group" CHECK (
    ("returnCarrier" IS NULL AND "returnTrackingNumber" IS NULL AND "returnShippedAt" IS NULL)
    OR (COALESCE(length(btrim("returnCarrier")), 0) > 0
      AND COALESCE(length(btrim("returnTrackingNumber")), 0) > 0 AND "returnShippedAt" IS NOT NULL
      AND "approvedAt" IS NOT NULL)
  ),
  ADD CONSTRAINT "ReturnRequest_status_facts" CHECK (
    ("status" NOT IN ('APPROVED', 'RETURN_SHIPPED', 'RETURN_RECEIVED', 'REFUNDED') OR "approvedAt" IS NOT NULL)
    AND ("status" NOT IN ('RETURN_SHIPPED', 'RETURN_RECEIVED', 'REFUNDED') OR "returnShippedAt" IS NOT NULL)
    AND ("status" <> 'RETURN_RECEIVED' OR "returnReceivedAt" IS NOT NULL)
    AND ("status" <> 'REJECTED' OR "rejectedAt" IS NOT NULL)
    AND ("status" NOT IN ('REQUESTED', 'APPROVED', 'CANCELLED') OR "returnShippedAt" IS NULL)
    AND ("returnReceivedAt" IS NULL OR "returnShippedAt" IS NOT NULL)
    AND ("refundedAt" IS NULL OR "returnReceivedAt" IS NOT NULL)
  ),
  ADD CONSTRAINT "ReturnRequest_fact_dates" CHECK (
    ("approvedAt" IS NULL OR "approvedAt" >= "requestedAt")
    AND ("rejectedAt" IS NULL OR "rejectedAt" >= "requestedAt")
    AND ("returnShippedAt" IS NULL OR "returnShippedAt" >= "requestedAt")
    AND ("returnReceivedAt" IS NULL OR "returnReceivedAt" >= "requestedAt")
    AND ("refundedAt" IS NULL OR "refundedAt" >= "requestedAt")
    AND ("restockedAt" IS NULL OR "restockedAt" >= "requestedAt")
    AND ("returnShippedAt" IS NULL OR "returnShippedAt" >= "approvedAt")
    AND ("returnReceivedAt" IS NULL OR "returnReceivedAt" >= "returnShippedAt")
    AND ("refundedAt" IS NULL OR "refundedAt" >= "returnReceivedAt")
    AND ("restockedAt" IS NULL OR "restockedAt" >= "returnReceivedAt")
  ),
  ADD CONSTRAINT "ReturnRequest_final_restock" CHECK (
    ("status" <> 'REFUNDED' OR ("restockDecision" <> 'PENDING'
      AND ("restockDecision" <> 'RESTOCK' OR "restockedAt" IS NOT NULL)))
    AND ("restockDecision" <> 'DO_NOT_RESTOCK' OR "restockedAt" IS NULL)
  ),
  ADD CONSTRAINT "ReturnRequest_denial_facts" CHECK (
    "status" <> 'REJECTED' OR "returnShippedAt" IS NULL OR (
      "disputeId" IS NOT NULL AND "returnReceivedAt" IS NULL AND "refundedAt" IS NULL
      AND "restockedAt" IS NULL AND "restockDecision" = 'PENDING'
    )
  );

CREATE FUNCTION commerce_preserve_return() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Return history cannot be deleted';
  END IF;
  IF ROW(NEW."id", NEW."publicNumber", NEW."storeOrderId", NEW."buyerId", NEW."storeId",
         NEW."reason", NEW."comment", NEW."requestedAt", NEW."createdAt")
    IS DISTINCT FROM ROW(OLD."id", OLD."publicNumber", OLD."storeOrderId", OLD."buyerId", OLD."storeId",
         OLD."reason", OLD."comment", OLD."requestedAt", OLD."createdAt") THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Return identity and original request are immutable';
  END IF;
  IF OLD."disputeId" IS NOT NULL AND NEW."disputeId" IS DISTINCT FROM OLD."disputeId" THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A return dispute link cannot be cleared or replaced';
  END IF;
  IF (OLD."approvedAt" IS NOT NULL AND ROW(NEW."approvedAt", NEW."approvedByUserId")
      IS DISTINCT FROM ROW(OLD."approvedAt", OLD."approvedByUserId"))
    OR (OLD."approvedByUserId" IS NOT NULL AND NEW."approvedByUserId" IS DISTINCT FROM OLD."approvedByUserId")
    OR (OLD."rejectedAt" IS NOT NULL AND NEW."rejectedAt" IS DISTINCT FROM OLD."rejectedAt")
    OR (OLD."returnCarrier" IS NOT NULL AND NEW."returnCarrier" IS DISTINCT FROM OLD."returnCarrier")
    OR (OLD."returnTrackingNumber" IS NOT NULL AND NEW."returnTrackingNumber" IS DISTINCT FROM OLD."returnTrackingNumber")
    OR (OLD."returnShippedAt" IS NOT NULL AND NEW."returnShippedAt" IS DISTINCT FROM OLD."returnShippedAt")
    OR (OLD."returnReceivedAt" IS NOT NULL AND NEW."returnReceivedAt" IS DISTINCT FROM OLD."returnReceivedAt")
    OR (OLD."refundedAt" IS NOT NULL AND NEW."refundedAt" IS DISTINCT FROM OLD."refundedAt")
    OR (OLD."restockedAt" IS NOT NULL AND NEW."restockedAt" IS DISTINCT FROM OLD."restockedAt")
    OR (OLD."restockDecision" <> 'PENDING' AND NEW."restockDecision" IS DISTINCT FROM OLD."restockDecision") THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Recorded return decisions and physical facts are immutable';
  END IF;
  IF (OLD."status" = 'REFUNDED' OR (OLD."status" = 'REJECTED' AND OLD."returnShippedAt" IS NOT NULL))
    AND (to_jsonb(NEW) - 'updatedAt') IS DISTINCT FROM (to_jsonb(OLD) - 'updatedAt') THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Final refunded or administratively denied return is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ReturnRequest_preserve_facts" BEFORE UPDATE OR DELETE ON "ReturnRequest"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_return();

-- Deferred only for the special adverse outcome: the row and its authority event
-- are written in the same transaction, in either order. Read the final current
-- row, not an intermediate queued NEW image. Ordinary workflow history coverage
-- and monetary settlement remain service-level transactional requirements.
CREATE FUNCTION commerce_validate_return_denial() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_id uuid; request "ReturnRequest"%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME = 'ReturnRequest' THEN target_id := NEW."id";
  ELSE target_id := NEW."returnRequestId"; END IF;
  SELECT * INTO request FROM "ReturnRequest" WHERE "id" = target_id;
  IF request."status" = 'REJECTED' AND request."returnShippedAt" IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM "ReturnRequestEvent" e
      WHERE e."returnRequestId" = request."id" AND e."returnVersion" = request."version"
        AND e."action" = 'ADMIN_RETURN_DENIED' AND e."actorType" = 'ADMIN'
        AND e."fromStatus" = 'RETURN_SHIPPED' AND e."toStatus" = 'REJECTED'
        AND e."metadata" ->> 'disputeId' = request."disputeId"::text
        AND e."reason" IS NOT DISTINCT FROM request."decisionReason"
        AND e."createdAt" >= request."returnShippedAt"
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Dispatched rejection requires its matching immutable Admin denial event';
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'ReturnRequestEvent' THEN
    IF NEW."returnVersion" > request."version" OR NEW."createdAt" < request."requestedAt" THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Return event version and date must belong to its request';
    END IF;
    IF NEW."action" = 'ADMIN_RETURN_DENIED' AND (
      request."status" <> 'REJECTED' OR request."returnShippedAt" IS NULL
      OR NEW."returnVersion" <> request."version"
      OR NEW."metadata" ->> 'disputeId' IS DISTINCT FROM request."disputeId"::text
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Admin denial event must describe the final dispatched rejection';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "ReturnRequest_denial_trace" AFTER INSERT OR UPDATE ON "ReturnRequest"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_validate_return_denial();
CREATE CONSTRAINT TRIGGER "ReturnRequestEvent_structural_consistency" AFTER INSERT ON "ReturnRequestEvent"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_validate_return_denial();

-- Reuse the complaint/no-delete trigger from Block 12. A conditional BUYER
-- decision remains final even when evidence or receipt adjudication adds a version.
CREATE OR REPLACE FUNCTION commerce_preserve_dispute() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Dispute history cannot be deleted';
  END IF;
  IF ROW(NEW."id", NEW."publicNumber", NEW."storeOrderId", NEW."storeId", NEW."buyerId",
         NEW."openedByUserId", NEW."openedAt", NEW."createdAt", NEW."reason", NEW."description")
    IS DISTINCT FROM
     ROW(OLD."id", OLD."publicNumber", OLD."storeOrderId", OLD."storeId", OLD."buyerId",
         OLD."openedByUserId", OLD."openedAt", OLD."createdAt", OLD."reason", OLD."description") THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Dispute identity and original complaint are immutable';
  END IF;
  IF OLD."status" = 'RESOLVED'
    AND ROW(NEW."status", NEW."decision", NEW."returnRequired", NEW."decisionReason", NEW."resolvedAt")
      IS DISTINCT FROM ROW(OLD."status", OLD."decision", OLD."returnRequired", OLD."decisionReason", OLD."resolvedAt") THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Resolved dispute decision is immutable';
  END IF;
  RETURN NEW;
END;
$$;
-- END commerce return guards.
*/
