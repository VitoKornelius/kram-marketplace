-- Verified review identities remain permanent after moderation or author deletion.
-- No legacy content, provenance, timestamps or moderation history is rewritten.
BEGIN;
LOCK TABLE "ProductReview", "StoreReview", "ReviewReply" IN SHARE ROW EXCLUSIVE MODE;

-- Current order status, parent visibility and owner/account roles are not proof
-- of what was true when a historical row was authored. Validate only structural
-- provenance here; new-row eligibility is checked by the INSERT guards below.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "ProductReview" r
    LEFT JOIN "OrderItem" i ON i."id" = r."verifiedOrderItemId"
    LEFT JOIN "StoreOrder" o ON o."id" = i."storeOrderId"
    LEFT JOIN "Product" p ON p."id" = r."productId"
    WHERE i."id" IS NULL OR o."id" IS NULL OR p."id" IS NULL
      OR i."productId" IS DISTINCT FROM r."productId"
      OR o."buyerId" IS DISTINCT FROM r."userId"
      OR i."storeId" IS DISTINCT FROM o."storeId"
      OR p."storeId" IS DISTINCT FROM o."storeId"
  ) THEN
    RAISE EXCEPTION 'Existing product review provenance requires explicit migration review'
      USING ERRCODE = '23514', CONSTRAINT = 'ProductReview_verified_identity';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "StoreReview" r LEFT JOIN "StoreOrder" o ON o."id" = r."storeOrderId"
    WHERE o."id" IS NULL OR o."buyerId" IS DISTINCT FROM r."userId"
      OR o."storeId" IS DISTINCT FROM r."storeId"
  ) THEN
    RAISE EXCEPTION 'Existing store review provenance requires explicit migration review'
      USING ERRCODE = '23514', CONSTRAINT = 'StoreReview_verified_identity';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ReviewReply" r
    LEFT JOIN "ProductReview" pr ON pr."id" = r."productReviewId"
    LEFT JOIN "Product" p ON p."id" = pr."productId"
    LEFT JOIN "StoreReview" sr ON sr."id" = r."storeReviewId"
    WHERE num_nonnulls(r."productReviewId", r."storeReviewId") <> 1
      OR (r."productReviewId" IS NOT NULL AND (pr."id" IS NULL OR p."storeId" IS DISTINCT FROM r."storeId"))
      OR (r."storeReviewId" IS NOT NULL AND (sr."id" IS NULL OR sr."storeId" IS DISTINCT FROM r."storeId"))
  ) THEN
    RAISE EXCEPTION 'Existing reply target/store requires explicit migration review'
      USING ERRCODE = '23514', CONSTRAINT = 'ReviewReply_parent_identity';
  END IF;
END;
$$;

ALTER TABLE "ProductReview" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "StoreReview" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ReviewReply" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;

-- BEGIN engagement review guards (mirrored in engagement-constraints.sql).
ALTER TABLE "ProductReview" ADD CONSTRAINT "ProductReview_version_check" CHECK ("version" >= 0);
ALTER TABLE "StoreReview" ADD CONSTRAINT "StoreReview_version_check" CHECK ("version" >= 0);
ALTER TABLE "ReviewReply" ADD CONSTRAINT "ReviewReply_version_check" CHECK ("version" >= 0);

CREATE FUNCTION engagement_validate_product_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW."id", NEW."userId", NEW."productId", NEW."verifiedOrderItemId", NEW."createdAt")
      IS DISTINCT FROM ROW(OLD."id", OLD."userId", OLD."productId", OLD."verifiedOrderItemId", OLD."createdAt") THEN
      RAISE EXCEPTION 'Product review author, target and verified purchase are immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'ProductReview_verified_identity';
    END IF;
    IF OLD."status" = 'USER_DELETED'
      AND (to_jsonb(NEW) - 'updatedAt') IS DISTINCT FROM (to_jsonb(OLD) - 'updatedAt') THEN
      RAISE EXCEPTION 'Author-deleted product review is terminal'
        USING ERRCODE = '23514', CONSTRAINT = 'ProductReview_deleted_terminal';
    END IF;
    -- Purchase eligibility is a creation rule. Later refunds, archival or account
    -- changes must not prevent authorized edits/moderation of the retained row.
    RETURN NEW;
  END IF;

  PERFORM 1 FROM "OrderItem" i
    JOIN "StoreOrder" o ON o."id" = i."storeOrderId" AND o."storeId" = i."storeId"
    JOIN "Product" p ON p."id" = i."productId" AND p."storeId" = o."storeId"
    WHERE i."id" = NEW."verifiedOrderItemId" AND i."productId" = NEW."productId"
      AND o."buyerId" = NEW."userId" AND o."status" = 'COMPLETED'
    FOR SHARE OF o;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product review requires its buyer and product on a COMPLETED order'
      USING ERRCODE = '23514', CONSTRAINT = 'ProductReview_verified_eligibility';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ProductReview_verified_identity" BEFORE INSERT OR UPDATE ON "ProductReview"
  FOR EACH ROW EXECUTE FUNCTION engagement_validate_product_review();

CREATE FUNCTION engagement_validate_store_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW."id", NEW."userId", NEW."storeId", NEW."storeOrderId", NEW."createdAt")
      IS DISTINCT FROM ROW(OLD."id", OLD."userId", OLD."storeId", OLD."storeOrderId", OLD."createdAt") THEN
      RAISE EXCEPTION 'Store review author, target and verified order are immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'StoreReview_verified_identity';
    END IF;
    IF OLD."status" = 'USER_DELETED'
      AND (to_jsonb(NEW) - 'updatedAt') IS DISTINCT FROM (to_jsonb(OLD) - 'updatedAt') THEN
      RAISE EXCEPTION 'Author-deleted store review is terminal'
        USING ERRCODE = '23514', CONSTRAINT = 'StoreReview_deleted_terminal';
    END IF;
    RETURN NEW;
  END IF;

  PERFORM 1 FROM "StoreOrder" o
    WHERE o."id" = NEW."storeOrderId" AND o."storeId" = NEW."storeId"
      AND o."buyerId" = NEW."userId" AND o."status" IN ('COMPLETED', 'REFUNDED')
    FOR SHARE OF o;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Store review requires its buyer and store on a COMPLETED or REFUNDED order'
      USING ERRCODE = '23514', CONSTRAINT = 'StoreReview_verified_eligibility';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StoreReview_verified_identity" BEFORE INSERT OR UPDATE ON "StoreReview"
  FOR EACH ROW EXECUTE FUNCTION engagement_validate_store_review();

CREATE FUNCTION engagement_validate_review_reply() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_store uuid; parent_status "ReviewStatus"; current_owner uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW."id", NEW."storeId", NEW."repliedByUserId", NEW."productReviewId", NEW."storeReviewId", NEW."createdAt")
      IS DISTINCT FROM ROW(OLD."id", OLD."storeId", OLD."repliedByUserId", OLD."productReviewId", OLD."storeReviewId", OLD."createdAt") THEN
      RAISE EXCEPTION 'Official reply author, store and target are immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'ReviewReply_parent_identity';
    END IF;
  END IF;
  IF num_nonnulls(NEW."productReviewId", NEW."storeReviewId") <> 1 THEN
    RAISE EXCEPTION 'Official reply requires exactly one review target'
      USING ERRCODE = '23514', CONSTRAINT = 'ReviewReply_one_target_check';
  END IF;

  IF NEW."productReviewId" IS NOT NULL THEN
    SELECT p."storeId", r."status" INTO parent_store, parent_status
      FROM "ProductReview" r JOIN "Product" p ON p."id" = r."productId"
      WHERE r."id" = NEW."productReviewId" FOR SHARE OF r;
  ELSE
    SELECT r."storeId", r."status" INTO parent_store, parent_status
      FROM "StoreReview" r WHERE r."id" = NEW."storeReviewId" FOR SHARE OF r;
  END IF;
  IF parent_store IS NULL OR parent_store IS DISTINCT FROM NEW."storeId" THEN
    RAISE EXCEPTION 'Official reply store must match its current parent review store'
      USING ERRCODE = '23514', CONSTRAINT = 'ReviewReply_parent_identity';
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT "ownerId" INTO current_owner FROM "Store" WHERE "id" = NEW."storeId";
    IF current_owner IS DISTINCT FROM NEW."repliedByUserId" THEN
      RAISE EXCEPTION 'Official reply must be created by its current store owner'
        USING ERRCODE = '23514', CONSTRAINT = 'ReviewReply_owner';
    END IF;
    IF parent_status <> 'PUBLISHED' THEN
      RAISE EXCEPTION 'Official reply requires a PUBLISHED parent review'
        USING ERRCODE = '23514', CONSTRAINT = 'ReviewReply_parent_published';
    END IF;
  ELSIF (NEW."content" IS DISTINCT FROM OLD."content"
      OR (OLD."status" = 'HIDDEN' AND NEW."status" = 'PUBLISHED'))
    AND parent_status <> 'PUBLISHED' THEN
    -- An administrator may still hide a reply behind a hidden/deleted parent.
    -- An unchanged PUBLISHED reply survives parent suppression independently.
    RAISE EXCEPTION 'Editing or restoring an official reply requires a PUBLISHED parent review'
      USING ERRCODE = '23514', CONSTRAINT = 'ReviewReply_parent_published';
  END IF;
  -- Current account status/role and ACTIVE Store checks belong to the service;
  -- retaining a reply never makes its historical author a permanent current owner.
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ReviewReply_parent_identity" BEFORE INSERT OR UPDATE ON "ReviewReply"
  FOR EACH ROW EXECUTE FUNCTION engagement_validate_review_reply();
-- END engagement review guards.

-- Baseline rating, XOR, lifetime unique keys and physical-delete guards remain.
COMMIT;
