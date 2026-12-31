SET lock_timeout = '5s';
ALTER TABLE "bot_files" ADD COLUMN "from_encrypted_chat" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "bot_files_encrypted_owner_idx" ON "bot_files" ("owner_id") WHERE "from_encrypted_chat";

-- The same stored file can appear under several Bricks. A move keeps this bit. A copy
-- inherits it, even when its content fingerprint arrives after the file was added.
CREATE FUNCTION keep_file_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.from_encrypted_chat THEN
    NEW.from_encrypted_chat := true;
  END IF;
  IF NOT NEW.from_encrypted_chat AND NEW.owner_id IS NOT NULL THEN
    NEW.from_encrypted_chat := EXISTS (
      SELECT 1 FROM bot_files f
       WHERE f.owner_id = NEW.owner_id AND f.from_encrypted_chat
         AND ((f.file_id = NEW.file_id AND f.bucket = NEW.bucket) OR f.url = NEW.url OR f.sha256 = NEW.sha256)
    );
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER bot_file_origin BEFORE INSERT OR UPDATE OF from_encrypted_chat,bucket,file_id,url,sha256
  ON bot_files FOR EACH ROW EXECUTE FUNCTION keep_file_origin();
RESET lock_timeout;
