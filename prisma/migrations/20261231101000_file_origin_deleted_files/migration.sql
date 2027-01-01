SET lock_timeout = '5s';

-- A file in Deleted files keeps its mark, and that entry is cleared for good after its days. So the mark has to reach every copy
-- while the entry is there: a copy written later takes it from Deleted files too, and a copy that waits there gets it as well.

-- Does a row of Deleted files open the same file as a kept row? The entry holds the whole row it came from.
CREATE FUNCTION same_trashed_file(t drive_trash, f bot_files) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(NULLIF(t."row"->>'fileId', '') = f.file_id AND t."row"->>'bucket' = f.bucket, false)
      OR COALESCE(NULLIF(t."row"->>'url', '') = f.url, false)
      OR COALESCE(NULLIF(t."row"->>'sha256', '') = f.sha256, false)
      OR COALESCE(uploader_file_of(t."row"->>'fileId', t."row"->>'url') = uploader_file_of(f.file_id, f.url), false);
$$;

CREATE OR REPLACE FUNCTION keep_file_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('file-origin:' || NEW.owner_id, 0));
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.from_encrypted_chat THEN
    NEW.from_encrypted_chat := true;
  END IF;
  IF NOT NEW.from_encrypted_chat AND NEW.owner_id IS NOT NULL THEN
    -- One statement, so a file on its way into Deleted files is seen in one place or the other
    NEW.from_encrypted_chat := EXISTS (
      SELECT 1 FROM bot_files f
       WHERE f.owner_id = NEW.owner_id AND f.from_encrypted_chat AND f.id <> NEW.id AND same_kept_file(f, NEW)
    ) OR EXISTS (
      SELECT 1 FROM drive_trash t
       WHERE t.owner_id = NEW.owner_id AND t."row"->'fromEncryptedChat' = 'true'::jsonb AND same_trashed_file(t, NEW)
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION mark_file_copies() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE bot_files f SET from_encrypted_chat = true
   WHERE f.owner_id = NEW.owner_id AND NOT f.from_encrypted_chat AND f.id <> NEW.id AND same_kept_file(f, NEW);
  UPDATE drive_trash t SET "row" = jsonb_set(t."row", '{fromEncryptedChat}', 'true'::jsonb)
   WHERE t.owner_id = NEW.owner_id AND t."row"->'fromEncryptedChat' IS DISTINCT FROM 'true'::jsonb AND same_trashed_file(t, NEW);
  RETURN NULL;
END;
$$;

-- What is there already: copies of a marked entry in Deleted files, then every marked file passes its mark on once
UPDATE bot_files f SET from_encrypted_chat = true
 WHERE NOT f.from_encrypted_chat AND EXISTS (
   SELECT 1 FROM drive_trash t
    WHERE t.owner_id = f.owner_id AND t."row"->'fromEncryptedChat' = 'true'::jsonb AND same_trashed_file(t, f)
 );
UPDATE bot_files SET from_encrypted_chat = true WHERE from_encrypted_chat;
RESET lock_timeout;
