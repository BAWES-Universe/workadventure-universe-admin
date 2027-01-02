-- 0.5.12 waited for a file name the picture service never uses, so its jobs (method 2) ran out of tries without a picture.
-- Method 3 is new work for every version: the trigger queues new saves with it, and Orbit's own scan finds the rest, newest
-- first. The rows of method 2 stay as they are, for a 0.5.12 that still runs during the deploy or after a rollback.
CREATE OR REPLACE FUNCTION schedule_version_preview() RETURNS trigger AS $$
DECLARE who TEXT;
BEGIN
 IF TG_TABLE_NAME='artifact_versions' THEN
   SELECT COALESCE(owner_id,id) INTO who FROM artifacts WHERE id=NEW.artifact_id;
 ELSE
   who := COALESCE(NEW.added_by_id,NEW.item_id);
 END IF;
 INSERT INTO preview_jobs(target,kind,method,owner) VALUES(NEW.id,'still',3,who) ON CONFLICT DO NOTHING;
 RETURN NULL;
END;
$$ LANGUAGE plpgsql;
