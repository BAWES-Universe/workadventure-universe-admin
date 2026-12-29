-- A Brick a team shares, step 1: the people a Brick is shared with (two parts) and the universes everyone of which may join.
-- Two new tables, and one new empty column on bots. Nothing existing changes.
-- The tables it locks are in use: give up after 5 seconds rather than queue everything else behind a long transaction.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "bots" ADD COLUMN "shared_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "brick_members" (
    "bot_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "part" VARCHAR(10) NOT NULL,
    "state" VARCHAR(10) NOT NULL,
    "universe_id" TEXT,
    "invited_by_id" TEXT,
    "invited_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "joined_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "hand_over_at" TIMESTAMP(3),

    CONSTRAINT "brick_members_pkey" PRIMARY KEY ("bot_id","user_id")
);

-- CreateTable
CREATE TABLE "brick_teams" (
    "bot_id" TEXT NOT NULL,
    "universe_id" TEXT NOT NULL,
    "added_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brick_teams_pkey" PRIMARY KEY ("bot_id","universe_id")
);

-- CreateIndex
CREATE INDEX "brick_members_user_id_state_idx" ON "brick_members"("user_id", "state");

-- CreateIndex
CREATE INDEX "brick_members_universe_id_idx" ON "brick_members"("universe_id");

-- CreateIndex
CREATE INDEX "brick_teams_universe_id_idx" ON "brick_teams"("universe_id");

-- AddForeignKey
ALTER TABLE "brick_members" ADD CONSTRAINT "brick_members_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_members" ADD CONSTRAINT "brick_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_members" ADD CONSTRAINT "brick_members_invited_by_id_fkey" FOREIGN KEY ("invited_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_teams" ADD CONSTRAINT "brick_teams_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_teams" ADD CONSTRAINT "brick_teams_universe_id_fkey" FOREIGN KEY ("universe_id") REFERENCES "universes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_teams" ADD CONSTRAINT "brick_teams_added_by_id_fkey" FOREIGN KEY ("added_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- The two parts and the five states, held by the database too.
ALTER TABLE "brick_members" ADD CONSTRAINT "brick_members_part" CHECK ("part" IN ('runs', 'uses'));
ALTER TABLE "brick_members" ADD CONSTRAINT "brick_members_state" CHECK ("state" IN ('invited', 'joined', 'declined', 'left', 'removed'));

RESET lock_timeout;
