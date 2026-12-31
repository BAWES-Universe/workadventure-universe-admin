-- A Brick a team shares: the others in it are told when someone changes what it is told to do. Three new empty columns.
-- The tables it locks are in use: give up after 5 seconds rather than queue everything else behind a long transaction.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "bots" ADD COLUMN "instructions_changed_at" TIMESTAMP(3),
ADD COLUMN "instructions_changed_by_id" TEXT;

-- AlterTable
ALTER TABLE "brick_members" ADD COLUMN "instructions_told_at" TIMESTAMP(3);

RESET lock_timeout;
