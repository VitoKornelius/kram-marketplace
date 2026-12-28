-- Identity/catalog constraints. Apply after Prisma's generated tables and FKs.
-- The initial migration creates citext BEFORE the generated User table.

ALTER TABLE "AuthSession" ADD CONSTRAINT "AuthSession_expiry_check"
  CHECK ("expiresAt" > "createdAt");
ALTER TABLE "AuthToken" ADD CONSTRAINT "AuthToken_expiry_check"
  CHECK ("expiresAt" > "createdAt");
ALTER TABLE "Store" ADD CONSTRAINT "Store_low_stock_check"
  CHECK ("lowStockThreshold" >= 0);
ALTER TABLE "Category" ADD CONSTRAINT "Category_sort_parent_check"
  CHECK ("sortOrder" >= 0 AND ("parentId" IS NULL OR "parentId" <> "id"));
ALTER TABLE "CategoryAttribute" ADD CONSTRAINT "CategoryAttribute_display_order_check"
  CHECK ("displayOrder" >= 0);
ALTER TABLE "CategoryAttributeOption" ADD CONSTRAINT "CategoryAttributeOption_sort_order_check"
  CHECK ("sortOrder" >= 0);
ALTER TABLE "Product" ADD CONSTRAINT "Product_price_check"
  CHECK ("priceMinor" >= 0 AND ("salePriceMinor" IS NULL OR
    ("salePriceMinor" >= 0 AND "salePriceMinor" < "priceMinor")));
ALTER TABLE "Product" ADD CONSTRAINT "Product_currency_check"
  CHECK ("currency" = 'UAH');
ALTER TABLE "Product" ADD CONSTRAINT "Product_stock_mode_check"
  CHECK (("hasVariants" AND "stockQuantity" IS NULL) OR
    (NOT "hasVariants" AND "stockQuantity" IS NOT NULL AND "stockQuantity" >= 0));
ALTER TABLE "ProductVariant" ADD CONSTRAINT "ProductVariant_stock_price_check"
  CHECK ("stockQuantity" >= 0 AND
    ("priceOverrideMinor" IS NULL OR "priceOverrideMinor" >= 0) AND
    ("salePriceOverrideMinor" IS NULL OR "salePriceOverrideMinor" >= 0));
ALTER TABLE "ProductImage" ADD CONSTRAINT "ProductImage_position_check"
  CHECK ("position" >= 0);
ALTER TABLE "ProductOption" ADD CONSTRAINT "ProductOption_position_check"
  CHECK ("position" >= 0);
ALTER TABLE "ProductOptionValue" ADD CONSTRAINT "ProductOptionValue_position_check"
  CHECK ("position" >= 0);
ALTER TABLE "CollectionProduct" ADD CONSTRAINT "CollectionProduct_position_check"
  CHECK ("position" >= 0);
ALTER TABLE "StoreDesignVersion" ADD CONSTRAINT "StoreDesignVersion_state_check"
  CHECK ("versionNumber" > 0 AND jsonb_typeof("globalConfig") = 'object' AND
    ("status" <> 'PUBLISHED' OR "publishedAt" IS NOT NULL));
ALTER TABLE "StoreSection" ADD CONSTRAINT "StoreSection_config_position_check"
  CHECK ("position" >= 0 AND jsonb_typeof("config") = 'object');
ALTER TABLE "SkuRegistry" ADD CONSTRAINT "SkuRegistry_exactly_one_target_check"
  CHECK (num_nonnulls("productId", "variantId") = 1);
ALTER TABLE "SkuRegistry" ADD CONSTRAINT "SkuRegistry_normalized_sku_check"
  CHECK (length("sku") BETWEEN 1 AND 100 AND "sku" = btrim("sku") AND "sku" = upper("sku"));

-- Composite FKs close ownership gaps without relying on a trigger's snapshot.
ALTER TABLE "SkuRegistry" ADD CONSTRAINT "SkuRegistry_product_store_fkey"
  FOREIGN KEY ("productId", "storeId") REFERENCES "Product"("id", "storeId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;
ALTER TABLE "SkuRegistry" ADD CONSTRAINT "SkuRegistry_variant_store_fkey"
  FOREIGN KEY ("variantId", "storeId") REFERENCES "ProductVariant"("id", "storeId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;
ALTER TABLE "Store" ADD CONSTRAINT "Store_active_design_store_fkey"
  FOREIGN KEY ("activePublishedDesignId", "id") REFERENCES "StoreDesignVersion"("id", "storeId")
  ON UPDATE NO ACTION ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;

CREATE UNIQUE INDEX "ProductImage_one_primary_idx" ON "ProductImage"("productId") WHERE "isPrimary";
CREATE UNIQUE INDEX "StoreDesignVersion_one_draft_idx" ON "StoreDesignVersion"("storeId") WHERE "status" = 'DRAFT';
CREATE UNIQUE INDEX "StoreDesignVersion_one_published_idx" ON "StoreDesignVersion"("storeId") WHERE "status" = 'PUBLISHED';

-- Parent identity cannot be moved between stores/products after creation in V1.
-- Labels, prices, quantities, canonical links and draft configuration remain editable.
CREATE FUNCTION catalog_preserve_parent_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE field_name text;
BEGIN
  FOREACH field_name IN ARRAY TG_ARGV LOOP
    IF to_jsonb(NEW) -> field_name IS DISTINCT FROM to_jsonb(OLD) -> field_name THEN
      RAISE EXCEPTION '%: parent identity % is immutable', TG_TABLE_NAME, field_name
        USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Store_owner_immutable" BEFORE UPDATE ON "Store"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('ownerId');
CREATE TRIGGER "Product_store_immutable" BEFORE UPDATE ON "Product"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('storeId');
CREATE TRIGGER "ProductVariant_parent_immutable" BEFORE UPDATE ON "ProductVariant"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('productId', 'storeId');
CREATE TRIGGER "CategoryAttribute_category_immutable" BEFORE UPDATE ON "CategoryAttribute"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('categoryId');
CREATE TRIGGER "CategoryAttributeOption_attribute_immutable" BEFORE UPDATE ON "CategoryAttributeOption"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('attributeId');
CREATE TRIGGER "ProductAttributeValue_parent_immutable" BEFORE UPDATE ON "ProductAttributeValue"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('productId', 'attributeId');
CREATE TRIGGER "ProductAttributeOptionSelection_parent_immutable" BEFORE UPDATE ON "ProductAttributeOptionSelection"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('productAttributeValueId', 'optionId');
CREATE TRIGGER "ProductOption_parent_immutable" BEFORE UPDATE ON "ProductOption"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('productId');
CREATE TRIGGER "ProductOptionValue_parent_immutable" BEFORE UPDATE ON "ProductOptionValue"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('productOptionId');
CREATE TRIGGER "ProductVariantOptionValue_parent_immutable" BEFORE UPDATE ON "ProductVariantOptionValue"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('variantId', 'productOptionId');
CREATE TRIGGER "SkuRegistry_target_immutable" BEFORE UPDATE ON "SkuRegistry"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('storeId', 'productId', 'variantId');
CREATE TRIGGER "Collection_store_immutable" BEFORE UPDATE ON "Collection"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('storeId');
CREATE TRIGGER "CollectionProduct_parent_immutable" BEFORE UPDATE ON "CollectionProduct"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('collectionId', 'productId');
CREATE TRIGGER "StoreDesignVersion_identity_immutable" BEFORE UPDATE ON "StoreDesignVersion"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('storeId', 'versionNumber', 'createdByUserId');
CREATE TRIGGER "StoreSection_parent_immutable" BEFORE UPDATE ON "StoreSection"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('designVersionId');

CREATE FUNCTION catalog_preserve_used_attribute_type() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."type" IS DISTINCT FROM OLD."type" AND (
    EXISTS (SELECT 1 FROM "ProductAttributeValue" WHERE "attributeId" = OLD."id") OR
    EXISTS (SELECT 1 FROM "ProductOption" WHERE "categoryAttributeId" = OLD."id")
  ) THEN
    RAISE EXCEPTION 'CategoryAttribute.type cannot change after use' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CategoryAttribute_type_immutable_after_use" BEFORE UPDATE ON "CategoryAttribute"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_used_attribute_type();

CREATE FUNCTION catalog_check_collection_product() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "Collection" c JOIN "Product" p ON p."storeId" = c."storeId"
    WHERE c."id" = NEW."collectionId" AND p."id" = NEW."productId"
  ) THEN
    RAISE EXCEPTION 'Collection and Product must belong to the same Store' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CollectionProduct_same_store" BEFORE INSERT OR UPDATE ON "CollectionProduct"
  FOR EACH ROW EXECUTE FUNCTION catalog_check_collection_product();

-- Validate the final state of exactly one product, not the entire catalog.
-- Child writes lock the Product before changing data, serializing these invariants
-- with concurrent category/mode/base-price changes on the parent.
CREATE FUNCTION catalog_assert_product(product_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE p "Product"%ROWTYPE;
BEGIN
  SELECT * INTO p FROM "Product" WHERE "id" = product_id;
  IF NOT FOUND THEN RETURN; END IF;

  IF NOT p."hasVariants" AND NOT EXISTS (
    SELECT 1 FROM "SkuRegistry" WHERE "productId" = p."id"
  ) THEN
    RAISE EXCEPTION 'Simple Product must have one SkuRegistry entry at commit' USING ERRCODE = '23514';
  END IF;
  IF p."hasVariants" AND EXISTS (SELECT 1 FROM "SkuRegistry" WHERE "productId" = p."id") THEN
    RAISE EXCEPTION 'Variant Product cannot own a simple-product SKU' USING ERRCODE = '23514';
  END IF;
  IF NOT p."hasVariants" AND EXISTS (SELECT 1 FROM "ProductVariant" WHERE "productId" = p."id") THEN
    RAISE EXCEPTION 'Simple Product cannot have ProductVariant rows' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ProductVariant" v WHERE v."productId" = p."id"
      AND (NOT EXISTS (SELECT 1 FROM "SkuRegistry" s WHERE s."variantId" = v."id") OR
        (v."salePriceOverrideMinor" IS NOT NULL AND
         v."salePriceOverrideMinor" >= coalesce(v."priceOverrideMinor", p."priceMinor")))
  ) THEN
    RAISE EXCEPTION 'Variant requires a SKU and sale price below effective regular price' USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "ProductAttributeValue" av
    JOIN "CategoryAttribute" a ON a."id" = av."attributeId"
    WHERE av."productId" = p."id" AND (
      a."categoryId" <> p."categoryId" OR
      CASE a."type"
        WHEN 'TEXT' THEN av."textValue" IS NULL OR av."numberValue" IS NOT NULL OR av."booleanValue" IS NOT NULL
        WHEN 'NUMBER' THEN av."numberValue" IS NULL OR av."textValue" IS NOT NULL OR av."booleanValue" IS NOT NULL
        WHEN 'BOOLEAN' THEN av."booleanValue" IS NULL OR av."textValue" IS NOT NULL OR av."numberValue" IS NOT NULL
        ELSE num_nonnulls(av."textValue", av."numberValue", av."booleanValue") <> 0
      END OR
      (a."type" = 'SELECT' AND (SELECT count(*) FROM "ProductAttributeOptionSelection" s
        WHERE s."productAttributeValueId" = av."id") <> 1) OR
      (a."type" NOT IN ('SELECT', 'MULTISELECT') AND EXISTS (
        SELECT 1 FROM "ProductAttributeOptionSelection" s WHERE s."productAttributeValueId" = av."id"))
    )
  ) THEN
    RAISE EXCEPTION 'Product attribute category, scalar type or SELECT cardinality is invalid' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ProductAttributeValue" av
    JOIN "ProductAttributeOptionSelection" s ON s."productAttributeValueId" = av."id"
    JOIN "CategoryAttributeOption" ao ON ao."id" = s."optionId"
    WHERE av."productId" = p."id" AND ao."attributeId" <> av."attributeId"
  ) THEN
    RAISE EXCEPTION 'Selected attribute option belongs to another attribute' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ProductOption" po
    JOIN "CategoryAttribute" a ON a."id" = po."categoryAttributeId"
    WHERE po."productId" = p."id" AND
      (a."categoryId" <> p."categoryId" OR a."type" NOT IN ('SELECT', 'MULTISELECT'))
  ) THEN
    RAISE EXCEPTION 'Canonical variant attribute must be SELECT/MULTISELECT in the Product category' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ProductOption" po JOIN "ProductOptionValue" ov ON ov."productOptionId" = po."id"
    LEFT JOIN "CategoryAttributeOption" ao ON ao."id" = ov."categoryAttributeOptionId"
    WHERE po."productId" = p."id" AND (
      (po."categoryAttributeId" IS NULL) <> (ov."categoryAttributeOptionId" IS NULL) OR
      (po."categoryAttributeId" IS NOT NULL AND ao."attributeId" IS DISTINCT FROM po."categoryAttributeId")
    )
  ) THEN
    RAISE EXCEPTION 'Variant option value must map to its parent canonical attribute' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ProductVariant" v
    JOIN "ProductVariantOptionValue" vv ON vv."variantId" = v."id"
    JOIN "ProductOption" po ON po."id" = vv."productOptionId"
    WHERE v."productId" = p."id" AND po."productId" <> p."id"
  ) THEN
    RAISE EXCEPTION 'Variant and ProductOption must belong to the same Product' USING ERRCODE = '23514';
  END IF;
END;
$$;

-- One trigger function supplies both eager parent locking and deferred validation.
CREATE FUNCTION catalog_product_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE payload jsonb; product_id uuid; attribute_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN payload := to_jsonb(OLD); ELSE payload := to_jsonb(NEW); END IF;
  IF TG_TABLE_NAME = 'ProductVariant' AND TG_OP = 'UPDATE' AND
    (to_jsonb(NEW) - ARRAY['stockQuantity', 'isActive', 'updatedAt']) IS NOT DISTINCT FROM
    (to_jsonb(OLD) - ARRAY['stockQuantity', 'isActive', 'updatedAt']) THEN
    -- Inventory updates already satisfy row CHECKs and need no catalog-wide work.
    IF TG_ARGV[0] = 'lock' THEN RETURN NEW; END IF;
    RETURN NULL;
  END IF;
  CASE TG_TABLE_NAME
    WHEN 'Product' THEN
      product_id := (payload ->> 'id')::uuid;
      IF TG_OP = 'UPDATE' AND NEW."categoryId" = OLD."categoryId"
        AND NEW."hasVariants" = OLD."hasVariants" AND NEW."priceMinor" = OLD."priceMinor" THEN
        RETURN NULL;
      END IF;
    WHEN 'ProductVariant' THEN product_id := (payload ->> 'productId')::uuid;
    WHEN 'ProductAttributeValue' THEN
      product_id := (payload ->> 'productId')::uuid;
      attribute_id := (payload ->> 'attributeId')::uuid;
    WHEN 'ProductOption' THEN
      product_id := (payload ->> 'productId')::uuid;
      attribute_id := (payload ->> 'categoryAttributeId')::uuid;
    WHEN 'ProductOptionValue' THEN
      SELECT "productId" INTO product_id FROM "ProductOption" WHERE "id" = (payload ->> 'productOptionId')::uuid;
    WHEN 'ProductAttributeOptionSelection' THEN
      SELECT "productId" INTO product_id FROM "ProductAttributeValue" WHERE "id" = (payload ->> 'productAttributeValueId')::uuid;
    WHEN 'ProductVariantOptionValue' THEN
      SELECT "productId" INTO product_id FROM "ProductVariant" WHERE "id" = (payload ->> 'variantId')::uuid;
    WHEN 'SkuRegistry' THEN
      product_id := (payload ->> 'productId')::uuid;
      IF product_id IS NULL THEN
        SELECT "productId" INTO product_id FROM "ProductVariant" WHERE "id" = (payload ->> 'variantId')::uuid;
      END IF;
    ELSE RAISE EXCEPTION 'Unexpected catalog product trigger table %', TG_TABLE_NAME;
  END CASE;
  IF TG_ARGV[0] = 'lock' THEN
    -- FOR SHARE prevents a concurrent CategoryAttribute.type rewrite during first use.
    IF attribute_id IS NOT NULL THEN
      PERFORM 1 FROM "CategoryAttribute" WHERE "id" = attribute_id FOR SHARE;
    END IF;
    IF product_id IS NOT NULL THEN
      PERFORM 1 FROM "Product" WHERE "id" = product_id FOR UPDATE;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF product_id IS NOT NULL THEN PERFORM catalog_assert_product(product_id); END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "Product_catalog_commit_guard"
  AFTER INSERT OR UPDATE ON "Product" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION catalog_product_guard('check');

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['ProductVariant', 'ProductAttributeValue',
    'ProductAttributeOptionSelection', 'ProductOption', 'ProductOptionValue',
    'ProductVariantOptionValue', 'SkuRegistry'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION catalog_product_guard(''lock'')',
      table_name || '_catalog_parent_lock', table_name);
    EXECUTE format('CREATE CONSTRAINT TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION catalog_product_guard(''check'')',
      table_name || '_catalog_commit_guard', table_name);
  END LOOP;
END;
$$;

CREATE FUNCTION catalog_lock_design_store() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM 1 FROM "Store" WHERE "id" = OLD."storeId" FOR UPDATE;
    RETURN OLD;
  END IF;
  PERFORM 1 FROM "Store" WHERE "id" = NEW."storeId" FOR UPDATE;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StoreDesignVersion_store_lock" BEFORE INSERT OR UPDATE OR DELETE ON "StoreDesignVersion"
  FOR EACH ROW EXECUTE FUNCTION catalog_lock_design_store();

CREATE FUNCTION catalog_assert_store_design() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE store_id uuid; active_design_id uuid; published_design_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'Store' THEN
    store_id := NEW."id";
  ELSIF TG_OP = 'DELETE' THEN
    store_id := OLD."storeId";
  ELSE
    store_id := NEW."storeId";
  END IF;
  SELECT "activePublishedDesignId" INTO active_design_id FROM "Store" WHERE "id" = store_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT "id" INTO published_design_id FROM "StoreDesignVersion"
    WHERE "storeId" = store_id AND "status" = 'PUBLISHED';
  IF active_design_id IS DISTINCT FROM published_design_id THEN
    RAISE EXCEPTION 'Store pointer must identify its sole PUBLISHED design at commit' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "Store_active_design_commit_guard"
  AFTER INSERT OR UPDATE ON "Store" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION catalog_assert_store_design();
CREATE CONSTRAINT TRIGGER "StoreDesignVersion_active_pointer_commit_guard"
  AFTER INSERT OR UPDATE OR DELETE ON "StoreDesignVersion" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION catalog_assert_store_design();

CREATE FUNCTION catalog_preserve_published_design() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" <> 'DRAFT' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'Published/archived design history cannot be deleted' USING ERRCODE = '23514';
    END IF;
    IF (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') OR
      (OLD."status" = 'ARCHIVED' AND NEW."status" <> 'ARCHIVED') OR NEW."status" = 'DRAFT' THEN
      RAISE EXCEPTION 'Published design content is immutable; only archiving is allowed' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StoreDesignVersion_published_immutable" BEFORE UPDATE OR DELETE ON "StoreDesignVersion"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_published_design();

CREATE FUNCTION catalog_require_draft_section() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE design_id uuid; design_status "StoreDesignStatus";
BEGIN
  IF TG_OP = 'DELETE' THEN design_id := OLD."designVersionId";
  ELSE design_id := NEW."designVersionId"; END IF;
  SELECT "status" INTO design_status FROM "StoreDesignVersion" WHERE "id" = design_id FOR UPDATE;
  IF FOUND AND design_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'Store sections can change only in DRAFT designs' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StoreSection_draft_only" BEFORE INSERT OR UPDATE OR DELETE ON "StoreSection"
  FOR EACH ROW EXECUTE FUNCTION catalog_require_draft_section();

/*
Block 12 reference snapshot: migration 202610240011_resolution_evidence.
The additive migration is the sole execution path. This comment preserves its
exact scope guards without applying them twice when reading base SQL sources.
Columns, foreign keys and indexes are defined by that migration and Prisma.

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
*/
