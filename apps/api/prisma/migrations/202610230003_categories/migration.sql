-- Block 4: leaf-local category schemas and permanent first-use metadata.
-- Do not rewrite the previously applied catalog migration or its SQL source.
BEGIN;

ALTER TABLE "Category" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Category" ADD CONSTRAINT "Category_version_positive" CHECK ("version" > 0);

-- path remains globally unique. This separate rule also covers root categories
-- and does not rely on a caller having derived path correctly.
CREATE UNIQUE INDEX "Category_parentId_slug_key"
  ON "Category" ("parentId", "slug") NULLS NOT DISTINCT;

ALTER TABLE "CategoryAttribute"
  ADD COLUMN "variantable" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "firstUsedAt" TIMESTAMPTZ(3);

-- Existing canonical links explicitly opt their attribute into variant use.
UPDATE "CategoryAttribute" a SET "variantable" = true
WHERE EXISTS (SELECT 1 FROM "ProductOption" po WHERE po."categoryAttributeId" = a."id");

-- The oldest surviving reference is the earliest observable historic use.
-- References already removed before this migration cannot be reconstructed.
WITH uses AS (
  SELECT "attributeId", "createdAt" FROM "ProductAttributeValue"
  UNION ALL
  SELECT "categoryAttributeId", "createdAt" FROM "ProductOption"
  WHERE "categoryAttributeId" IS NOT NULL
), first_uses AS (
  SELECT "attributeId", min("createdAt") AS first_used_at FROM uses GROUP BY "attributeId"
)
UPDATE "CategoryAttribute" a SET "firstUsedAt" = u.first_used_at
FROM first_uses u WHERE a."id" = u."attributeId";

-- V1 explicitly excludes free text from faceted filters. Preserve the attribute
-- and every product value; only this unsupported filter capability is removed.
UPDATE "CategoryAttribute" SET "filterable" = false WHERE "type" = 'TEXT' AND "filterable";

ALTER TABLE "CategoryAttribute"
  ADD CONSTRAINT "CategoryAttribute_variantable_type_check"
    CHECK (NOT "variantable" OR "type" IN ('SELECT', 'MULTISELECT')),
  ADD CONSTRAINT "CategoryAttribute_text_filter_check"
    CHECK ("type" <> 'TEXT' OR NOT "filterable");

-- Older SQL permitted unused scalar attributes to have option rows. Abort this
-- migration with a concrete diagnostic rather than delete or reinterpret them.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "CategoryAttributeOption" o
    JOIN "CategoryAttribute" a ON a."id" = o."attributeId"
    WHERE a."type" NOT IN ('SELECT', 'MULTISELECT')
  ) THEN
    RAISE EXCEPTION 'Existing scalar CategoryAttribute has options; resolve its unused schema before migrating'
      USING ERRCODE = '23514';
  END IF;
END;
$$;

CREATE TRIGGER "CategoryAttribute_slug_immutable" BEFORE UPDATE ON "CategoryAttribute"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('slug');
CREATE TRIGGER "CategoryAttributeOption_value_immutable" BEFORE UPDATE ON "CategoryAttributeOption"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('value');

-- Reuse the existing BEFORE UPDATE trigger. The permanence marker closes the
-- old EXISTS-only gap after the last product reference has been removed.
CREATE OR REPLACE FUNCTION catalog_preserve_used_attribute_type() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."firstUsedAt" IS NOT NULL AND NEW."firstUsedAt" IS DISTINCT FROM OLD."firstUsedAt" THEN
    RAISE EXCEPTION 'CategoryAttribute.firstUsedAt cannot be cleared or rewritten after first use'
      USING ERRCODE = '23514';
  END IF;
  IF NEW."type" IS DISTINCT FROM OLD."type" AND (
    OLD."firstUsedAt" IS NOT NULL OR
    EXISTS (SELECT 1 FROM "ProductAttributeValue" WHERE "attributeId" = OLD."id") OR
    EXISTS (SELECT 1 FROM "ProductOption" WHERE "categoryAttributeId" = OLD."id")
  ) THEN
    RAISE EXCEPTION 'CategoryAttribute.type cannot change after first use' USING ERRCODE = '23514';
  END IF;
  IF NEW."type" NOT IN ('SELECT', 'MULTISELECT') AND EXISTS (
    SELECT 1 FROM "CategoryAttributeOption" WHERE "attributeId" = OLD."id"
  ) THEN
    RAISE EXCEPTION 'CategoryAttribute with options must remain SELECT or MULTISELECT' USING ERRCODE = '23514';
  END IF;
  IF NOT NEW."variantable" AND EXISTS (
    SELECT 1 FROM "ProductOption" WHERE "categoryAttributeId" = OLD."id"
  ) THEN
    RAISE EXCEPTION 'CategoryAttribute.variantable cannot be disabled while canonical ProductOption references exist'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION catalog_preserve_used_attribute() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."firstUsedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'A previously used CategoryAttribute cannot be deleted' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER "CategoryAttribute_used_delete_guard" BEFORE DELETE ON "CategoryAttribute"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_used_attribute();

CREATE FUNCTION catalog_check_attribute_option_type() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE attribute_type "AttributeType";
BEGIN
  -- Lock the definition before inspecting it. Concurrent type edits must wait
  -- for this option write and then observe the option before choosing a scalar.
  SELECT "type" INTO attribute_type FROM "CategoryAttribute"
  WHERE "id" = NEW."attributeId" FOR SHARE;
  IF FOUND AND attribute_type NOT IN ('SELECT', 'MULTISELECT') THEN
    RAISE EXCEPTION 'CategoryAttributeOption requires a SELECT or MULTISELECT attribute'
      USING ERRCODE = '23514';
  END IF;
  -- The ordinary FK reports a missing attribute. Status is intentionally not
  -- checked here: deactivation must not invalidate historical references.
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CategoryAttributeOption_type_guard" BEFORE INSERT OR UPDATE ON "CategoryAttributeOption"
  FOR EACH ROW EXECUTE FUNCTION catalog_check_attribute_option_type();

CREATE FUNCTION catalog_record_attribute_first_use() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE attribute_id uuid; can_variant boolean;
BEGIN
  IF TG_TABLE_NAME = 'ProductAttributeValue' THEN
    attribute_id := NEW."attributeId";
  ELSE
    attribute_id := NEW."categoryAttributeId";
  END IF;
  IF attribute_id IS NULL THEN RETURN NEW; END IF;

  -- Do this before the existing catalog_parent_lock trigger takes FOR SHARE.
  -- Competing first uses serialize through this conditional UPDATE, avoiding
  -- a pair of SHARE locks that both try to upgrade. Later uses do not rewrite
  -- the marker or create new CategoryAttribute row versions.
  UPDATE "CategoryAttribute" SET "firstUsedAt" = clock_timestamp()
  WHERE "id" = attribute_id AND "firstUsedAt" IS NULL;

  SELECT "variantable" INTO can_variant FROM "CategoryAttribute"
  WHERE "id" = attribute_id FOR SHARE;
  IF FOUND AND TG_TABLE_NAME = 'ProductOption' AND NOT can_variant THEN
    RAISE EXCEPTION 'Canonical ProductOption requires a variantable CategoryAttribute' USING ERRCODE = '23514';
  END IF;
  -- Existing deferred guards still check product/category, typed fields and
  -- canonical option ownership. Any failure rolls the marker back as well.
  RETURN NEW;
END;
$$;

-- PostgreSQL executes same-kind triggers alphabetically: attribute_first_use
-- must precede the unchanged *_catalog_parent_lock triggers from migration 1.
CREATE TRIGGER "ProductAttributeValue_attribute_first_use"
  BEFORE INSERT OR UPDATE OF "attributeId" ON "ProductAttributeValue"
  FOR EACH ROW EXECUTE FUNCTION catalog_record_attribute_first_use();
CREATE TRIGGER "ProductOption_attribute_first_use"
  BEFORE INSERT OR UPDATE OF "categoryAttributeId" ON "ProductOption"
  FOR EACH ROW EXECUTE FUNCTION catalog_record_attribute_first_use();

COMMIT;
