-- An Orbit from before the Drive does not know Deleted files, and in a deploy overlap or after a fall back it could still
-- hand the bot server a stored file that waits there. The database refuses that handout: that Orbit's poll fails and is
-- asked again. An Orbit that knows Deleted files says so for its own transaction and is not checked.
CREATE FUNCTION "drive_trash_keeps_its_file"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('orbit.knows_drive_trash', true) = 'yes' THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM "drive_trash" t WHERE t."file_id" = NEW."file_id"
      OR left(regexp_replace(split_part(split_part(t."row"->>'url', '#', 1), '?', 1), '^.*/', ''), 300) = NEW."file_id") THEN
    RAISE EXCEPTION 'A file that waits in Deleted files is not handed out for removal';
  END IF;
  RETURN NEW;
END $$;

SET lock_timeout = '5s';
CREATE TRIGGER "bot_file_removal_queue_keeps_the_bin" BEFORE UPDATE OF "handed_at" ON "bot_file_removal_queue"
  FOR EACH ROW WHEN (OLD."handed_at" IS NULL AND NEW."handed_at" IS NOT NULL) EXECUTE FUNCTION "drive_trash_keeps_its_file"();
RESET lock_timeout;
