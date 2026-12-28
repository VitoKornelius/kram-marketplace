-- Engagement/operations constraints. Apply after the Prisma-generated baseline.
-- Constraints are transactional; immutable row triggers deliberately have no runtime bypass.
ALTER TABLE "ProductReview" ADD CONSTRAINT "ProductReview_rating_check"
  CHECK ("rating" BETWEEN 1 AND 5);
ALTER TABLE "StoreReview" ADD CONSTRAINT "StoreReview_ratings_check"
  CHECK ("overallRating" BETWEEN 1 AND 5
     AND "communicationRating" BETWEEN 1 AND 5
     AND "processingSpeedRating" BETWEEN 1 AND 5
     AND "serviceRating" BETWEEN 1 AND 5);
ALTER TABLE "ReviewReply" ADD CONSTRAINT "ReviewReply_one_target_check"
  CHECK (num_nonnulls("productReviewId", "storeReviewId") = 1);

ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_target_check"
  CHECK (num_nonnulls("productId", "storeId", "productReviewId",
                     "storeReviewId", "reviewReplyId", "messageId") = 1
    AND CASE "targetType"
      WHEN 'PRODUCT' THEN "productId" IS NOT NULL
      WHEN 'STORE' THEN "storeId" IS NOT NULL
      WHEN 'PRODUCT_REVIEW' THEN "productReviewId" IS NOT NULL
      WHEN 'STORE_REVIEW' THEN "storeReviewId" IS NOT NULL
      WHEN 'REVIEW_REPLY' THEN "reviewReplyId" IS NOT NULL
      WHEN 'MESSAGE' THEN "messageId" IS NOT NULL
      ELSE false END);
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_resolution_check"
  CHECK (CASE
    WHEN "status" IN ('OPEN', 'UNDER_REVIEW') THEN
      "resolutionAction" IS NULL AND "resolvedAt" IS NULL
    WHEN "status" = 'REJECTED' THEN
      "resolutionAction" IS NOT NULL AND "resolutionAction" = 'NO_ACTION'
      AND "resolvedAt" IS NOT NULL
    WHEN "status" = 'RESOLVED' THEN
      "resolutionAction" IS NOT NULL AND "resolvedAt" IS NOT NULL
    ELSE false END);

CREATE UNIQUE INDEX "ModerationReport_active_product_key"
  ON "ModerationReport" ("reporterUserId", "productId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW') AND "productId" IS NOT NULL;
CREATE UNIQUE INDEX "ModerationReport_active_store_key"
  ON "ModerationReport" ("reporterUserId", "storeId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW') AND "storeId" IS NOT NULL;
CREATE UNIQUE INDEX "ModerationReport_active_product_review_key"
  ON "ModerationReport" ("reporterUserId", "productReviewId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW') AND "productReviewId" IS NOT NULL;
CREATE UNIQUE INDEX "ModerationReport_active_store_review_key"
  ON "ModerationReport" ("reporterUserId", "storeReviewId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW') AND "storeReviewId" IS NOT NULL;
CREATE UNIQUE INDEX "ModerationReport_active_reply_key"
  ON "ModerationReport" ("reporterUserId", "reviewReplyId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW') AND "reviewReplyId" IS NOT NULL;
CREATE UNIQUE INDEX "ModerationReport_active_message_key"
  ON "ModerationReport" ("reporterUserId", "messageId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW') AND "messageId" IS NOT NULL;

ALTER TABLE "ConversationReadState" ADD CONSTRAINT "ConversationReadState_cursor_pair_check"
  CHECK (num_nonnulls("lastReadMessageId", "lastReadAt") IN (0, 2));
ALTER TABLE "Message" ADD CONSTRAINT "Message_sender_type_check"
  CHECK (("senderType" = 'SYSTEM' AND "type" = 'SYSTEM_EVENT'
      AND "senderUserId" IS NULL AND "systemEventType" IS NOT NULL
      AND "deduplicationKey" IS NOT NULL)
    OR ("senderType" IN ('BUYER', 'STORE') AND "type" = 'USER_CONTENT'
      AND "senderUserId" IS NOT NULL AND "systemEventType" IS NULL));
ALTER TABLE "Message" ADD CONSTRAINT "Message_metadata_object_check"
  CHECK ("metadata" IS NULL OR jsonb_typeof("metadata") = 'object');
ALTER TABLE "MessageAttachment" ADD CONSTRAINT "MessageAttachment_image_check"
  CHECK ("type" = 'IMAGE' AND "mimeType" IN ('image/jpeg', 'image/png', 'image/webp')
    AND "sizeBytes" > 0 AND "position" BETWEEN 0 AND 4);

ALTER TABLE "Notification" ADD CONSTRAINT "Notification_entity_pair_check"
  CHECK (num_nonnulls("entityType", "entityId") IN (0, 2));
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_metadata_object_check"
  CHECK (jsonb_typeof("metadata") = 'object');
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_deduplication_key_check"
  CHECK (length(btrim("deduplicationKey")) > 0);
ALTER TABLE "ComparisonItem" ADD CONSTRAINT "ComparisonItem_position_check"
  CHECK ("position" BETWEEN 0 AND 3);

ALTER TABLE "AnalyticsEvent" ADD CONSTRAINT "AnalyticsEvent_shape_check"
  CHECK (CASE "eventType"
    WHEN 'STORE_VIEW' THEN "source" = 'PUBLIC_VIEW' AND "productId" IS NULL AND "variantId" IS NULL
    WHEN 'PRODUCT_VIEW' THEN "source" = 'PUBLIC_VIEW' AND "productId" IS NOT NULL
    WHEN 'ADD_TO_CART' THEN "source" = 'BACKEND_CART' AND "productId" IS NOT NULL
    WHEN 'CHECKOUT_STARTED' THEN "source" = 'BACKEND_CHECKOUT' AND "productId" IS NULL AND "variantId" IS NULL
    ELSE false END);
ALTER TABLE "AnalyticsEvent" ADD CONSTRAINT "AnalyticsEvent_deduplication_check"
  CHECK ("deduplicationKey" IS NOT NULL AND length(btrim("deduplicationKey")) > 0);
ALTER TABLE "AnalyticsEvent" ADD CONSTRAINT "AnalyticsEvent_metadata_check"
  CHECK (jsonb_typeof("metadata") = 'object' AND CASE "eventType"
    WHEN 'STORE_VIEW' THEN "metadata" - ARRAY['pagePath', 'referrerPath'] = '{}'::jsonb
    WHEN 'PRODUCT_VIEW' THEN "metadata" - ARRAY['pagePath', 'referrerPath'] = '{}'::jsonb
    WHEN 'ADD_TO_CART' THEN "metadata" - ARRAY['operationId', 'cartItemId', 'quantity'] = '{}'::jsonb
    WHEN 'CHECKOUT_STARTED' THEN "metadata" - ARRAY['operationId', 'checkoutOrderId'] = '{}'::jsonb
    ELSE false END
    AND (NOT ("metadata" ? 'pagePath') OR jsonb_typeof("metadata"->'pagePath') = 'string')
    AND (NOT ("metadata" ? 'referrerPath') OR jsonb_typeof("metadata"->'referrerPath') = 'string')
    AND (NOT ("metadata" ? 'operationId') OR jsonb_typeof("metadata"->'operationId') = 'string')
    AND (NOT ("metadata" ? 'cartItemId') OR jsonb_typeof("metadata"->'cartItemId') = 'string')
    AND (NOT ("metadata" ? 'checkoutOrderId') OR jsonb_typeof("metadata"->'checkoutOrderId') = 'string')
    AND (NOT ("metadata" ? 'quantity') OR jsonb_typeof("metadata"->'quantity') = 'number'));

ALTER TABLE "AdminAuditLog" ADD CONSTRAINT "AdminAuditLog_metadata_object_check"
  CHECK (jsonb_typeof("metadata") = 'object');
ALTER TABLE "PlatformSetting" ADD CONSTRAINT "PlatformSetting_version_check"
  CHECK ("version" > 0);
ALTER TABLE "OutboxEvent" ADD CONSTRAINT "OutboxEvent_attempt_check"
  CHECK ("attemptCount" >= 0);
ALTER TABLE "OutboxEvent" ADD CONSTRAINT "OutboxEvent_payload_object_check"
  CHECK (jsonb_typeof("payload") = 'object');
ALTER TABLE "OutboxEvent" ADD CONSTRAINT "OutboxEvent_state_check"
  CHECK (CASE "status"
    WHEN 'PROCESSING' THEN "lockedAt" IS NOT NULL AND "lockToken" IS NOT NULL AND "deliveredAt" IS NULL
    WHEN 'DELIVERED' THEN "lockedAt" IS NULL AND "lockToken" IS NULL AND "deliveredAt" IS NOT NULL
    WHEN 'PENDING' THEN "lockedAt" IS NULL AND "lockToken" IS NULL AND "deliveredAt" IS NULL
    WHEN 'FAILED' THEN "lockedAt" IS NULL AND "lockToken" IS NULL AND "deliveredAt" IS NULL
    ELSE false END);

CREATE FUNCTION reject_engagement_history_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only; % is forbidden', TG_TABLE_NAME, TG_OP
    USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER "Message_immutable" BEFORE UPDATE OR DELETE ON "Message"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "MessageAttachment_immutable" BEFORE UPDATE OR DELETE ON "MessageAttachment"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "AnalyticsEvent_immutable" BEFORE UPDATE OR DELETE ON "AnalyticsEvent"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "AdminAuditLog_immutable" BEFORE UPDATE OR DELETE ON "AdminAuditLog"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();

CREATE TRIGGER "ProductReview_no_delete" BEFORE DELETE ON "ProductReview"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "StoreReview_no_delete" BEFORE DELETE ON "StoreReview"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "ReviewReply_no_delete" BEFORE DELETE ON "ReviewReply"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "ModerationReport_no_delete" BEFORE DELETE ON "ModerationReport"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "Conversation_no_delete" BEFORE DELETE ON "Conversation"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "Notification_no_delete" BEFORE DELETE ON "Notification"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();

CREATE FUNCTION preserve_notification_payload() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'readAt') IS DISTINCT FROM (to_jsonb(OLD) - 'readAt') THEN
    RAISE EXCEPTION 'Only Notification.readAt may change' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Notification_payload_immutable" BEFORE UPDATE ON "Notification"
  FOR EACH ROW EXECUTE FUNCTION preserve_notification_payload();

-- Additive Block 14 review guards (migration 202610240013_reviews).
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
