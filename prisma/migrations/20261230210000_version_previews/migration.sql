SET lock_timeout = '5s';
ALTER TABLE artifact_versions ADD COLUMN line TEXT, ADD COLUMN line_edited BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN play JSONB NOT NULL DEFAULT '[]', ADD COLUMN pictures JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN choice TEXT NOT NULL DEFAULT 'auto', ADD COLUMN blank BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE library_item_versions ADD COLUMN pictures JSONB NOT NULL DEFAULT '{}', ADD COLUMN line TEXT;
CREATE TABLE preview_jobs (
 target TEXT NOT NULL, kind TEXT NOT NULL, method INTEGER NOT NULL, owner TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'waiting', tries INTEGER NOT NULL DEFAULT 0,
 not_before TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, priority INTEGER NOT NULL DEFAULT 1,
 lease TEXT, lease_until TIMESTAMP(3), created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY (target,kind,method)
);
CREATE INDEX preview_jobs_kind_state_priority_created_at_idx ON preview_jobs(kind,state,priority,created_at);

-- Also covers nested creates and older writers during a rolling upgrade.
CREATE FUNCTION schedule_version_preview() RETURNS trigger AS $$
DECLARE who TEXT;
BEGIN
 IF TG_TABLE_NAME='artifact_versions' THEN
   SELECT COALESCE(owner_id,id) INTO who FROM artifacts WHERE id=NEW.artifact_id;
 ELSE
   who := COALESCE(NEW.added_by_id,NEW.item_id);
 END IF;
 INSERT INTO preview_jobs(target,kind,method,owner) VALUES(NEW.id,'still',2,who) ON CONFLICT DO NOTHING;
 RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER artifact_preview_saved AFTER INSERT ON artifact_versions FOR EACH ROW EXECUTE FUNCTION schedule_version_preview();
CREATE TRIGGER library_preview_saved AFTER INSERT ON library_item_versions FOR EACH ROW EXECUTE FUNCTION schedule_version_preview();

-- Share moves, replacement uploads, cascades and old Orbit writers use the same retirement list.
CREATE FUNCTION retire_version_previews() RETURNS trigger AS $$
DECLARE kept JSONB := '{}';
BEGIN
 IF TG_OP='DELETE' THEN
   DELETE FROM preview_jobs WHERE target=OLD.id AND kind IN ('still','clip');
 ELSIF NEW.file_key=OLD.file_key THEN
   kept := NEW.pictures;
 ELSIF NEW.pictures = OLD.pictures THEN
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
CREATE TRIGGER artifact_preview_retired BEFORE DELETE OR UPDATE OF file_key,pictures ON artifact_versions FOR EACH ROW EXECUTE FUNCTION retire_version_previews();
CREATE TRIGGER library_preview_retired BEFORE DELETE OR UPDATE OF file_key,pictures ON library_item_versions FOR EACH ROW EXECUTE FUNCTION retire_version_previews();
RESET lock_timeout;
