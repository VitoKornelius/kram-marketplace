-- Block 6: complete, canonical variant combinations and permanent stock identities.
-- Keep every earlier catalog/commerce/history guard in place.
BEGIN;

-- Validate the same stable state against which the new triggers are installed.
LOCK TABLE "Product", "ProductOption", "ProductOptionValue", "ProductVariant",
  "ProductVariantOptionValue", "InventoryMovement" IN SHARE ROW EXCLUSIVE MODE;

CREATE FUNCTION variants_assert_product_configuration(product_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  axis_count integer;
  selected_count integer;
  selected_key text;
  variant_row record;
BEGIN
  SELECT count(*)::integer INTO axis_count FROM "ProductOption" WHERE "productId" = product_id;
  FOR variant_row IN
    SELECT "id", "combinationKey" FROM "ProductVariant" WHERE "productId" = product_id ORDER BY "id"
  LOOP
    IF axis_count NOT BETWEEN 1 AND 3 THEN
      RAISE EXCEPTION 'Variant % requires 1..3 parent options; found %', variant_row."id", axis_count
        USING ERRCODE = '23514', CONSTRAINT = 'ProductVariant_complete_selection';
    END IF;

    SELECT count(*)::integer,
      string_agg("optionValueId"::text, '|' ORDER BY "optionValueId"::text COLLATE "C")
    INTO selected_count, selected_key
    FROM "ProductVariantOptionValue" WHERE "variantId" = variant_row."id";

    -- The existing composite FK checks each value belongs to its selected axis.
    -- Counting alone cannot detect a missing own axis replaced by a foreign one.
    IF selected_count <> axis_count OR EXISTS (
      SELECT 1 FROM "ProductOption" o WHERE o."productId" = product_id AND NOT EXISTS (
        SELECT 1 FROM "ProductVariantOptionValue" s
        WHERE s."variantId" = variant_row."id" AND s."productOptionId" = o."id"
      )
    ) OR EXISTS (
      SELECT 1 FROM "ProductVariantOptionValue" s
      JOIN "ProductOption" o ON o."id" = s."productOptionId"
      WHERE s."variantId" = variant_row."id" AND o."productId" <> product_id
    ) THEN
      RAISE EXCEPTION 'Variant % must select exactly one value for each of its % parent options',
        variant_row."id", axis_count
        USING ERRCODE = '23514', CONSTRAINT = 'ProductVariant_complete_selection';
    END IF;

    -- uuid::text is lowercase; C ordering makes this independent of DB locale.
    IF variant_row."combinationKey" IS DISTINCT FROM selected_key THEN
      RAISE EXCEPTION 'Variant % combinationKey must equal its sorted lowercase selected value UUIDs', variant_row."id"
        USING ERRCODE = '23514', CONSTRAINT = 'ProductVariant_combination_key';
    END IF;
  END LOOP;
END;
$$;

CREATE FUNCTION variants_configuration_commit_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE payload jsonb; product_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN payload := to_jsonb(OLD); ELSE payload := to_jsonb(NEW); END IF;
  IF TG_TABLE_NAME = 'ProductVariantOptionValue' THEN
    SELECT "productId" INTO product_id FROM "ProductVariant" WHERE "id" = (payload ->> 'variantId')::uuid;
  ELSE
    product_id := (payload ->> 'productId')::uuid;
  END IF;
  IF product_id IS NOT NULL THEN PERFORM variants_assert_product_configuration(product_id); END IF;
  RETURN NULL;
END;
$$;

-- Existing *_catalog_parent_lock triggers already serialize these child writes.
-- Deferral permits inserting the variant, SKU and all selected values atomically.
CREATE CONSTRAINT TRIGGER "ProductVariant_configuration_commit_guard"
  AFTER INSERT OR UPDATE OR DELETE ON "ProductVariant" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION variants_configuration_commit_guard();
CREATE CONSTRAINT TRIGGER "ProductOption_configuration_commit_guard"
  AFTER INSERT OR UPDATE OR DELETE ON "ProductOption" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION variants_configuration_commit_guard();
CREATE CONSTRAINT TRIGGER "ProductVariantOptionValue_configuration_commit_guard"
  AFTER INSERT OR UPDATE OR DELETE ON "ProductVariantOptionValue" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION variants_configuration_commit_guard();

CREATE FUNCTION variants_lock_inventory_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE product_id uuid;
BEGIN
  IF NEW."variantId" IS NOT NULL THEN
    SELECT "productId" INTO product_id FROM "ProductVariant" WHERE "id" = NEW."variantId";
    -- Match catalog writes: Product before Variant. This also serializes the
    -- first movement with a concurrent selection/key/configuration rewrite.
    PERFORM 1 FROM "Product" WHERE "id" = product_id FOR UPDATE;
    PERFORM 1 FROM "ProductVariant" WHERE "id" = NEW."variantId" FOR UPDATE;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "InventoryMovement_variant_identity_lock" BEFORE INSERT ON "InventoryMovement"
  FOR EACH ROW EXECUTE FUNCTION variants_lock_inventory_identity();

CREATE FUNCTION variants_preserve_recorded_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE target_id uuid; recorded boolean;
BEGIN
  IF TG_TABLE_NAME = 'ProductVariant' THEN
    IF TG_OP = 'UPDATE' AND ROW(NEW."id", NEW."productId", NEW."storeId", NEW."combinationKey")
      IS NOT DISTINCT FROM ROW(OLD."id", OLD."productId", OLD."storeId", OLD."combinationKey") THEN
      RETURN NEW;
    END IF;
    SELECT EXISTS (SELECT 1 FROM "InventoryMovement" WHERE "variantId" = OLD."id") INTO recorded;
  ELSIF TG_TABLE_NAME = 'ProductVariantOptionValue' THEN
    IF TG_OP = 'UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
    IF TG_OP = 'INSERT' THEN target_id := NEW."variantId"; ELSE target_id := OLD."variantId"; END IF;
    SELECT EXISTS (SELECT 1 FROM "InventoryMovement" WHERE "variantId" = target_id) INTO recorded;
  ELSIF TG_TABLE_NAME = 'ProductOption' THEN
    IF ROW(NEW."id", NEW."productId", NEW."categoryAttributeId")
      IS NOT DISTINCT FROM ROW(OLD."id", OLD."productId", OLD."categoryAttributeId") THEN RETURN NEW; END IF;
    SELECT EXISTS (
      SELECT 1 FROM "ProductVariantOptionValue" s JOIN "InventoryMovement" m ON m."variantId" = s."variantId"
      WHERE s."productOptionId" = OLD."id"
    ) INTO recorded;
  ELSIF TG_TABLE_NAME = 'ProductOptionValue' THEN
    IF ROW(NEW."id", NEW."productOptionId", NEW."value", NEW."categoryAttributeOptionId")
      IS NOT DISTINCT FROM ROW(OLD."id", OLD."productOptionId", OLD."value", OLD."categoryAttributeOptionId") THEN RETURN NEW; END IF;
    SELECT EXISTS (
      SELECT 1 FROM "ProductVariantOptionValue" s JOIN "InventoryMovement" m ON m."variantId" = s."variantId"
      WHERE s."optionValueId" = OLD."id"
    ) INTO recorded;
  END IF;
  IF recorded THEN
    RAISE EXCEPTION 'Variant combination and selected identities are immutable after any inventory movement'
      USING ERRCODE = '23514', CONSTRAINT = 'ProductVariant_recorded_identity';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

-- Names place these after the existing catalog parent locks. Price, SKU, stock,
-- activity and seller-facing labels/order remain editable; canonical status
-- deactivation never rewrites or invalidates a historical selected identity.
CREATE TRIGGER "ProductVariant_recorded_identity_guard" BEFORE UPDATE OR DELETE ON "ProductVariant"
  FOR EACH ROW EXECUTE FUNCTION variants_preserve_recorded_identity();
CREATE TRIGGER "ProductVariantOptionValue_recorded_identity_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "ProductVariantOptionValue"
  FOR EACH ROW EXECUTE FUNCTION variants_preserve_recorded_identity();
CREATE TRIGGER "ProductOption_recorded_identity_guard" BEFORE UPDATE ON "ProductOption"
  FOR EACH ROW EXECUTE FUNCTION variants_preserve_recorded_identity();
CREATE TRIGGER "ProductOptionValue_recorded_identity_guard" BEFORE UPDATE ON "ProductOptionValue"
  FOR EACH ROW EXECUTE FUNCTION variants_preserve_recorded_identity();

-- Do not invent selections or rewrite legacy keys to make the migration pass.
-- An invalid legacy row identifies its variant in the diagnostic and aborts.
DO $$
DECLARE product_id uuid; diagnostic text;
BEGIN
  FOR product_id IN SELECT DISTINCT "productId" FROM "ProductVariant" ORDER BY "productId" LOOP
    BEGIN
      PERFORM variants_assert_product_configuration(product_id);
    EXCEPTION WHEN check_violation THEN
      GET STACKED DIAGNOSTICS diagnostic = MESSAGE_TEXT;
      RAISE EXCEPTION 'Existing variant data must be resolved before migration: %', diagnostic USING ERRCODE = '23514';
    END;
  END LOOP;
END;
$$;

COMMIT;
