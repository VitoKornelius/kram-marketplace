-- Add private, verified dispute image evidence without rewriting legacy records.
-- Domain authorization, versions, state transitions and evidence limits remain
-- transactional service responsibilities; these guards protect stored identities.
BEGIN;

ALTER TABLE "UploadedFile"
  ALTER COLUMN "productId" DROP NOT NULL,
  ADD COLUMN "disputeId" UUID;
ALTER TABLE "UploadedFile" ADD CONSTRAINT "UploadedFile_disputeId_fkey"
  FOREIGN KEY ("disputeId") REFERENCES "Dispute"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "UploadedFile_disputeId_createdAt_idx" ON "UploadedFile"("disputeId", "createdAt");

ALTER TABLE "DisputeEvidence" ADD COLUMN "uploadedFileId" UUID;
ALTER TABLE "DisputeEvidence" ADD CONSTRAINT "DisputeEvidence_uploadedFileId_fkey"
  FOREIGN KEY ("uploadedFileId") REFERENCES "UploadedFile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "DisputeEvidence_uploadedFileId_key" ON "DisputeEvidence"("uploadedFileId");

-- BEGIN catalog resolution evidence guards (mirrored in catalog-constraints.sql).
ALTER TABLE "UploadedFile"
  DROP CONSTRAINT "UploadedFile_verified_metadata",
  ADD CONSTRAINT "UploadedFile_verified_metadata" CHECK (
    "purpose" IN ('PRODUCT', 'DISPUTE_EVIDENCE') AND "mimeType" = 'image/webp'
    AND "sizeBytes" BETWEEN 1 AND 5242880
    AND "width" BETWEEN 1 AND 3200 AND "height" BETWEEN 1 AND 3200
    AND "sha256" ~ '^[0-9a-f]{64}$'
    AND "storageKey" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$'
  ),
  ADD CONSTRAINT "UploadedFile_exactly_one_scope" CHECK (
    ("purpose" = 'PRODUCT' AND "productId" IS NOT NULL AND "disputeId" IS NULL)
    OR ("purpose" = 'DISPUTE_EVIDENCE' AND "productId" IS NULL AND "disputeId" IS NOT NULL)
  );

-- Reuse the existing trigger, preserving immutable metadata, one-way tombstones
-- and the existing UploadedFile_no_delete trigger from the product migration.
CREATE OR REPLACE FUNCTION media_preserve_upload() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_owner uuid; dispute_buyer uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - 'deletedAt') IS DISTINCT FROM (to_jsonb(OLD) - 'deletedAt')
      OR (OLD."deletedAt" IS NOT NULL AND NEW."deletedAt" IS DISTINCT FROM OLD."deletedAt") THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Verified upload metadata and tombstones are immutable';
    END IF;
  ELSIF NEW."purpose" = 'PRODUCT' THEN
    SELECT s."ownerId" INTO current_owner FROM "Product" p JOIN "Store" s ON s."id" = p."storeId"
    WHERE p."id" = NEW."productId";
    IF NEW."ownerUserId" IS DISTINCT FROM current_owner THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'UploadedFile must belong to the owner of its product';
    END IF;
  ELSIF NEW."purpose" = 'DISPUTE_EVIDENCE' THEN
    SELECT d."buyerId", s."ownerId" INTO dispute_buyer, current_owner
    FROM "Dispute" d JOIN "Store" s ON s."id" = d."storeId" WHERE d."id" = NEW."disputeId";
    IF NOT FOUND OR (NEW."ownerUserId" IS DISTINCT FROM dispute_buyer
      AND NEW."ownerUserId" IS DISTINCT FROM current_owner) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Dispute upload must belong to its buyer or store owner';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION media_check_product_image() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE upload "UploadedFile"%ROWTYPE; current_owner uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."productId" IS DISTINCT FROM OLD."productId" THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'ProductImage cannot move to another product';
  END IF;
  -- Legacy rows may change ordering/alt text, but cannot introduce a new unverified URL/key.
  IF TG_OP = 'UPDATE' AND NEW."uploadedFileId" IS NULL AND OLD."uploadedFileId" IS NULL
    AND NEW."storageKey" = OLD."storageKey" AND NEW."url" = OLD."url" THEN RETURN NEW; END IF;
  IF NEW."uploadedFileId" IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'New ProductImage requires a verified upload';
  END IF;
  SELECT * INTO upload FROM "UploadedFile" WHERE "id" = NEW."uploadedFileId" FOR SHARE;
  SELECT s."ownerId" INTO current_owner FROM "Product" p JOIN "Store" s ON s."id" = p."storeId"
  WHERE p."id" = NEW."productId";
  IF NOT FOUND OR upload."id" IS NULL OR upload."deletedAt" IS NOT NULL
    OR upload."productId" IS DISTINCT FROM NEW."productId" OR upload."ownerUserId" IS DISTINCT FROM current_owner
    OR upload."storageKey" IS DISTINCT FROM NEW."storageKey" OR upload."purpose" IS DISTINCT FROM 'PRODUCT'
    OR upload."disputeId" IS NOT NULL
    OR NEW."url" IS DISTINCT FROM ('/api/v1/media/' || upload."id"::text) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'ProductImage must match its verified upload, product and owner';
  END IF;
  RETURN NEW;
END;
$$;
-- END catalog resolution evidence guards.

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

COMMIT;
