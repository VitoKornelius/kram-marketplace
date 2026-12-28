ALTER TABLE "NotificationPreference" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;

-- Additive Block 19 constraints. Existing payload/delete guards stay installed.
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_version_check" CHECK ("version" >= 0);

CREATE FUNCTION preserve_notification_first_read() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."readAt" IS NOT NULL AND NEW."readAt" IS DISTINCT FROM OLD."readAt" THEN
    RAISE EXCEPTION 'Notification first readAt is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'Notification_first_read_immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Notification_first_read_immutable" BEFORE UPDATE ON "Notification"
  FOR EACH ROW EXECUTE FUNCTION preserve_notification_first_read();
