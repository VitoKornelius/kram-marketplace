-- New private registry; existing chat rows and all historic migrations are preserved.
CREATE TABLE "ChatUpload" (
  "id" UUID NOT NULL,
  "conversationId" UUID NOT NULL,
  "ownerUserId" UUID NOT NULL,
  "storageKey" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "sizeBytes" INTEGER NOT NULL,
  "width" INTEGER NOT NULL,
  "height" INTEGER NOT NULL,
  "sha256" CHAR(64) NOT NULL,
  "originalSha256" CHAR(64) NOT NULL,
  "originalMime" TEXT NOT NULL,
  "deduplicationKey" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deletedAt" TIMESTAMPTZ(3),
  CONSTRAINT "ChatUpload_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ChatUpload_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "ChatUpload_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "ChatUpload_storageKey_key" ON "ChatUpload"("storageKey");
CREATE UNIQUE INDEX "ChatUpload_deduplicationKey_key" ON "ChatUpload"("deduplicationKey");
CREATE INDEX "ChatUpload_conversationId_ownerUserId_createdAt_idx" ON "ChatUpload"("conversationId","ownerUserId","createdAt");
ALTER TABLE "MessageAttachment" ADD COLUMN "uploadId" UUID;
CREATE UNIQUE INDEX "MessageAttachment_uploadId_key" ON "MessageAttachment"("uploadId");
ALTER TABLE "MessageAttachment" ADD CONSTRAINT "MessageAttachment_uploadId_fkey" FOREIGN KEY ("uploadId") REFERENCES "ChatUpload"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='marketplace_runtime') THEN
    GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE "ChatUpload" TO marketplace_runtime;
  END IF;
END $$;
-- Block 18. Existing Message/MessageAttachment UPDATE/DELETE guards remain intact.
ALTER TABLE "ChatUpload" ADD CONSTRAINT "ChatUpload_normalized_check" CHECK (
  "mimeType" = 'image/webp' AND "sizeBytes" BETWEEN 1 AND 5242880
  AND "width" BETWEEN 1 AND 3200 AND "height" BETWEEN 1 AND 3200
  AND "sha256" ~ '^[0-9a-f]{64}$' AND "originalSha256" ~ '^[0-9a-f]{64}$'
  AND "originalMime" IN ('image/jpeg','image/png','image/webp')
  AND "storageKey" = "id"::text || '.webp');

CREATE FUNCTION protect_chat_conversation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW."buyerId",NEW."storeId") IS DISTINCT FROM (OLD."buyerId",OLD."storeId") THEN
    RAISE EXCEPTION 'Conversation identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' AND EXISTS (SELECT 1 FROM "Store" WHERE "id"=NEW."storeId" AND "ownerId"=NEW."buyerId") THEN
    RAISE EXCEPTION 'Own store conversation is forbidden' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Conversation_identity" BEFORE INSERT OR UPDATE ON "Conversation" FOR EACH ROW EXECUTE FUNCTION protect_chat_conversation();

CREATE FUNCTION check_chat_message() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c "Conversation"%ROWTYPE; owner_id uuid; latest timestamptz;
BEGIN
  SELECT * INTO STRICT c FROM "Conversation" WHERE "id"=NEW."conversationId" FOR UPDATE;
  SELECT "ownerId" INTO STRICT owner_id FROM "Store" WHERE "id"=c."storeId";
  IF (NEW."senderType"='BUYER' AND NEW."senderUserId" IS DISTINCT FROM c."buyerId")
    OR (NEW."senderType"='STORE' AND NEW."senderUserId" IS DISTINCT FROM owner_id) THEN
    RAISE EXCEPTION 'Message sender must match participant' USING ERRCODE='23514';
  END IF;
  IF NEW."productId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Product" WHERE "id"=NEW."productId" AND "storeId"=c."storeId") THEN
    RAISE EXCEPTION 'Message product scope mismatch' USING ERRCODE='23514';
  END IF;
  IF NEW."storeOrderId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "StoreOrder" WHERE "id"=NEW."storeOrderId" AND "buyerId"=c."buyerId" AND "storeId"=c."storeId") THEN
    RAISE EXCEPTION 'Message order scope mismatch' USING ERRCODE='23514';
  END IF;
  IF NEW."storeOrderId" IS NOT NULL AND NEW."productId" IS NOT NULL AND NOT EXISTS
    (SELECT 1 FROM "OrderItem" WHERE "storeOrderId"=NEW."storeOrderId" AND "productId"=NEW."productId") THEN
    RAISE EXCEPTION 'Message contexts disagree' USING ERRCODE='23514';
  END IF;
  SELECT max("createdAt") INTO latest FROM "Message" WHERE "conversationId"=c."id";
  -- Explicit timestamp from service is accepted only after the same row lock.
  NEW."createdAt" := greatest(date_trunc('milliseconds',clock_timestamp()),coalesce(latest + interval '1 millisecond','-infinity'::timestamptz));
  RETURN NEW;
END $$;
CREATE TRIGGER "Message_scope_order" BEFORE INSERT ON "Message" FOR EACH ROW EXECUTE FUNCTION check_chat_message();

CREATE FUNCTION check_chat_content() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  IF NEW."type"='USER_CONTENT' THEN
    SELECT count(*) INTO n FROM "MessageAttachment" WHERE "messageId"=NEW."id";
    IF n>5 OR (NEW."text" IS NULL AND n=0) OR (NEW."text" IS NOT NULL AND (length(btrim(NEW."text")) NOT BETWEEN 1 AND 4000 OR NEW."text"<>btrim(NEW."text"))) THEN
      RAISE EXCEPTION 'Message requires bounded text or images' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER "Message_content" AFTER INSERT ON "Message" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_chat_content();

CREATE FUNCTION check_chat_attachment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE u "ChatUpload"%ROWTYPE; m "Message"%ROWTYPE;
BEGIN
  IF NEW."uploadId" IS NULL THEN RAISE EXCEPTION 'New attachments require private upload' USING ERRCODE='23514'; END IF;
  SELECT * INTO STRICT m FROM "Message" WHERE "id"=NEW."messageId";
  IF NOT EXISTS (SELECT 1 FROM "Message" WHERE "id"=NEW."messageId" AND xmin::text=pg_current_xact_id()::text) THEN
    RAISE EXCEPTION 'Attachments must commit atomically with their new message' USING ERRCODE='23514';
  END IF;
  SELECT * INTO STRICT u FROM "ChatUpload" WHERE "id"=NEW."uploadId" FOR UPDATE;
  IF m."type"<>'USER_CONTENT' OR m."conversationId"<>u."conversationId" OR m."senderUserId" IS DISTINCT FROM u."ownerUserId"
    OR u."deletedAt" IS NOT NULL OR NEW."storageKey"<>u."storageKey" OR NEW."sizeBytes"<>u."sizeBytes" OR NEW."mimeType"<>u."mimeType"
    OR NEW."url"<>('/conversations/'||u."conversationId"::text||'/uploads/'||u."id"::text) THEN
    RAISE EXCEPTION 'Private attachment scope mismatch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "MessageAttachment_scope" BEFORE INSERT ON "MessageAttachment" FOR EACH ROW EXECUTE FUNCTION check_chat_attachment();

CREATE FUNCTION protect_chat_upload() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM "Conversation" c JOIN "Store" s ON s."id"=c."storeId"
      WHERE c."id"=NEW."conversationId" AND NEW."ownerUserId" IN(c."buyerId",s."ownerId")) THEN
      RAISE EXCEPTION 'Upload owner is not participant' USING ERRCODE='23514';
    END IF;
  ELSIF TG_OP='DELETE' OR (to_jsonb(NEW)-'deletedAt') IS DISTINCT FROM (to_jsonb(OLD)-'deletedAt')
    OR OLD."deletedAt" IS NOT NULL OR EXISTS(SELECT 1 FROM "MessageAttachment" WHERE "uploadId"=OLD."id") THEN
    RAISE EXCEPTION 'Chat upload is immutable once attached' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ChatUpload_guard" BEFORE INSERT OR UPDATE OR DELETE ON "ChatUpload" FOR EACH ROW EXECUTE FUNCTION protect_chat_upload();

CREATE FUNCTION protect_chat_read_cursor() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_time timestamptz; new_time timestamptz;
BEGIN
  PERFORM 1 FROM "Conversation" WHERE "id"=NEW."conversationId" FOR UPDATE;
  IF TG_OP='UPDATE' AND (NEW."conversationId",NEW."readerType") IS DISTINCT FROM (OLD."conversationId",OLD."readerType") THEN
    RAISE EXCEPTION 'Read identity is immutable' USING ERRCODE='23514';
  END IF;
  SELECT "createdAt" INTO new_time FROM "Message" WHERE "id"=NEW."lastReadMessageId" AND "conversationId"=NEW."conversationId";
  IF NEW."lastReadMessageId" IS NOT NULL AND NEW."lastReadAt" IS DISTINCT FROM new_time THEN
    RAISE EXCEPTION 'Read time must match delivered message' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND OLD."lastReadMessageId" IS NOT NULL THEN
    SELECT "createdAt" INTO old_time FROM "Message" WHERE "id"=OLD."lastReadMessageId";
    IF NEW."lastReadMessageId" IS NULL OR (new_time,NEW."lastReadMessageId") < (old_time,OLD."lastReadMessageId") THEN
      RAISE EXCEPTION 'Read cursor cannot regress' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ConversationReadState_forward" BEFORE INSERT OR UPDATE ON "ConversationReadState" FOR EACH ROW EXECUTE FUNCTION protect_chat_read_cursor();

