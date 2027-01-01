SET lock_timeout = '5s';

-- Two entries of Deleted files can open the same file while no kept row matches both. The mark has to walk from entry to
-- entry too: once the marked one is cleared for good, the other must not come back without it.

CREATE FUNCTION same_trashed_rows(a drive_trash, b drive_trash) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(NULLIF(a."row"->>'fileId', '') = b."row"->>'fileId' AND a."row"->>'bucket' = b."row"->>'bucket', false)
      OR COALESCE(NULLIF(a."row"->>'url', '') = b."row"->>'url', false)
      OR COALESCE(NULLIF(a."row"->>'sha256', '') = b."row"->>'sha256', false)
      OR COALESCE(uploader_file_of(a."row"->>'fileId', a."row"->>'url') = uploader_file_of(b."row"->>'fileId', b."row"->>'url'), false);
$$;

-- From entries just marked: the kept rows and the other entries that open the same files, until nothing new is reached. A kept
-- row marked here passes it on by its own trigger. Only what was just marked is looked from, so each entry is looked from once.
CREATE FUNCTION spread_trash_mark(owner TEXT, seeds TEXT[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  WHILE cardinality(seeds) > 0 LOOP
    UPDATE bot_files f SET from_encrypted_chat = true
      FROM drive_trash m
     WHERE m.id = ANY(seeds) AND f.owner_id = owner AND NOT f.from_encrypted_chat AND same_trashed_file(m, f);
    WITH reached AS (
      UPDATE drive_trash t SET "row" = jsonb_set(t."row", '{fromEncryptedChat}', 'true'::jsonb)
        FROM drive_trash m
       WHERE m.id = ANY(seeds) AND t.owner_id = owner AND t."row"->'fromEncryptedChat' IS DISTINCT FROM 'true'::jsonb
         AND same_trashed_rows(t, m)
      RETURNING t.id
    )
    SELECT COALESCE(array_agg(id), '{}') INTO seeds FROM reached;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION mark_file_copies() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  seeds TEXT[];
BEGIN
  UPDATE bot_files f SET from_encrypted_chat = true
   WHERE f.owner_id = NEW.owner_id AND NOT f.from_encrypted_chat AND f.id <> NEW.id AND same_kept_file(f, NEW);
  WITH reached AS (
    UPDATE drive_trash t SET "row" = jsonb_set(t."row", '{fromEncryptedChat}', 'true'::jsonb)
     WHERE t.owner_id = NEW.owner_id AND t."row"->'fromEncryptedChat' IS DISTINCT FROM 'true'::jsonb AND same_trashed_file(t, NEW)
    RETURNING t.id
  )
  SELECT COALESCE(array_agg(id), '{}') INTO seeds FROM reached;
  PERFORM spread_trash_mark(NEW.owner_id, seeds);
  RETURN NULL;
END;
$$;

-- What is there already: every marked entry is looked from once
SELECT spread_trash_mark(owner_id, array_agg(id)) FROM drive_trash WHERE "row"->'fromEncryptedChat' = 'true'::jsonb GROUP BY owner_id;
RESET lock_timeout;
