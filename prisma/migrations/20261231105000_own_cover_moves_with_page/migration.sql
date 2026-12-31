SET lock_timeout = '5s';
-- A writer that moves a page's file and says nothing about its pictures (an Orbit from before them) is refused when the
-- pictures include the owner's uploaded cover: emptying them would queue the upload itself for removal.
CREATE OR REPLACE FUNCTION retire_version_previews() RETURNS trigger AS $$
DECLARE kept JSONB := '{}';
BEGIN
 IF TG_OP='DELETE' THEN
   DELETE FROM preview_jobs WHERE target=OLD.id AND kind IN ('still','clip');
 ELSIF NEW.file_key=OLD.file_key THEN
   kept := NEW.pictures;
 ELSIF NEW.pictures = OLD.pictures THEN
   IF OLD.pictures ?| ARRAY['owncard','ownlink'] THEN
     RAISE EXCEPTION 'An uploaded cover has to move with its page' USING ERRCODE = 'check_violation';
   END IF;
   NEW.pictures := '{}';
   UPDATE preview_jobs SET tries=0,state='waiting',lease=NULL,lease_until=NULL WHERE target=OLD.id;
 END IF;
 INSERT INTO artifact_retired_files(key)
 SELECT DISTINCT value FROM jsonb_each_text(OLD.pictures) AS p
 WHERE NOT EXISTS(SELECT 1 FROM jsonb_each_text(kept) AS k WHERE k.value=p.value) ON CONFLICT DO NOTHING;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END;
$$ LANGUAGE plpgsql;
RESET lock_timeout;
