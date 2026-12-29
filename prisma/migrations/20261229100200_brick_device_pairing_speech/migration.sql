-- Links being made: what their owner was told (see the migration before this one). Alone, so that no other table is held
SET lock_timeout = '5s';

ALTER TABLE "brick_device_pairings" ADD COLUMN     "speech_version" INTEGER NOT NULL DEFAULT 0;

-- An approval still waiting for the press on the device was given on the earlier screen: it is asked again
UPDATE "brick_device_pairings" SET "state" = 'ended' WHERE "state" = 'approved';

-- An approval is a write of the Bricks picked, and it voids an earlier yes: the screen that says the device can talk
-- writes its yes after, in the same transaction. So an approval given again on an earlier screen does not keep it
CREATE FUNCTION "brick_device_pairing_approved_again"() RETURNS trigger AS $$
BEGIN
    NEW."speech_version" := 0;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "brick_device_pairing_approved_again"
    BEFORE UPDATE OF "bot_ids" ON "brick_device_pairings"
    FOR EACH ROW EXECUTE FUNCTION "brick_device_pairing_approved_again"();

RESET lock_timeout;
