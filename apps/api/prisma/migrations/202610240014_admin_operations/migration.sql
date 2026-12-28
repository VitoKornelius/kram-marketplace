-- Additive operational administration. Applied migrations and legacy outcomes are never rewritten.
BEGIN;
-- Keep the legacy preflight and guard installation over the same report population.
LOCK TABLE "ModerationReport" IN ACCESS EXCLUSIVE MODE;
ALTER TABLE "User" ADD COLUMN "moderationVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD CONSTRAINT "User_moderationVersion_check" CHECK ("moderationVersion" >= 0);
ALTER TABLE "ModerationReport" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_version_check" CHECK ("version" >= 0);

-- Check before installing stricter constraints so incompatible legacy rows stop the migration
-- with an actionable error instead of silently changing reporter content or a decision.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "ModerationReport" WHERE NOT (
    ("status" = 'OPEN' AND "assignedAdminId" IS NULL AND "resolutionAction" IS NULL
      AND "resolutionReason" IS NULL AND "resolvedAt" IS NULL)
    OR ("status" = 'UNDER_REVIEW' AND "assignedAdminId" IS NOT NULL AND "resolutionAction" IS NULL
      AND "resolutionReason" IS NULL AND "resolvedAt" IS NULL)
    OR ("status" IN ('REJECTED', 'RESOLVED') AND "assignedAdminId" IS NOT NULL
      AND "resolutionAction" IS NOT NULL AND "resolutionReason" IS NOT NULL
      AND length(btrim("resolutionReason")) > 0 AND "resolvedAt" IS NOT NULL
      AND (("status" = 'REJECTED' AND "resolutionAction" = 'NO_ACTION')
        OR ("status" = 'RESOLVED' AND CASE "targetType"
          WHEN 'PRODUCT' THEN "resolutionAction" = 'PRODUCT_BLOCKED'
          WHEN 'STORE' THEN "resolutionAction" = 'STORE_BLOCKED'
          WHEN 'PRODUCT_REVIEW' THEN "resolutionAction" = 'REVIEW_HIDDEN'
          WHEN 'STORE_REVIEW' THEN "resolutionAction" = 'REVIEW_HIDDEN'
          WHEN 'REVIEW_REPLY' THEN "resolutionAction" = 'REVIEW_REPLY_HIDDEN'
          WHEN 'MESSAGE' THEN "resolutionAction" = 'MESSAGE_VIOLATION_RECORDED'
          ELSE false END))))) THEN
    RAISE EXCEPTION 'Admin operations migration refused: legacy ModerationReport has incompatible assignment or resolution; inspect records without rewriting their content or outcomes'
      USING ERRCODE = '23514';
  END IF;
END $$;

ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_operational_state_check" CHECK (
  ("status" = 'OPEN' AND "assignedAdminId" IS NULL AND "resolutionAction" IS NULL
    AND "resolutionReason" IS NULL AND "resolvedAt" IS NULL)
  OR ("status" = 'UNDER_REVIEW' AND "assignedAdminId" IS NOT NULL AND "resolutionAction" IS NULL
    AND "resolutionReason" IS NULL AND "resolvedAt" IS NULL)
  OR ("status" IN ('REJECTED', 'RESOLVED') AND "assignedAdminId" IS NOT NULL
    AND "resolutionAction" IS NOT NULL AND "resolutionReason" IS NOT NULL
    AND length(btrim("resolutionReason")) > 0 AND "resolvedAt" IS NOT NULL
    AND (("status" = 'REJECTED' AND "resolutionAction" = 'NO_ACTION')
      OR ("status" = 'RESOLVED' AND CASE "targetType"
        WHEN 'PRODUCT' THEN "resolutionAction" = 'PRODUCT_BLOCKED'
        WHEN 'STORE' THEN "resolutionAction" = 'STORE_BLOCKED'
        WHEN 'PRODUCT_REVIEW' THEN "resolutionAction" = 'REVIEW_HIDDEN'
        WHEN 'STORE_REVIEW' THEN "resolutionAction" = 'REVIEW_HIDDEN'
        WHEN 'REVIEW_REPLY' THEN "resolutionAction" = 'REVIEW_REPLY_HIDDEN'
        WHEN 'MESSAGE' THEN "resolutionAction" = 'MESSAGE_VIOLATION_RECORDED'
        ELSE false END))));

CREATE FUNCTION "guard_moderation_report_operations"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ModerationReport cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'OPEN' OR NEW."version" <> 0 THEN
      RAISE EXCEPTION 'ModerationReport must start OPEN at version zero' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW."id", NEW."publicNumber", NEW."reporterUserId", NEW."targetType", NEW."productId", NEW."storeId",
    NEW."productReviewId", NEW."storeReviewId", NEW."reviewReplyId", NEW."messageId", NEW."reason", NEW."description", NEW."createdAt")
    IS DISTINCT FROM ROW(OLD."id", OLD."publicNumber", OLD."reporterUserId", OLD."targetType", OLD."productId", OLD."storeId",
    OLD."productReviewId", OLD."storeReviewId", OLD."reviewReplyId", OLD."messageId", OLD."reason", OLD."description", OLD."createdAt") THEN
    RAISE EXCEPTION 'ModerationReport identity and submitted content are immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD."status" IN ('RESOLVED', 'REJECTED') THEN
    RAISE EXCEPTION 'ModerationReport terminal outcome is immutable' USING ERRCODE = '23514';
  END IF;
  IF NOT ((OLD."status" = 'OPEN' AND NEW."status" IN ('UNDER_REVIEW', 'REJECTED', 'RESOLVED'))
    OR (OLD."status" = 'UNDER_REVIEW' AND NEW."status" IN ('REJECTED', 'RESOLVED')))
    OR NEW."version"::bigint <> OLD."version"::bigint + 1 THEN
    RAISE EXCEPTION 'ModerationReport requires a legal transition and one version increment' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ModerationReport_operations_guard" BEFORE INSERT OR UPDATE OR DELETE ON "ModerationReport"
  FOR EACH ROW EXECUTE FUNCTION "guard_moderation_report_operations"();

CREATE INDEX "User_createdAt_id_idx" ON "User"("createdAt", "id");
CREATE INDEX "User_status_createdAt_id_idx" ON "User"("status", "createdAt", "id");
CREATE INDEX "ModerationReport_createdAt_id_idx" ON "ModerationReport"("createdAt", "id");
CREATE INDEX "ModerationReport_status_createdAt_id_idx" ON "ModerationReport"("status", "createdAt", "id");
CREATE INDEX "AdminAuditLog_createdAt_id_idx" ON "AdminAuditLog"("createdAt", "id");
COMMIT;
