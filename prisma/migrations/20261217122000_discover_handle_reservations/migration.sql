-- A maker's address (/makers/<handle>) must never start to show another account's profile. Until now saving a new handle freed the old one
-- at once, and deleting an account removed its handle row, so a different account could publish at an address that was shared before and
-- the old links would show the new person. A handle an account gives up, by changing it or by being deleted, is now kept here for that
-- account: it can take it back, nobody else can claim it. There is no foreign key (a deleted account's row must stay) and no existing table
-- is altered, so this takes no lock on anything in use.
CREATE TABLE "discover_handle_reservations" (
    "handle" VARCHAR(39) PRIMARY KEY CHECK ("handle" COLLATE "C" ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    "user_id" TEXT NOT NULL,
    "retired_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "discover_handle_reservations_user_id_retired_at_idx" ON "discover_handle_reservations" ("user_id", "retired_at");

-- The trigger function of migration 253 plus the reservation of the deleted account's handle (written before its row goes, stamped later than
-- every handle the account kept, so it is the newest) and the same limit the application applies: the latest five handles stay, the rest are
-- free again. Replacing a function changes no table and takes no lock on one; running it again changes nothing.
CREATE OR REPLACE FUNCTION "remove_discover_galleries"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO "discover_handle_reservations" ("handle", "user_id", "retired_at")
        SELECT m."handle", m."user_id", GREATEST(clock_timestamp()::timestamp(3),
            COALESCE((SELECT max(r."retired_at") + interval '1 millisecond' FROM "discover_handle_reservations" r WHERE r."user_id" = OLD."id"), '-infinity'::timestamp))
        FROM "discover_makers" m WHERE m."user_id" = OLD."id"
        -- A handle the account had taken back without its reservation being removed is given up now, so it is stamped now, not on its old date
        ON CONFLICT ("handle") DO UPDATE SET "retired_at" = EXCLUDED."retired_at" WHERE "discover_handle_reservations"."user_id" = EXCLUDED."user_id";
    DELETE FROM "discover_handle_reservations" WHERE "user_id" = OLD."id" AND "handle" NOT IN (
        SELECT "handle" FROM "discover_handle_reservations" WHERE "user_id" = OLD."id" ORDER BY "retired_at" DESC, "handle" LIMIT 5);
    DELETE FROM "discover_makers" WHERE "user_id" = OLD."id";
    DELETE FROM "discover_collections" WHERE "owner_id" = OLD."id" AND NOT "curated";
    RETURN OLD;
END;
$$;
