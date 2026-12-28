-- Simple products: optimistic edits, immutable publication evidence and verified media.
-- Existing images are not assigned invented upload metadata.
BEGIN;

CREATE TYPE "ProductHistoryActorType" AS ENUM ('OWNER', 'ADMIN');
ALTER TABLE "Product" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Product" ADD CONSTRAINT "Product_version_positive" CHECK ("version" > 0);

CREATE TABLE "ProductStatusHistory" (
  "id" UUID NOT NULL,
  "productId" UUID NOT NULL,
  "fromStatus" "ProductPublicationStatus",
  "toStatus" "ProductPublicationStatus" NOT NULL,
  "actorUserId" UUID NOT NULL,
  "actorType" "ProductHistoryActorType" NOT NULL,
  "reason" TEXT,
  "requestId" UUID NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProductStatusHistory_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProductStatusHistory_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductStatusHistory_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductStatusHistory_reason" CHECK (
    ("reason" IS NULL OR length(btrim("reason")) BETWEEN 3 AND 1000)
    AND ("actorType" <> 'ADMIN' OR "reason" IS NOT NULL)
  ),
  CONSTRAINT "ProductStatusHistory_transition" CHECK (
    ("actorType" = 'OWNER' AND (
      ("fromStatus" IS NULL AND "toStatus" = 'DRAFT')
      OR ("fromStatus" IS NOT NULL AND "fromStatus" IN ('DRAFT', 'ARCHIVED') AND "toStatus" = 'ACTIVE')
      OR ("fromStatus" IS NOT NULL AND "fromStatus" IN ('DRAFT', 'ACTIVE') AND "toStatus" = 'ARCHIVED')
    )) OR ("actorType" = 'ADMIN' AND "fromStatus" IS NOT NULL AND (
      ("fromStatus" = 'ACTIVE' AND "toStatus" = 'BLOCKED')
      OR ("fromStatus" = 'BLOCKED' AND "toStatus" = 'ACTIVE')
    ))
  )
);
CREATE INDEX "ProductStatusHistory_productId_createdAt_id_idx" ON "ProductStatusHistory"("productId", "createdAt", "id");
CREATE INDEX "ProductStatusHistory_actorUserId_createdAt_idx" ON "ProductStatusHistory"("actorUserId", "createdAt");

CREATE FUNCTION product_history_check_actor() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_owner uuid; current_status "ProductPublicationStatus"; actor_role "UserRole";
BEGIN
  SELECT s."ownerId", p."publicationStatus" INTO current_owner, current_status
  FROM "Product" p JOIN "Store" s ON s."id" = p."storeId" WHERE p."id" = NEW."productId";
  IF NEW."actorType" = 'OWNER' AND NEW."actorUserId" IS DISTINCT FROM current_owner THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Product history owner must own its store';
  END IF;
  IF NEW."toStatus" IS DISTINCT FROM current_status THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Product history must describe its current transition target';
  END IF;
  IF NEW."actorType" = 'ADMIN' THEN
    SELECT "role" INTO actor_role FROM "User" WHERE "id" = NEW."actorUserId";
    IF actor_role IS DISTINCT FROM 'ADMIN'::"UserRole" THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Product moderation history requires an administrator';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ProductStatusHistory_actor_guard" BEFORE INSERT ON "ProductStatusHistory"
  FOR EACH ROW EXECUTE FUNCTION product_history_check_actor();
CREATE TRIGGER "ProductStatusHistory_append_only" BEFORE UPDATE OR DELETE ON "ProductStatusHistory"
  FOR EACH ROW EXECUTE FUNCTION commerce_reject_audit_mutation();

CREATE TABLE "UploadedFile" (
  "id" UUID NOT NULL,
  "ownerUserId" UUID NOT NULL,
  "productId" UUID NOT NULL,
  "purpose" TEXT NOT NULL DEFAULT 'PRODUCT',
  "storageKey" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "sizeBytes" INTEGER NOT NULL,
  "width" INTEGER NOT NULL,
  "height" INTEGER NOT NULL,
  "sha256" CHAR(64) NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deletedAt" TIMESTAMPTZ(3),
  CONSTRAINT "UploadedFile_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "UploadedFile_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "UploadedFile_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "UploadedFile_verified_metadata" CHECK (
    "purpose" = 'PRODUCT' AND "mimeType" = 'image/webp'
    AND "sizeBytes" BETWEEN 1 AND 5242880
    AND "width" BETWEEN 1 AND 3200 AND "height" BETWEEN 1 AND 3200
    AND "sha256" ~ '^[0-9a-f]{64}$'
    AND "storageKey" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$'
  )
);
CREATE UNIQUE INDEX "UploadedFile_storageKey_key" ON "UploadedFile"("storageKey");
CREATE INDEX "UploadedFile_ownerUserId_createdAt_idx" ON "UploadedFile"("ownerUserId", "createdAt");
CREATE INDEX "UploadedFile_productId_createdAt_idx" ON "UploadedFile"("productId", "createdAt");

CREATE FUNCTION media_preserve_upload() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_owner uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - 'deletedAt') IS DISTINCT FROM (to_jsonb(OLD) - 'deletedAt')
      OR (OLD."deletedAt" IS NOT NULL AND NEW."deletedAt" IS DISTINCT FROM OLD."deletedAt") THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Verified upload metadata and tombstones are immutable';
    END IF;
  ELSE
    SELECT s."ownerId" INTO current_owner FROM "Product" p JOIN "Store" s ON s."id" = p."storeId"
    WHERE p."id" = NEW."productId";
    IF NEW."ownerUserId" IS DISTINCT FROM current_owner THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'UploadedFile must belong to the owner of its product';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "UploadedFile_verified_guard" BEFORE INSERT OR UPDATE ON "UploadedFile"
  FOR EACH ROW EXECUTE FUNCTION media_preserve_upload();
CREATE TRIGGER "UploadedFile_no_delete" BEFORE DELETE ON "UploadedFile"
  FOR EACH ROW EXECUTE FUNCTION commerce_reject_audit_mutation();

ALTER TABLE "ProductImage" ADD COLUMN "uploadedFileId" UUID;
ALTER TABLE "ProductImage" ADD CONSTRAINT "ProductImage_uploadedFileId_fkey"
  FOREIGN KEY ("uploadedFileId") REFERENCES "UploadedFile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "ProductImage_productId_uploadedFileId_key" ON "ProductImage"("productId", "uploadedFileId");
CREATE INDEX "ProductImage_uploadedFileId_idx" ON "ProductImage"("uploadedFileId");

CREATE FUNCTION media_check_product_image() RETURNS trigger LANGUAGE plpgsql AS $$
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
    OR upload."productId" <> NEW."productId" OR upload."ownerUserId" IS DISTINCT FROM current_owner
    OR upload."storageKey" <> NEW."storageKey" OR upload."purpose" <> 'PRODUCT'
    OR NEW."url" <> ('/api/v1/media/' || upload."id"::text) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'ProductImage must match its verified upload, product and owner';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ProductImage_verified_upload" BEFORE INSERT OR UPDATE ON "ProductImage"
  FOR EACH ROW EXECUTE FUNCTION media_check_product_image();

CREATE UNIQUE INDEX "InventoryMovement_one_initial_product"
  ON "InventoryMovement"("productId") WHERE "reason" = 'INITIAL_STOCK' AND "productId" IS NOT NULL;
CREATE UNIQUE INDEX "InventoryMovement_one_initial_variant"
  ON "InventoryMovement"("variantId") WHERE "reason" = 'INITIAL_STOCK' AND "variantId" IS NOT NULL;

COMMIT;
