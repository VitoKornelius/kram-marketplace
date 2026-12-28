-- Installation time is coverage metadata, not a claim that earlier traffic was zero.
CREATE TABLE "AnalyticsCollectionState" (
  "id" INTEGER NOT NULL DEFAULT 1,
  "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AnalyticsCollectionState_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AnalyticsCollectionState_singleton_check" CHECK ("id" = 1)
);

INSERT INTO "AnalyticsCollectionState" ("id", "startedAt") VALUES (1, clock_timestamp());

CREATE TRIGGER "AnalyticsCollectionState_immutable"
  BEFORE UPDATE OR DELETE ON "AnalyticsCollectionState"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
