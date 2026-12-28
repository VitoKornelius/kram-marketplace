-- Add physical-return facts and append-only history. Existing business rows are
-- validated in place; no legacy actors, events, timestamps or facts are invented.
BEGIN;

-- Keep the inspected legacy set stable until the additive guards are installed.
LOCK TABLE "ReturnRequest", "Dispute", "DisputeEvidence" IN SHARE ROW EXCLUSIVE MODE;

-- Block 12 could not execute a required-return decision. Stop for inspection if
-- an unexpected installation already has evidence for such a decision, rather
-- than guessing the phase from timestamps or silently relabelling its evidence.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "DisputeEvidence" e JOIN "Dispute" d ON d."id" = e."disputeId"
    WHERE d."returnRequired"
  ) THEN
    RAISE EXCEPTION 'Existing required-return evidence requires explicit migration review'
      USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM "ReturnRequest" WHERE "status" = 'REJECTED' AND "returnShippedAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'Existing dispatched rejection has no authoritative return-denial history'
      USING ERRCODE = '23514';
  END IF;
END;
$$;

CREATE TABLE "ReturnRequestEvent" (
  "id" UUID NOT NULL,
  "returnRequestId" UUID NOT NULL,
  "returnVersion" INTEGER NOT NULL,
  "fromStatus" "ReturnStatus",
  "toStatus" "ReturnStatus" NOT NULL,
  "action" VARCHAR(40) NOT NULL,
  "actorType" "OrderActorType" NOT NULL,
  "actorUserId" UUID,
  "reason" TEXT,
  "metadata" JSONB NOT NULL DEFAULT '{"schemaVersion":1}',
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ReturnRequestEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ReturnRequestEvent_returnRequestId_fkey" FOREIGN KEY ("returnRequestId")
    REFERENCES "ReturnRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ReturnRequestEvent_actorUserId_fkey" FOREIGN KEY ("actorUserId")
    REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
-- Version, rather than timestamp or UUID, determines semantic event order.
CREATE UNIQUE INDEX "ReturnRequestEvent_returnRequestId_returnVersion_key"
  ON "ReturnRequestEvent"("returnRequestId", "returnVersion");
CREATE INDEX "ReturnRequestEvent_actorUserId_idx" ON "ReturnRequestEvent"("actorUserId");

ALTER TABLE "DisputeEvidence" ADD COLUMN "phase" TEXT NOT NULL DEFAULT 'DISPUTE';
CREATE INDEX "DisputeEvidence_disputeId_phase_uploadedByUserId_idx"
  ON "DisputeEvidence"("disputeId", "phase", "uploadedByUserId");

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

COMMIT;
