-- The picture of a page on its chat card (lib/artifact-picture.ts) goes with the page's file, whatever removes the version or
-- moves it: an Orbit from before pictures included, which knows nothing of them. The key is listed with the old files that wait
-- to leave the bucket, in the same statement that lets go of the page's address. It is worked out from that address alone
-- (pictureKeyFor); listing one that was never taken costs nothing.

SET lock_timeout = '5s';

CREATE FUNCTION "artifact_retire_picture"() RETURNS trigger AS $$
DECLARE
  picture text := split_part(OLD."file_key", '/', 1) || '/' || split_part(OLD."file_key", '/', 2)
    || '/card-' || left(encode(sha256(convert_to(OLD."file_key", 'UTF8')), 'hex'), 32) || '.webp';
BEGIN
  -- Another version of the page still at this address keeps its picture. A name too long for the list was never taken
  -- (Orbit lists a picture before it stores one), and must not stop the delete
  IF length(picture) <= 255
    AND NOT EXISTS (SELECT 1 FROM "artifact_versions" WHERE "artifact_id" = OLD."artifact_id" AND "file_key" = OLD."file_key")
  THEN
    INSERT INTO "artifact_retired_files" ("key") VALUES (picture) ON CONFLICT ("key") DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- A document has no picture
CREATE TRIGGER "artifact_versions_retire_picture_on_delete" AFTER DELETE ON "artifact_versions"
  FOR EACH ROW WHEN (OLD."file_key" NOT LIKE '%.md') EXECUTE FUNCTION "artifact_retire_picture"();

CREATE TRIGGER "artifact_versions_retire_picture_on_move" AFTER UPDATE OF "file_key" ON "artifact_versions"
  FOR EACH ROW WHEN (OLD."file_key" IS DISTINCT FROM NEW."file_key" AND OLD."file_key" NOT LIKE '%.md') EXECUTE FUNCTION "artifact_retire_picture"();

RESET lock_timeout;
