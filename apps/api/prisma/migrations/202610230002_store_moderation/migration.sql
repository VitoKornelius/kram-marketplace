-- Store moderation adds optimistic concurrency and preserves every application
-- transition. The already applied initial migration remains unchanged.
CREATE TYPE "StoreHistoryActorType" AS ENUM ('OWNER', 'ADMIN');

ALTER TABLE "Store" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Store" ADD CONSTRAINT "Store_version_positive" CHECK ("version" > 0);

CREATE TABLE "StoreStatusHistory" (
  "id" UUID NOT NULL,
  "storeId" UUID NOT NULL,
  "fromStatus" "StoreStatus",
  "toStatus" "StoreStatus" NOT NULL,
  "actorUserId" UUID NOT NULL,
  "actorType" "StoreHistoryActorType" NOT NULL,
  "reason" TEXT,
  "requestId" UUID NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "StoreStatusHistory_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "StoreStatusHistory_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "StoreStatusHistory_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "StoreStatusHistory_reason" CHECK (
    ("reason" IS NULL OR (length(btrim("reason")) > 0 AND length("reason") <= 2000))
    AND ("actorType" <> 'ADMIN' OR "reason" IS NOT NULL)
  ),
  CONSTRAINT "StoreStatusHistory_transition" CHECK (
    ("actorType" = 'OWNER' AND (
      ("fromStatus" IS NULL AND "toStatus" = 'DRAFT')
      OR ("fromStatus" IS NOT NULL AND "fromStatus" IN ('DRAFT','REJECTED') AND "toStatus" = 'PENDING_REVIEW')
    )) OR ("actorType" = 'ADMIN' AND "fromStatus" IS NOT NULL AND (
      ("fromStatus" = 'PENDING_REVIEW' AND "toStatus" IN ('ACTIVE','REJECTED'))
      OR ("fromStatus" = 'ACTIVE' AND "toStatus" = 'BLOCKED')
      OR ("fromStatus" = 'BLOCKED' AND "toStatus" = 'ACTIVE')
    ))
  )
);
CREATE INDEX "StoreStatusHistory_storeId_createdAt_idx" ON "StoreStatusHistory"("storeId", "createdAt");
CREATE INDEX "StoreStatusHistory_actorUserId_createdAt_idx" ON "StoreStatusHistory"("actorUserId", "createdAt");

CREATE FUNCTION store_history_check_actor() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_owner uuid; current_status "StoreStatus"; actor_role "UserRole";
BEGIN
  SELECT "ownerId", "status" INTO current_owner, current_status FROM "Store" WHERE "id" = NEW."storeId";
  IF NEW."actorType" = 'OWNER' AND NEW."actorUserId" IS DISTINCT FROM current_owner THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Store history owner must own this store';
  END IF;
  IF NEW."toStatus" IS DISTINCT FROM current_status THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Store history must describe its committed transition target';
  END IF;
  IF NEW."actorType" = 'ADMIN' THEN
    SELECT "role" INTO actor_role FROM "User" WHERE "id" = NEW."actorUserId";
    IF actor_role IS DISTINCT FROM 'ADMIN'::"UserRole" THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Store moderation history requires an administrator';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StoreStatusHistory_actor_guard" BEFORE INSERT ON "StoreStatusHistory"
  FOR EACH ROW EXECUTE FUNCTION store_history_check_actor();
CREATE TRIGGER "StoreStatusHistory_append_only" BEFORE UPDATE OR DELETE ON "StoreStatusHistory"
  FOR EACH ROW EXECUTE FUNCTION commerce_reject_audit_mutation();
