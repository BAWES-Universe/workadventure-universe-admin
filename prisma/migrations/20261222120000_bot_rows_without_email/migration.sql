-- A signed-in person's email was their id on a Brick's saved chats, memory and files (#505). Moves what is saved to the guest
-- id made from that address ("unverified-" and the first 32 hex of sha256, as app/api/room/access makes it). The routes and
-- the bot server make the same id from the same address, so whoever found a record by their email still finds it, and a
-- Forget still names them. Nothing is deleted except what a Forget still on its way covers, a Forget of one thing that is
-- now kept under the new id, and a row folded into the person's other one.
BEGIN;

-- Saves and Forgets made while this runs wait for it, so none can take a new id between the check and the move. Reads go on.
-- The writers take these tables in different orders (a manager's Forget writes the whole Forget first, a person's own writes it
-- last), so no one order is safe: all the locks are taken together or not at all. Giving up sooner than Postgres looks for a
-- deadlock (1 s), with every lock given back, means neither side is ever stopped for one.
-- First the lock an autovacuum holds, so none is in the way below: Postgres stops an autovacuum only for someone who has waited a
-- second, which the all-together step never does. Writers do not conflict with this lock, so waiting for it stops nobody.
SET LOCAL lock_timeout = '120s';
LOCK TABLE "bot_memory_forgets", "bot_memory_item_forgets", "bots_memory", "bot_files", "bots_conversations_recent"
  IN SHARE UPDATE EXCLUSIVE MODE;

SET LOCAL lock_timeout = '150ms';
DO $$
BEGIN
  FOR attempt IN 1..200 LOOP
    BEGIN
      LOCK TABLE "bot_memory_forgets", "bot_memory_item_forgets", "bots_memory", "bot_files", "bots_conversations_recent"
        IN EXCLUSIVE MODE;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      PERFORM pg_sleep(0.1);
    END;
  END LOOP;
  RAISE EXCEPTION 'The Brick tables stayed busy: nothing was changed, run the migration again';
END;
$$;
SET LOCAL lock_timeout = 0;

CREATE TEMPORARY TABLE "bot_email_ids" ("email" text PRIMARY KEY, "id" text NOT NULL, "user_id" text, "earlier_id" text NOT NULL, "apart_id" text NOT NULL);

INSERT INTO "bot_email_ids" ("email", "id", "user_id", "earlier_id", "apart_id")
SELECT e."email",
       'unverified-' || left(encode(sha256(convert_to(e."email", 'UTF8')), 'hex'), 32),
       u."id",
       'earlier-' || left(encode(sha256(convert_to(e."email", 'UTF8')), 'hex'), 32),
       'apart-' || left(encode(sha256(convert_to(e."email", 'UTF8')), 'hex'), 32)
FROM (
  SELECT "user_uuid" AS "email" FROM "bots_conversations_recent"
  UNION SELECT "user_uuid" FROM "bots_memory"
  UNION SELECT "user_uuid" FROM "bot_memory_forgets"
  UNION SELECT "user_uuid" FROM "bot_memory_item_forgets"
  UNION SELECT "person_ref" FROM "bot_files"
  UNION SELECT unnest("seen_by") FROM "bot_files"
) e
-- The account with this address, or the one still named by it though its address has changed since
LEFT JOIN LATERAL (
  SELECT "id" FROM "users" WHERE "email" = e."email" OR "uuid" = e."email" ORDER BY ("email" = e."email") DESC NULLS LAST LIMIT 1
) u ON true
WHERE e."email" ~ '^[^@[:space:]]+@[^@[:space:]]+$'
  -- Spaces the routes count and Postgres may not (which ones depends on its locale): the routes do not take such an id for an email
  AND e."email" !~ U&'[\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]';

-- Whose each Brick's single Forgets under an address are: the account its row under that address names, or else the one with
-- the address. Noted before any row moves
CREATE TEMPORARY TABLE "bot_forget_owners" AS
SELECT f."bot_id", e."email", COALESCE(m."user_id", e."user_id") AS "user_id"
FROM (SELECT DISTINCT "bot_id", "user_uuid" FROM "bot_memory_item_forgets") f
JOIN "bot_email_ids" e ON f."user_uuid" = e."email"
LEFT JOIN "bots_memory" m ON m."bot_id" = f."bot_id" AND m."user_uuid" = e."email";

-- Only one chat per bot and person can be open, and one saved under an email will not be added to again: it is closed where
-- it started, so it can never stand in the way of the next one
UPDATE "bots_conversations_recent" c SET "ended_at" = c."started_at" + interval '1 millisecond'
FROM "bot_email_ids" e
WHERE c."user_uuid" = e."email" AND c."ended_at" = c."started_at";

UPDATE "bots_conversations_recent" c SET "user_uuid" = e."id", "user_id" = COALESCE(c."user_id", e."user_id")
FROM "bot_email_ids" e WHERE c."user_uuid" = e."email";

-- A whole Forget still on its way covers what was saved under the email meanwhile: it goes with any row under the person's
-- new id, and is not moved in (as lib/bot-memory-person does). A Forget of one person never takes another account's row
DELETE FROM "bots_memory" r
USING (
  SELECT m."bot_id", e."email", e."id",
    -- One under the address is of the row there; one under the new id alone is of the account that has the address, if any
    CASE WHEN EXISTS (SELECT 1 FROM "bot_memory_forgets" w WHERE w."bot_id" = m."bot_id" AND w."reported_at" IS NULL AND (w."user_uuid" IS NULL OR w."user_uuid" = e."email"))
      THEN COALESCE(m."user_id", e."user_id") ELSE COALESCE(e."user_id", m."user_id") END AS "owner",
    EXISTS (SELECT 1 FROM "bot_memory_forgets" w WHERE w."bot_id" = m."bot_id" AND w."reported_at" IS NULL AND w."user_uuid" IS NULL) AS "everyone"
  FROM "bots_memory" m JOIN "bot_email_ids" e ON m."user_uuid" = e."email"
  WHERE EXISTS (
    SELECT 1 FROM "bot_memory_forgets" w
    WHERE w."bot_id" = m."bot_id" AND w."reported_at" IS NULL AND (w."user_uuid" IS NULL OR w."user_uuid" IN (e."email", e."id"))
  )
) f
WHERE r."bot_id" = f."bot_id" AND r."user_uuid" IN (f."email", f."id") AND (f."everyone" OR r."user_id" IS NULL OR r."user_id" = f."owner");

-- Where the person has a row under each id and only one of them holds memories, the two become one: the newer mood and name,
-- and the memories, so a save that carried only a mood never puts what was remembered aside. Rows of two different accounts
-- are never made one
CREATE TEMPORARY TABLE "bot_memory_pairs" AS
SELECT k."id" AS "kept", m."id" AS "late", e."user_id", m."updated_at" > k."updated_at" AS "late_is_newer"
FROM "bot_email_ids" e
JOIN "bots_memory" m ON m."user_uuid" = e."email"
JOIN "bots_memory" k ON k."bot_id" = m."bot_id" AND k."user_uuid" = e."id"
WHERE (NULLIF(k."memories", 'null'::jsonb) IS NULL OR NULLIF(m."memories", 'null'::jsonb) IS NULL)
  AND (k."user_id" IS NULL OR k."user_id" = COALESCE(m."user_id", e."user_id", k."user_id"));

UPDATE "bots_memory" k SET
  "memories" = CASE WHEN NULLIF(k."memories", 'null'::jsonb) IS NULL THEN m."memories" ELSE k."memories" END,
  "emotions" = CASE
    WHEN NULLIF(m."emotions", 'null'::jsonb) IS NOT NULL AND (p."late_is_newer" OR NULLIF(k."emotions", 'null'::jsonb) IS NULL) THEN m."emotions"
    ELSE k."emotions" END,
  "last_emotion_update" = CASE WHEN p."late_is_newer" THEN COALESCE(m."last_emotion_update", k."last_emotion_update") ELSE COALESCE(k."last_emotion_update", m."last_emotion_update") END,
  "user_name" = CASE WHEN p."late_is_newer" THEN COALESCE(m."user_name", k."user_name") ELSE COALESCE(k."user_name", m."user_name") END,
  "user_id" = COALESCE(k."user_id", m."user_id", p."user_id"),
  "is_guest" = k."is_guest" AND COALESCE(k."user_id", m."user_id", p."user_id") IS NULL,
  "updated_at" = GREATEST(k."updated_at", m."updated_at")
FROM "bot_memory_pairs" p, "bots_memory" m
WHERE k."id" = p."kept" AND m."id" = p."late";

DELETE FROM "bots_memory" m USING "bot_memory_pairs" p WHERE m."id" = p."late";
DROP TABLE "bot_memory_pairs";

-- Two accounts that had one address: where each has a row, the older is set aside under an "apart-" id of its account. It takes the Forgets
-- kept under the id it had with it, and nothing forgotten under the new id reaches it
CREATE TEMPORARY TABLE "bot_memory_apart" AS
SELECT CASE WHEN m."updated_at" > k."updated_at" THEN k."id" ELSE m."id" END AS "row_id", k."bot_id",
  CASE WHEN m."updated_at" > k."updated_at" THEN e."id" ELSE e."email" END AS "from_id",
  -- One "apart-" id never serves two accounts: it ends in the account's own id
  e."apart_id" || '-' || CASE WHEN m."updated_at" > k."updated_at" THEN k."user_id" ELSE COALESCE(m."user_id", e."user_id") END AS "apart_id",
  CASE WHEN m."updated_at" > k."updated_at" THEN k."user_id" ELSE COALESCE(m."user_id", e."user_id") END AS "user_id"
FROM "bot_email_ids" e
JOIN "bots_memory" m ON m."user_uuid" = e."email"
JOIN "bots_memory" k ON k."bot_id" = m."bot_id" AND k."user_uuid" = e."id"
WHERE k."user_id" <> COALESCE(m."user_id", e."user_id")
UNION ALL
-- And a row of another account that the Forget under the new id left standing: it is not moved onto the id that was forgotten
SELECT m."id", m."bot_id", e."email", e."apart_id" || '-' || m."user_id", m."user_id"
FROM "bot_email_ids" e
JOIN "bots_memory" m ON m."user_uuid" = e."email"
WHERE m."user_id" <> e."user_id"
  AND EXISTS (SELECT 1 FROM "bot_memory_forgets" w WHERE w."bot_id" = m."bot_id" AND w."reported_at" IS NULL AND w."user_uuid" = e."id")
  AND NOT EXISTS (SELECT 1 FROM "bots_memory" k WHERE k."bot_id" = m."bot_id" AND k."user_uuid" = e."id");

UPDATE "bots_memory" r SET "user_uuid" = a."apart_id", "user_id" = a."user_id" FROM "bot_memory_apart" a WHERE r."id" = a."row_id";

-- The bot server never holds such a row: its Forgets count as dropped
INSERT INTO "bot_memory_item_forgets" ("id", "bot_id", "user_uuid", "item_key", "kind", "created_at", "dropped_at")
SELECT gen_random_uuid()::text, f."bot_id", a."apart_id", f."item_key", f."kind", f."created_at", COALESCE(f."dropped_at", f."created_at")
FROM "bot_memory_item_forgets" f JOIN "bot_memory_apart" a ON f."bot_id" = a."bot_id" AND f."user_uuid" = a."from_id";

DELETE FROM "bot_memory_item_forgets" f USING "bot_memory_apart" a WHERE f."bot_id" = a."bot_id" AND f."user_uuid" = a."from_id";
DROP TABLE "bot_memory_apart";

-- Where both of one person's rows hold memories, the one that stays in use takes the name and mood it lacks from the other
UPDATE "bots_memory" n SET
  "user_name" = COALESCE(n."user_name", o."user_name"),
  "emotions" = COALESCE(NULLIF(n."emotions", 'null'::jsonb), o."emotions"),
  "last_emotion_update" = COALESCE(n."last_emotion_update", o."last_emotion_update")
FROM "bot_email_ids" e, "bots_memory" o
WHERE o."bot_id" = n."bot_id" AND (
  (n."user_uuid" = e."id" AND o."user_uuid" = e."email" AND n."updated_at" >= o."updated_at")
  OR (n."user_uuid" = e."email" AND o."user_uuid" = e."id" AND n."updated_at" > o."updated_at")
);

-- Both rows of one person are of the account either of them names, or that has the address: the one set beside must be seen
-- and forgotten by it as much as the one in use. Rows of two accounts were set apart above
UPDATE "bots_memory" r SET "user_id" = p."user_id", "is_guest" = false
FROM (
  SELECT k."id" AS "kept", m."id" AS "late", COALESCE(k."user_id", m."user_id", e."user_id") AS "user_id"
  FROM "bot_email_ids" e
  JOIN "bots_memory" m ON m."user_uuid" = e."email"
  JOIN "bots_memory" k ON k."bot_id" = m."bot_id" AND k."user_uuid" = e."id"
) p
WHERE r."id" IN (p."kept", p."late") AND r."user_id" IS NULL AND p."user_id" IS NOT NULL;

-- Where the person already has a memory row under the new id, the newer of the two stays in use. The older one is kept beside
-- it, still theirs to see and forget (user_id), under an "earlier-" id: Orbit never hands one to a bot server, and what is
-- forgotten under the new id holds for it too.
UPDATE "bots_memory" k SET "user_uuid" = e."earlier_id", "user_id" = COALESCE(k."user_id", e."user_id")
FROM "bot_email_ids" e, "bots_memory" m
WHERE k."user_uuid" = e."id" AND m."bot_id" = k."bot_id" AND m."user_uuid" = e."email" AND m."updated_at" > k."updated_at";

UPDATE "bots_memory" m SET "user_uuid" = e."earlier_id", "user_id" = COALESCE(m."user_id", e."user_id")
FROM "bot_email_ids" e
WHERE m."user_uuid" = e."email" AND EXISTS (SELECT 1 FROM "bots_memory" k WHERE k."bot_id" = m."bot_id" AND k."user_uuid" = e."id");

UPDATE "bots_memory" m SET "user_uuid" = e."id", "user_id" = COALESCE(m."user_id", e."user_id")
FROM "bot_email_ids" e WHERE m."user_uuid" = e."email";

-- A thing forgotten stays forgotten: its Forget goes to the new id, the newer of the two where both have one. Where that id is
-- now another account's, it goes to the "apart-" id instead, counted as dropped: it never reaches that account's memory
INSERT INTO "bot_memory_item_forgets" AS t ("id", "bot_id", "user_uuid", "item_key", "kind", "created_at", "dropped_at")
SELECT gen_random_uuid()::text, f."bot_id", CASE WHEN x."other" THEN e."apart_id" || '-' || o."user_id" ELSE e."id" END, f."item_key", f."kind", f."created_at",
  CASE WHEN x."other" THEN COALESCE(f."dropped_at", f."created_at") ELSE f."dropped_at" END
FROM "bot_memory_item_forgets" f
JOIN "bot_email_ids" e ON f."user_uuid" = e."email"
JOIN "bot_forget_owners" o ON o."bot_id" = f."bot_id" AND o."email" = e."email"
CROSS JOIN LATERAL (
  SELECT EXISTS (SELECT 1 FROM "bots_memory" k WHERE k."bot_id" = f."bot_id" AND k."user_uuid" = e."id" AND k."user_id" <> o."user_id") AS "other"
) x
ON CONFLICT ("bot_id", "user_uuid", "item_key") DO UPDATE
SET "created_at" = GREATEST(t."created_at", EXCLUDED."created_at"), "dropped_at" = CASE WHEN t."user_uuid" LIKE 'apart-%' THEN t."dropped_at" END;

DELETE FROM "bot_memory_item_forgets" f USING "bot_email_ids" e WHERE f."user_uuid" = e."email";

-- A whole Forget still on its way to the bot server stays as it is, under the email: an older bot server knows the person by
-- that only, Orbit tells a newer one the id made from it, and it goes once a bot server reports it

UPDATE "bot_files" f SET "person_ref" = e."id" FROM "bot_email_ids" e WHERE f."person_ref" = e."email";

UPDATE "bot_files" f SET "seen_by" = ARRAY(
  SELECT COALESCE(e."id", s."ref") FROM unnest(f."seen_by") WITH ORDINALITY AS s("ref", "n")
  LEFT JOIN "bot_email_ids" e ON e."email" = s."ref"
  ORDER BY s."n"
)
WHERE EXISTS (SELECT 1 FROM unnest(f."seen_by") AS s("ref") JOIN "bot_email_ids" e ON e."email" = s."ref");

DROP TABLE "bot_forget_owners";
DROP TABLE "bot_email_ids";

COMMIT;
