SET lock_timeout = '5s';

-- The uploader's id a row opens: its file id, or the last part of its link (the uploader finds a file by that id alone, whatever the
-- bucket). Null for anything that is not one of the uploader's ids, so two links elsewhere that end in the same name are not one file.
CREATE FUNCTION uploader_file_of(file_id TEXT, url TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT lower(last) FROM (
    SELECT regexp_replace(COALESCE(NULLIF(file_id, ''), split_part(split_part(url, '#', 1), '?', 1)), '^.*/', '') AS last
  ) named WHERE last ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[a-z0-9]{1,16})?$';
$$;

-- Do two rows open the same file? An empty value is no value.
CREATE FUNCTION same_kept_file(a bot_files, b bot_files) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(NULLIF(a.file_id, '') = b.file_id AND a.bucket = b.bucket, false)
      OR COALESCE(NULLIF(a.url, '') = b.url, false)
      OR COALESCE(NULLIF(a.sha256, '') = b.sha256, false)
      OR COALESCE(uploader_file_of(a.file_id, a.url) = uploader_file_of(b.file_id, b.url), false);
$$;

-- One owner's rows take turns here, so of two copies written at the same moment the later one sees the earlier.
CREATE OR REPLACE FUNCTION keep_file_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('file-origin:' || NEW.owner_id, 0));
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.from_encrypted_chat THEN
    NEW.from_encrypted_chat := true;
  END IF;
  IF NOT NEW.from_encrypted_chat AND NEW.owner_id IS NOT NULL THEN
    NEW.from_encrypted_chat := EXISTS (
      SELECT 1 FROM bot_files f
       WHERE f.owner_id = NEW.owner_id AND f.from_encrypted_chat AND f.id <> NEW.id AND same_kept_file(f, NEW)
    );
  END IF;
  RETURN NEW;
END;
$$;

-- The copies that were there first get the mark too. Each row marked here runs this again, so it reaches copies of copies.
CREATE FUNCTION mark_file_copies() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE bot_files f SET from_encrypted_chat = true
   WHERE f.owner_id = NEW.owner_id AND NOT f.from_encrypted_chat AND f.id <> NEW.id AND same_kept_file(f, NEW);
  RETURN NULL;
END;
$$;

DROP TRIGGER bot_file_origin ON bot_files;
CREATE TRIGGER bot_file_origin BEFORE INSERT OR UPDATE OF from_encrypted_chat,owner_id,bucket,file_id,url,sha256
  ON bot_files FOR EACH ROW EXECUTE FUNCTION keep_file_origin();
CREATE TRIGGER bot_file_copies AFTER INSERT OR UPDATE OF from_encrypted_chat,owner_id,bucket,file_id,url,sha256
  ON bot_files FOR EACH ROW WHEN (NEW.from_encrypted_chat AND NEW.owner_id IS NOT NULL) EXECUTE FUNCTION mark_file_copies();

-- Rows marked before this was here pass it on once.
UPDATE bot_files SET from_encrypted_chat = true WHERE from_encrypted_chat;
RESET lock_timeout;
