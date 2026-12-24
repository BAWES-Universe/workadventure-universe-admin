-- Links being made: what their owner was told (see the migration before this one). Alone, so that no other table is held
SET lock_timeout = '5s';

ALTER TABLE "brick_device_pairings" ADD COLUMN     "speech_version" INTEGER NOT NULL DEFAULT 0;

-- An approval still waiting for the press on the device was given on the earlier screen: it is asked again
UPDATE "brick_device_pairings" SET "state" = 'ended' WHERE "state" = 'approved';

RESET lock_timeout;
