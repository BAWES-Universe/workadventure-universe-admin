-- Uses a monthly limit turned away, so the Limits page can say which limit ran out, for whom and how often (lib/limit-stops.ts).
-- One row a day for each person, Brick, product, item and reason, counted up: a Brick that keeps trying adds no rows. An id or item
-- that is not known is the empty string. A new table that nothing points at: an Orbit from before it never reads or writes it.
CREATE TABLE "limit_stops" (
    "day" DATE NOT NULL,
    "person_id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "product" VARCHAR(10) NOT NULL,
    "item" VARCHAR(60) NOT NULL,
    "reason" VARCHAR(10) NOT NULL,
    "times" INTEGER NOT NULL DEFAULT 1,
    "last_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "limit_stops_pkey" PRIMARY KEY ("day","person_id","bot_id","product","item","reason")
);

-- A price of 0 saved for App use counted every step as free, so no App limit ever stopped it. Empty (the provider's price list) is what
-- both this Orbit and the one before it read the same way, so it is removed here.
-- An Orbit from before this one can still write a 0 back (its settings API, or a save that read the row before the line below ran): the
-- database drops it on the way in, so no version meters App steps as free again
CREATE FUNCTION "meter_drop_zero_app_price"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."key" = 'meter' AND NEW."value"->>'appUseMicros' = '0' THEN
    NEW."value" := NEW."value" - 'appUseMicros';
  END IF;
  RETURN NEW;
END $$;
-- The trigger locks writers of app_settings out while it is made: give up after 5 s rather than queue every settings write behind a slow one
SET lock_timeout = '5s';

CREATE TRIGGER "meter_drop_zero_app_price" BEFORE INSERT OR UPDATE ON "app_settings" FOR EACH ROW EXECUTE FUNCTION "meter_drop_zero_app_price"();

UPDATE "app_settings" SET "value" = "value" - 'appUseMicros', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'meter' AND "value"->>'appUseMicros' = '0';

RESET lock_timeout;
