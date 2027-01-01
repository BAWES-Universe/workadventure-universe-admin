-- Small apps a Brick makes for its owner's linked device (device link contract, apps part): Orbit keeps them. Three new
-- tables, and three columns on "brick_devices" that rewrite no row. The foreign keys and the triggers lock "users",
-- "bots" and the device tables for a moment: a transaction that holds one of them stops the deploy after 5 s.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "brick_devices"
    ADD COLUMN "apps_rev" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "app_engine" INTEGER,
    ADD COLUMN "apps_wiped_at" TIMESTAMP(3);

CREATE TABLE "brick_device_apps" (
    "id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "name" VARCHAR(64) NOT NULL,
    "symbol" VARCHAR(16) NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "brick_device_apps_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "brick_device_app_versions" (
    "app_id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "engine" INTEGER NOT NULL,
    "name" VARCHAR(64) NOT NULL,
    "symbol" VARCHAR(16) NOT NULL,
    "uses" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "look" JSONB NOT NULL,
    "end_reason" VARCHAR(16),
    "end_line" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "brick_device_app_versions_pkey" PRIMARY KEY ("app_id", "revision")
);

CREATE TABLE "brick_device_app_places" (
    "device_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Raised each time the owner taps to clear this app's progress on this device; the board erases when it sees it higher
    "cleared" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "brick_device_app_places_pkey" PRIMARY KEY ("device_id", "app_id")
);

CREATE INDEX "brick_device_apps_owner_id_idx" ON "brick_device_apps"("owner_id");
CREATE INDEX "brick_device_apps_bot_id_idx" ON "brick_device_apps"("bot_id");
CREATE INDEX "brick_device_app_places_app_id_idx" ON "brick_device_app_places"("app_id");

ALTER TABLE "brick_device_apps" ADD CONSTRAINT "brick_device_apps_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "brick_device_apps" ADD CONSTRAINT "brick_device_apps_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "brick_device_app_versions" ADD CONSTRAINT "brick_device_app_versions_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "brick_device_apps"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "brick_device_app_places" ADD CONSTRAINT "brick_device_app_places_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "brick_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "brick_device_app_places" ADD CONSTRAINT "brick_device_app_places_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "brick_device_apps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A Brick that leaves a device takes its apps off it, whatever took the Brick away (a disconnect, its owner switching
-- it off for the device, a delete or a hand-over all end in the seat going)
CREATE FUNCTION "brick_device_apps_leave_with_seat"() RETURNS trigger AS $$
BEGIN
    DELETE FROM "brick_device_app_places" p USING "brick_device_apps" a
        WHERE p."app_id" = a."id" AND p."device_id" = OLD."device_id" AND a."bot_id" = OLD."bot_id";
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "brick_device_apps_leave_with_seat"
    AFTER DELETE ON "brick_device_seats"
    FOR EACH ROW EXECUTE FUNCTION "brick_device_apps_leave_with_seat"();

-- A Brick handed to someone else loses its apps: they can hold the first owner's own words
CREATE FUNCTION "brick_device_apps_go_with_owner"() RETURNS trigger AS $$
BEGIN
    IF NEW."owner_id" IS DISTINCT FROM OLD."owner_id" THEN
        DELETE FROM "brick_device_apps" WHERE "bot_id" = NEW."id";
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "brick_device_apps_go_with_owner"
    AFTER UPDATE OF "owner_id" ON "bots"
    FOR EACH ROW EXECUTE FUNCTION "brick_device_apps_go_with_owner"();

-- A device's list changed: its number goes up in the same transaction, so the gateway reads the list again
CREATE FUNCTION "brick_device_app_list_changed"() RETURNS trigger AS $$
BEGIN
    UPDATE "brick_devices" SET "apps_rev" = "apps_rev" + 1 WHERE "id" = COALESCE(NEW."device_id", OLD."device_id");
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "brick_device_app_list_changed"
    AFTER INSERT OR DELETE OR UPDATE OF "cleared" ON "brick_device_app_places"
    FOR EACH ROW EXECUTE FUNCTION "brick_device_app_list_changed"();

CREATE FUNCTION "brick_device_app_revised"() RETURNS trigger AS $$
BEGIN
    IF NEW."revision" IS DISTINCT FROM OLD."revision" THEN
        UPDATE "brick_devices" SET "apps_rev" = "apps_rev" + 1
            WHERE "id" IN (SELECT "device_id" FROM "brick_device_app_places" WHERE "app_id" = NEW."id");
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "brick_device_app_revised"
    AFTER UPDATE OF "revision" ON "brick_device_apps"
    FOR EACH ROW EXECUTE FUNCTION "brick_device_app_revised"();
