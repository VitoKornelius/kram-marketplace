-- Collection revisions, private drafts and immutable verified storefront media.
-- Historical designs and previously applied migrations are not rewritten.
BEGIN;

ALTER TABLE "Collection" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Collection" ADD CONSTRAINT "Collection_version_positive" CHECK ("version" > 0);
ALTER TABLE "StoreDesignVersion" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "StoreDesignVersion" ADD COLUMN "configVersion" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "StoreDesignVersion" ADD CONSTRAINT "StoreDesignVersion_revision_positive" CHECK ("revision" > 0);
ALTER TABLE "StoreDesignVersion" ADD CONSTRAINT "StoreDesignVersion_config_version" CHECK ("configVersion" = 1);

CREATE TABLE "StorefrontMedia" (
  "id" UUID NOT NULL,
  "storeId" UUID NOT NULL,
  "ownerUserId" UUID NOT NULL,
  "storageKey" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "sizeBytes" INTEGER NOT NULL,
  "width" INTEGER NOT NULL,
  "height" INTEGER NOT NULL,
  "sha256" CHAR(64) NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deletedAt" TIMESTAMPTZ(3),
  CONSTRAINT "StorefrontMedia_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "StorefrontMedia_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "StorefrontMedia_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "StorefrontMedia_verified_metadata" CHECK (
    "mimeType" = 'image/webp' AND "sizeBytes" BETWEEN 1 AND 5242880
    AND "width" BETWEEN 1 AND 3200 AND "height" BETWEEN 1 AND 3200
    AND "sha256" ~ '^[0-9a-f]{64}$'
    AND "storageKey" = "id"::text || '.webp'
    AND ("deletedAt" IS NULL OR "deletedAt" >= "createdAt")
  )
);
CREATE UNIQUE INDEX "StorefrontMedia_storageKey_key" ON "StorefrontMedia"("storageKey");
CREATE INDEX "StorefrontMedia_storeId_createdAt_idx" ON "StorefrontMedia"("storeId", "createdAt");
CREATE INDEX "StorefrontMedia_ownerUserId_createdAt_idx" ON "StorefrontMedia"("ownerUserId", "createdAt");

CREATE FUNCTION storefront_preserve_media() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_owner UUID;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - 'deletedAt') IS DISTINCT FROM (to_jsonb(OLD) - 'deletedAt')
      OR (OLD."deletedAt" IS NOT NULL AND NEW."deletedAt" IS DISTINCT FROM OLD."deletedAt") THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Verified storefront media metadata and tombstones are immutable';
    END IF;
  ELSE
    SELECT "ownerId" INTO current_owner FROM "Store" WHERE "id" = NEW."storeId";
    IF NEW."ownerUserId" IS DISTINCT FROM current_owner THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Storefront media must belong to its store owner';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StorefrontMedia_verified_guard" BEFORE INSERT OR UPDATE ON "StorefrontMedia"
  FOR EACH ROW EXECUTE FUNCTION storefront_preserve_media();
CREATE TRIGGER "StorefrontMedia_no_delete" BEFORE DELETE ON "StorefrontMedia"
  FOR EACH ROW EXECUTE FUNCTION commerce_reject_audit_mutation();

ALTER TABLE "Collection" ADD COLUMN "imageMediaId" UUID;
ALTER TABLE "Collection" ADD CONSTRAINT "Collection_imageMediaId_fkey"
  FOREIGN KEY ("imageMediaId") REFERENCES "StorefrontMedia"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "Collection_imageMediaId_idx" ON "Collection"("imageMediaId");

CREATE FUNCTION storefront_check_collection_media() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE asset "StorefrontMedia"%ROWTYPE;
BEGIN
  IF NEW."imageMediaId" IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO asset FROM "StorefrontMedia" WHERE "id" = NEW."imageMediaId" FOR SHARE;
  IF asset."id" IS NULL OR asset."storeId" <> NEW."storeId" THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Collection media must belong to the same store';
  END IF;
  IF asset."deletedAt" IS NOT NULL AND (TG_OP = 'INSERT' OR NEW."imageMediaId" IS DISTINCT FROM OLD."imageMediaId") THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Deleted media cannot be attached to a collection';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Collection_verified_media" BEFORE INSERT OR UPDATE ON "Collection"
  FOR EACH ROW EXECUTE FUNCTION storefront_check_collection_media();

CREATE TABLE "StoreDesignMedia" (
  "designVersionId" UUID NOT NULL,
  "mediaId" UUID NOT NULL,
  "isPublic" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "StoreDesignMedia_pkey" PRIMARY KEY ("designVersionId", "mediaId"),
  CONSTRAINT "StoreDesignMedia_designVersionId_fkey" FOREIGN KEY ("designVersionId") REFERENCES "StoreDesignVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "StoreDesignMedia_mediaId_fkey" FOREIGN KEY ("mediaId") REFERENCES "StorefrontMedia"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "StoreDesignMedia_mediaId_idx" ON "StoreDesignMedia"("mediaId");

CREATE FUNCTION storefront_check_design_media() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE design_id UUID; store_id UUID; design_status "StoreDesignStatus"; asset "StorefrontMedia"%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW."designVersionId" <> OLD."designVersionId" OR NEW."mediaId" <> OLD."mediaId") THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Design media identities cannot change';
  END IF;
  IF TG_OP = 'DELETE' THEN design_id := OLD."designVersionId";
  ELSE design_id := NEW."designVersionId"; END IF;
  SELECT "storeId" INTO store_id FROM "StoreDesignVersion" WHERE "id" = design_id;
  PERFORM 1 FROM "Store" WHERE "id" = store_id FOR UPDATE;
  SELECT "status" INTO design_status FROM "StoreDesignVersion" WHERE "id" = design_id FOR UPDATE;
  IF FOUND AND design_status <> 'DRAFT' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Design media references can change only in a draft';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  SELECT * INTO asset FROM "StorefrontMedia" WHERE "id" = NEW."mediaId" FOR SHARE;
  IF asset."id" IS NULL OR asset."storeId" IS DISTINCT FROM store_id OR asset."deletedAt" IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Design media must be verified and belong to the same store';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StoreDesignMedia_draft_verified" BEFORE INSERT OR UPDATE OR DELETE ON "StoreDesignMedia"
  FOR EACH ROW EXECUTE FUNCTION storefront_check_design_media();

COMMIT;
